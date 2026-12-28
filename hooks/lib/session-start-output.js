#!/usr/bin/env node
/**
 * hooks/lib/session-start-output.js — JSON output wrapper for the SessionStart hook.
 *
 * Usage: node session-start-output.js '<init JSON>' '<broadcasts JSON>' ['<notifications JSON>']
 * Output: JSON to stdout matching the Claude Code hookSpecificOutput schema.
 *
 * Why extract this: the render logic (renderSessionContext) can be imported directly by
 * tests/session-start-render.test.js.
 *
 * The bug-report notifications are fetched here rather than by the shell hook that calls this.
 * Which half of that endpoint an account may ask for depends on `profile.role` in the init
 * payload, and this script is the first place on the macOS and Linux path where that payload is
 * already parsed. Deciding it in bash would mean either a second copy of the rule or a `node -e`
 * whose dynamic `import()` of an absolute path is the failure this repository has recorded twice
 * on Windows. `renderSessionContext` stays pure; the answer is handed to it.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderSessionContext } from './render-session-context.js';
import { roleForProfile, fetchBugReportNotifications } from './bug-report-notifications.js';
import { missingSkillsFor, missingSkillNotice } from './missing-skills.js';
import { t } from './i18n.js';
import { checkPendingItems, contextNote } from './pending-items.js';
import { readCredentials, resolveProjectName } from '../../shared/helpers.js';
import { fetchProjectTasks, fetchUnseenResults } from './fetch-project-tasks.js';
import { fetchPendingHandoffs, mergeHandoffs, markConsolidationShown, consolidationMarksOn } from './session-live-state.js';
import { projectAliases } from './project-aliases.js';
import { localDateOnly, localIsoTimestamp } from '../../shared/local-date.js';

const LOG_DIR = path.join(os.homedir(), '.ownmind', 'logs');

/**
 * The same JSONL sink the two session-start hooks write to.
 *
 * Without it this path has no record of anything: the Windows hook logs
 * `bug_report_notifications_fetch_failed`, and shipping the newly-covered platform with no
 * equivalent would mean the next time this channel breaks on a Mac, the way anyone finds out is
 * a person noticing they were never told — which is how the present bug was found.
 */
function logEvent(event, details = {}) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const now = new Date();
    fs.appendFileSync(
      path.join(LOG_DIR, `${localDateOnly(now)}.jsonl`),
      `${JSON.stringify({
        ts: localIsoTimestamp(now), event, tool: 'claude-code', source: 'hook', details,
      })}\n`,
    );
  } catch { /* a missing log line must not cost the load */ }
}

let initData = {};
let broadcasts = [];
try { initData = JSON.parse(process.argv[2] || '{}'); } catch {}
try { broadcasts = JSON.parse(process.argv[3] || '[]'); } catch {}

/**
 * Three seconds, matching the `--max-time 3` the shell hook uses for broadcasts.
 */
async function httpGet(url, headers) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(3000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

// v1.31.3 — the project's task cards, asked for outside the cache (the init payload is
// served from disk whenever the memory table has not moved, and cards move without it).
// hooks/ownmind-session-start.js does the same on Windows. Nothing to say leaves the block out.
const projectDir = process.env.CLAUDE_PROJECT_DIR || process.cwd();
const projectName = resolveProjectName();

// v1.33.0 — pending handoffs, live for the same reason as the task cards: the matching
// project accepts one at session start, and a cached list would have it accepted twice or
// never. Started here and awaited after the other fetches, so on a network that drops
// packets its 3s timeout overlaps theirs instead of adding to them — the hook has 10s.
const pendingHandoffs = (() => {
  try {
    const { apiKey, apiUrl } = readCredentials();
    return fetchPendingHandoffs({ apiUrl, apiKey });
  } catch { return Promise.resolve(null); }
})();
// v1.33.4 — issues, PRs and MRs waiting on the user (issue #203). Started here and awaited just
// before the write, so its timeout overlaps the fetches above instead of adding to them.
const pendingItems = checkPendingItems({ t }).catch(() => ({ text: null }));

try {
  const { apiKey, apiUrl } = readCredentials();
  // Issue #242, part 2: results not told yet, live beside the cards and never cached; the two
  // requests run together so neither timeout adds to the other.
  const [tasks, taskResults] = await Promise.all([
    fetchProjectTasks({ apiUrl, apiKey, project: projectName }),
    fetchUnseenResults({ apiUrl, apiKey, project: projectName }),
  ]);
  if (tasks) initData = { ...initData, tasks };
  if (taskResults) initData = { ...initData, task_results: taskResults };
} catch { /* a reminder; its absence must never cost the session its context */ }

let notifications = null;
try {
  // A third argument, when given and non-empty, wins: it is how a test drives the render
  // without a server. Empty is treated as absent so a future edit to the shell hook that passes
  // an unset variable falls through to the fetch rather than silently disabling it.
  if (process.argv[4]) {
    notifications = JSON.parse(process.argv[4]);
  } else {
    const { apiKey, apiUrl } = readCredentials();
    notifications = await fetchBugReportNotifications({
      apiUrl, apiKey, role: roleForProfile(initData.profile), httpGet,
    });
    if (apiKey && apiUrl && !notifications) logEvent('bug_report_notifications_fetch_failed', {});
  }
} catch {
  // Never at the cost of the load: no credentials, a bad argument, a broken log — all mean the
  // section is skipped and everything else still prints.
  notifications = null;
}

// Issue #139 — rules whose skill this machine lacks. Read from disk here rather than in the
// renderer, which stays pure; hooks/ownmind-session-start.js does the same on Windows.
const missingSkills = missingSkillsFor(initData, {
  home: os.homedir(),
  projectDir: process.env.CLAUDE_PROJECT_DIR || process.cwd(),
  claudeConfigDir: process.env.CLAUDE_CONFIG_DIR,
});
const skillNotice = missingSkillNotice(missingSkills, t);

try {
  initData = mergeHandoffs(initData, await pendingHandoffs);
} catch { /* the init payload's own list, if any, stands */ }

const additionalContext = renderSessionContext(initData, broadcasts, {
  notifications,
  project: projectName,
  projectAliases: projectAliases({ project: projectName, projectDir }),
  machine: os.hostname(),
  missingSkills });

// v1.33.0 — the consolidation report is relayed once. Its mark is sent *after* the write below,
// never before it: the shell hook runs this script under `timeout 5`, and slow requests ahead of
// the write cost the session its whole context. Only on a fresh start (startup, clear) — a
// resume or a compact re-renders what the person already saw. Capped at 1.5s and cannot throw;
// a failed mark means a repeat next start. Questions are not marked here: the AI reports the
// ones it actually asked (issue #230).
const marksAfterOutput = () => {
  try {
    if (!consolidationMarksOn(process.env.OWNMIND_HOOK_START_SOURCE)) return Promise.resolve();
    const { apiKey, apiUrl } = readCredentials();
    return markConsolidationShown({ apiUrl, apiKey, consolidation: initData.consolidation });
  } catch { return Promise.resolve(); }
};

// Let the loop drain if it can, and force the exit if it cannot.
//
// `AbortSignal.timeout` rejects the fetch on time but does not tear down a TCP connect that is
// still waiting for a SYN-ACK, so on a network that drops packets rather than refusing them —
// hotel wifi, a captive portal, a VPN that is down — the socket held this process open for a
// measured 10.66s after the 3s abort. The hook is registered with a 10s timeout, so bash was
// killed mid-way: the whole context injection lost, and the memory-file sync that runs after
// this line in the shell hook never reached. Trading "a Mac user is not told their bug was
// fixed" for "a Mac user on bad wifi loses their memory load" is not a trade worth making.
//
// #134 — the answer to that was `process.exit(0)` in the write callback, and on Windows with
// Node 25 it aborts the process: `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`,
// exit code 127, after printing the correct JSON. It happens on every run where the fetch
// above actually completed, and on none where it was skipped — libuv is still tearing the
// connection down when exit() runs. Measured on this machine: 5 runs out of 5 either way.
//
// Neither moving the exit out of the callback, nor writing to fd 1 synchronously, nor
// `connection: close`, nor destroying undici's dispatcher first made any difference. What does
// is not calling exit() while that teardown is in flight.
//
// So: an unref'd timer. Nothing holding the loop means the process ends by itself, which is
// the healthy case and is also faster. Something holding it means this fires and forces the
// exit, which is the bad-network case the paragraph above is about. Measured, three runs each:
//
//     healthy network     now: exit 0 in ~430ms      before: aborts in ~510ms
//     packets dropped     now: exit 0 in ~3.4s       before: exit 0 in ~3.1s
//     packets dropped, with no forced exit at all:   exit 0 in ~10.6s
//
// That last line is the 10.66s from the original paragraph, reproduced. 300ms buys the clean
// exit and stays far inside the hook's 10s budget.
const { text: pendingText, context: pendingContext } = await pendingItems;
// What the person sees: the missing-skill notice, then the items waiting on them.
const systemMessage = [skillNotice, pendingText].filter(Boolean).join('\n\n');

process.stdout.write(JSON.stringify({
  ...(systemMessage && { systemMessage }),
  hookSpecificOutput: {
    hookEventName: 'SessionStart',
    additionalContext: pendingText ? `${additionalContext}\n${pendingContext || contextNote(pendingText)}` : additionalContext
  }
}), () => {
  marksAfterOutput().then(() => {
    const forced = setTimeout(() => process.exit(0), 300);
    forced.unref();
  });
});
