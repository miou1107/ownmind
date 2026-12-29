#!/usr/bin/env node
/**
 * OwnMind Iron Rule Check — Claude Code PreToolUse Hook (L2)
 *
 * Detect high-risk operations (commit/deploy/delete) and surface iron rule reminders.
 * Runs the verification engine for every trigger type; block_on_fail rules abort the operation.
 */

import fs from 'fs';
import path from 'path';
import https from 'https';
import http from 'http';
import os from 'os';
import { pathToFileURL } from 'url';
import { execSync } from 'child_process';
import { readJsonSafe, getClientVersion, readCredentials, detectCommandTrigger, detectToolTrigger } from '../shared/helpers.js';
import { renderHookContextLine } from '../shared/hook-context.js';
import { fetchHookContext } from './lib/hook-context-fetch.js';
import { readComplianceEvents } from '../shared/compliance.js';
import { editReminder, GUARD_DID_NOT_RUN } from './ownmind-edit-reminder.js';
import {
  readEditReminderState,
  writeEditReminderState,
  decideEditReminder,
} from '../shared/edit-reminder-state.js';
// v1.26.108 — `await import()` takes a module specifier, and an absolute filesystem path is
// only accidentally one. On Windows it starts with a drive letter, which the ESM loader reads
// as a URL scheme and rejects: ERR_UNSUPPORTED_ESM_URL_SCHEME. On macOS and Linux the same
// string begins with `/` and resolves, which is why this only ever failed on Windows — and
// failed into a catch that exits 0, so the hook went quiet instead of going wrong.
const importFile = (p) => import(pathToFileURL(p).href);

const NOT_GATED_LINE =
  "[OwnMind] 🔴 OwnMind could not check this command, and the AI ran it anyway. If it matters, look at what it did.";
const DEGRADED_LINE =
  "[OwnMind] 🟡 OwnMind could not confirm whether the AI had read your rules this time, but it is still blocking the AI's commands against them.";

/**
 * Looks up a gate notice through t(), but the two lines above are what tell the user the
 * gate itself just broke — that lookup must never depend on the same i18n module it would be
 * reporting as broken. A dynamic import here (not a static one at module scope) means a
 * broken hooks/lib/i18n.js only ever degrades this ONE notice's text to the plain English
 * literal; it cannot take down this whole hook before main() even runs. LITERAL DUPLICATE of
 * the same helper in hooks/lib/action-gate-cli.js — these are independent client wirings of
 * one protocol, not a shared module, same as the notice strings themselves.
 */
async function gateNotice(key, fallback) {
  try {
    const { t } = await import('./lib/i18n.js');
    return t(key);
  } catch {
    return fallback;
  }
}

/**
 * v1.33.26: what may have to do with the public repository of OwnMind itself, told from the text alone,
 * so that every other command loads nothing. hooks/lib/public-check-command.js decides.
 */
const MAY_GO_PUBLIC = /(?:^|[^\w.-])gh(?:\.exe)?["']?\s|--no-verify|hookspath|ownmind-public-check/i;
const NOT_CHECKED_LINE =
  "[OwnMind] 🔴 OwnMind could not finish checking what would become public, so it did not let it go to GitHub: ";

/**
 * Whether the command may write to that repository, for when nothing of the check could be loaded and
 * this file is on its own. Coarse on purpose, and it leaves the rest of the machine alone.
 */
function mayWriteToOwnMind(command, cwd) {
  const posts = [...command.matchAll(/(?:^|[^\w.-])gh(?:\.exe)?["']?\s+\w+\s+(\w+)/g)].map(([, verb]) => verb);
  if (posts.length && posts.every((verb) => /^(?:view|list|status|checks|diff|checkout|download)$/.test(verb))) return false;
  const name = /miou1107[\\/:]ownmind\b/i;
  if (name.test(command)) return true;
  try {
    return name.test(execSync('git remote -v', { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch {
    return false;
  }
}

/** The check in front of the public repository. @returns {Promise<{ userLine: string, reason: string }|null>} */
async function beforeGoingPublic({ command, startsIn, transcriptPath }) {
  const cwd = startsIn || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  try {
    const { beforeCommand } = await import('./lib/public-check-command.js');
    return await beforeCommand({ command, transcriptPath, cwd, stateDir: path.join(HOME, '.ownmind', 'state') });
  } catch (err) {
    if (!mayWriteToOwnMind(command, cwd)) return null;
    const userLine = `${NOT_CHECKED_LINE}${err?.message || err}`;
    return { userLine, reason: `${userLine}\nThe command did not run. Update OwnMind on this computer, then try again.` };
  }
}

const HOME = os.homedir();
const CACHE_FILE = path.join(HOME, '.ownmind', 'cache', 'iron_rules.json');
const VERSION = getClientVersion();

function httpGet(url, headers) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http;
    const req = mod.get(url, { headers, timeout: 3000 }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve(data));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
  });
}

/** True when the current working directory is the OwnMind checkout itself. */
function inOwnMindCheckout() {
  try {
    const top = execSync('git rev-parse --show-toplevel', {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!top) return false;
    return fs.realpathSync(top) === fs.realpathSync(path.join(HOME, '.ownmind'));
  } catch {
    return false;
  }
}

/**
 * v1.31.5: the release check in front of a tag.
 *
 * Both modules are loaded here rather than at the top so a hooks folder missing them still runs
 * everything else; a failure to load or run them is said out loud, because a release check that
 * silently did not run looks exactly like one that passed. The server half fails open inside
 * runReleaseCheck, and neither half needs credentials to give an answer.
 *
 * @returns {Promise<{ denied?: string, lines: string[] }>} `denied` is the whole output of the
 *   hook when the tag may not go out; `lines` is what the AI is told when it may.
 */
async function checkRelease(command) {
  try {
    const { isReleaseCommand } = await import('../shared/release-git.js');
    if (!isReleaseCommand(command)) return { lines: [] };
    let credentials = {};
    try { credentials = readCredentials(); } catch { /* git answers the half that blocks */ }
    const { runReleaseCheck, releaseEnvelope } = await import('./lib/release-check.js');
    const result = await runReleaseCheck({
      apiKey: credentials.apiKey || '',
      apiUrl: credentials.apiUrl || '',
      command,
      cwd: process.env.CLAUDE_PROJECT_DIR || process.cwd(),
    });
    if (result.blocking.length > 0) return { denied: releaseEnvelope(VERSION, result), lines: [] };
    return {
      lines: [`[OwnMind v${VERSION}] Release check`, ...result.lines,
        'Show the "For you to read" part to the user, in their language, before the tag goes out.', ''],
    };
  } catch (err) {
    return { lines: [`[OwnMind v${VERSION}] Release check could not run (${err?.message || 'error'}); this tag was not checked.`] };
  }
}

/**
 * The trigger this invocation resolved to, or null if it never got that far.
 *
 * #112 — the catch at the bottom of this file used to exit 0 with empty stdout for anything
 * that threw, which on the edit path is the same failure #111 was filed for, one layer out:
 * the edit goes through, nothing blocks it, and nobody is told the guard did not run. The two
 * other wirings of this protocol already say something — ownmind-iron-rule-check.sh logs
 * `edit_reminder_failed`, ownmind-edit-reminder.js prints GUARD_DID_NOT_RUN — and this file is
 * the one every platform runs since v1.30.15.
 *
 * It lives out here because the trigger is not in scope at that catch, and knowing whether the
 * invocation was an edit is what licenses the message: a command that failed here is allowed
 * through in silence on purpose, and saying "this edit was not checked" about a `git status`
 * would be a lie on every Bash call.
 */
let resolvedTrigger = null;

async function main() {
  let input = '';
  try {
    input = fs.readFileSync(0, 'utf8');
  } catch {}

  let command = '';
  let toolName = '';
  let sessionId = '';
  let transcriptPath;
  let startsIn = '';
  try {
    // v1.26.90: Claude Code sends { tool_name, tool_input: { command } } — reading a
    // top-level .command yielded undefined on every platform, so this hook exited at the
    // !command guard on every call, macOS included. This copy's stdin read was already
    // correct; the Windows-only '/dev/stdin' half of the bug was in the .sh sibling.
    // A bare { command } is still accepted for direct/manual invocation.
    const p = JSON.parse(input);
    const raw = (p.tool_input && p.tool_input.command) || p.command;
    command = typeof raw === 'string' ? raw : '';
    toolName = typeof p.tool_name === 'string' ? p.tool_name : '';
    sessionId = typeof p.session_id === 'string' ? p.session_id : '';
    // A helper agent runs under the session of whoever started it, and gets the path of that
    // conversation. What a person typed there was said to somebody else.
    if (typeof p.transcript_path === 'string' && !p.agent_id) transcriptPath = p.transcript_path;
    if (typeof p.cwd === 'string') startsIn = p.cwd;
  } catch {}

  // v1.26.92: a file-editing tool carries no command, so this used to exit here — which is
  // why no rule tagged trigger:edit had ever fired. The command path keeps priority, so a
  // payload carrying both is still resolved by detectCommandTrigger, unchanged.
  let trigger;
  if (command) {
    // v1.19.20: when no trigger is detected, fall back to 'command' so command-based iron rules
    // (command-based iron rules) always run verification and aren't filtered out by the trigger check.
    trigger = detectCommandTrigger(command) || 'command';
  } else {
    trigger = detectToolTrigger(toolName);
    if (!trigger) process.exit(0);
  }
  // #112: published so the top-level catch can tell an edit from a command. Everything above
  // this line already swallows its own errors, so by the time anything can throw on the way
  // to the edit guard, this holds the answer. See the catch at the bottom of the file.
  resolvedTrigger = trigger;

  // Ahead of the gate and of every way out below it: a release somebody agreed to, or a computer
  // without rules, still may not put a password on GitHub.
  if (command && MAY_GO_PUBLIC.test(command)) {
    const denied = await beforeGoingPublic({ command, startsIn, transcriptPath });
    if (denied) {
      // DENY ENVELOPE: see tests/hook-deny-envelope.test.js.
      console.log(JSON.stringify({
        decision: 'block',
        reason: denied.reason,
        systemMessage: denied.userLine,
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: denied.reason,
        },
      }));
      process.exit(0);
    }
  }

  // --- P1 action gate (v1.26.172) ---
  //
  // Before the credential guard on purpose: the gate reads the local enforcement cache,
  // not the API, so a machine that has never stored a key is still enforced. A block
  // replaces the reminder flow entirely — a blocked command needs no reminder — and the
  // degraded/fail-open notices take the same early exit, matching the .sh twin, which
  // echoes whatever the gate CLI prints and stops. Two wirings of one protocol must not
  // differ in what a platform is told.
  //
  // Fail-open-LOUD: anything thrown in here lets the command run but says so. The imports
  // are dynamic and inside the try so a broken gate module degrades to that message
  // instead of taking the whole hook down silently via main().catch.
  if (command) {
    try {
      const { evaluateGate } = await import('./lib/action-gate.js');
      const { readEnforcementBundle } = await import('./lib/enforcement-cache.js');
      const { ensureKey, ensureNonce } = await import('./lib/gate-receipt.js');

      const bundle = readEnforcementBundle();
      const stateDir = path.join(HOME, '.ownmind', 'state');
      const sid = /^[A-Za-z0-9._-]+$/.test(sessionId) ? sessionId : 'unknown';

      // Idempotent provisioning; a failure is survivable — evaluateGate degrades to
      // stateless checks and reports it through the degraded flag below.
      try {
        ensureKey(stateDir);
        ensureNonce(stateDir, sid);
      } catch { /* evaluateGate reports the degradation itself */ }

      const gate = evaluateGate({
        command, guards: bundle.guards, stateDir, sessionId: sid, transcriptPath,
        // Nothing here to go by, and the gate works out where it is itself, without throwing.
        cwd: startsIn || process.env.CLAUDE_PROJECT_DIR || undefined,
      });
      if (gate.action === 'block') {
        // DENY ENVELOPE — both field pairs, or the block loses its words. Inlined rather
        // than imported for the same reason gateNotice() is: a block must not be reachable
        // only through a file that could be missing. tests/hook-deny-envelope.test.js holds
        // the rationale and keeps all four emitters agreeing.
        console.log(JSON.stringify({
          decision: 'block',
          reason: gate.reason,
          systemMessage: gate.userLine,
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: gate.reason,
          },
        }));
        process.exit(0);
      }
      // An allow can still have something to say — a spoken go-ahead the user should hear was
      // claimed, an approval that was found and not used, and separately the receipts being
      // unverifiable. Joined, not chosen between: branching here dropped the degraded notice
      // on any turn that also carried one of the others. Same shape as the CLI twin, because
      // two wirings of one protocol must not differ in what a platform is told.
      const allowLines = [
        gate.userLine || '',
        gate.degraded ? await gateNotice('gate.degraded', DEGRADED_LINE) : '',
      ].filter(Boolean);
      if (allowLines.length) {
        // Having something to say ends the hook here, so what stands in front of every tag runs
        // here as well: a release somebody agreed to can still be one that would go out stale.
        const { denied, lines } = await checkRelease(command);
        console.log(denied || JSON.stringify({
          systemMessage: allowLines.join('\n'),
          ...(lines.length && {
            hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: lines.join('\n') },
          }),
        }));
        process.exit(0);
      }
      // plain allow: fall through to the reminder flow in silence
    } catch {
      console.log(JSON.stringify({
        systemMessage: await gateNotice('gate.failopen', NOT_GATED_LINE),
      }));
      process.exit(0);
    }
  }

  // In a try, and deliberately — the same reason the twin in ownmind-edit-reminder.js gives:
  // this call reaches a helper through createRequire, and on a half-installed or half-synced
  // ~/.ownmind that throws. The throw lands in the catch at the bottom of this file and exits
  // 0 with empty stdout, so the guard below would never run and nothing would say so. The
  // guard does not need credentials; only the API work further down does.
  let apiKey = '';
  let apiUrl = '';
  try { ({ apiKey, apiUrl } = readCredentials()); } catch { /* the guard does not need them */ }

  // v1.26.92: editing is the most frequent thing in a session, so the edit trigger takes
  // its own path — throttled, and deliberately never reaching the verification engine
  // below, which is the only code here that can emit `decision: block`. Its conditions are
  // written for commit and deploy; none of them can be satisfied by an edit.
  //
  // Ahead of the credentials guard, on purpose. The rule was already written in this file —
  // see the action gate above, "before the credential guard on purpose: the gate reads the
  // local enforcement cache, not the API" — and the edit branch was the one place that broke
  // it. The path guard reads the same local bundle and never the API, so a machine with no
  // key configured has to be enforced too. Until v1.30.15 macOS and Linux ran the .sh, which
  // had the right ordering; when install.sh stopped passing --bash both platforms moved onto
  // this file and inherited the wrong one, and an edit to somebody else's path went through
  // with no block and not even the "could not check" line. tests/enforcement-edit-guard.test.js
  // drives this file with a HOME that holds a guard bundle and no credentials, and says so.
  if (trigger === 'edit') {
    // The path and the incoming text come out of the payload this function already read.
    // stdin is spent by now, so they are parsed from `input` rather than read again — and
    // without them the guard inside editReminder has nothing to judge, which would mean no
    // guard at all.
    let filePath = '';
    let content = '';
    try {
      const toolInput = JSON.parse(input)?.tool_input || {};
      filePath = typeof toolInput.file_path === 'string' ? toolInput.file_path : '';
      content = [toolInput.content, toolInput.new_string]
        .filter((s) => typeof s === 'string')
        .join('\n');
    } catch { /* a payload without tool_input simply has nothing to guard */ }

    // editReminder takes the credentials as it finds them: the guard runs either way, and
    // the parts that do need the network return nothing without a key.
    // v1.31.2: the collision warning runs beside the reminder, not after it — each may wait
    // on the network, and an edit should pay that once. It never blocks, fails open with a
    // logged event, and is loaded here rather than at the top so a machine whose copy of the
    // hooks lacks the module (a partial update, a staged test tree) still runs the guard.
    const overlapPromise = (async () => {
      try {
        const { touchReport } = await import('./ownmind-touch-report.js');
        return await touchReport({
          apiKey, apiUrl, sessionId, filePath, now: Date.now(), version: VERSION,
          projectDir: process.env.CLAUDE_PROJECT_DIR || process.cwd(),
        });
      } catch { return ''; }
    })();
    const [out, overlap] = await Promise.all([
      editReminder({ version: VERSION, apiKey, apiUrl, now: Date.now(), sessionId, filePath, content }),
      overlapPromise,
    ]);
    let merged = out;
    if (overlap) {
      try {
        const { mergeOverlapIntoEnvelope } = await import('../shared/touch-report.js');
        merged = mergeOverlapIntoEnvelope(out, overlap);
      } catch { merged = out; }
    }
    if (merged) console.log(merged);
    process.exit(0);
  }

  // v1.31.5: ahead of the credential exit and of the rule fetch below, on purpose: the one check
  // that blocks (the branch is behind its base) is answered by git alone, and a machine with no
  // key or a server that does not answer must still get it.
  const { denied, lines: releaseLines } = await checkRelease(command);
  if (denied) {
    console.log(denied);
    process.exit(0);
  }
  // Without a key, only the deny above speaks: a machine with no OwnMind account keeps the
  // everyday silence of this hook, and the git-only report is not worth breaking it for.

  // Where a machine with no key stops. Most of what follows needs the API; the parts that do
  // not (the push version gate, the verification engine) have always stopped here too, and
  // moving them is a separate change from this one.
  if (!apiKey || !apiUrl) process.exit(0);

  // v1.26.90: the fetched rules feed the reminder only, and the reminder block below skips
  // the 'command' fallback trigger entirely — so for an ordinary Bash command this request
  // was pure cost. It never showed before because the hook exited above on every call; now
  // that it runs, it would put a network round trip (3s timeout) in front of every single
  // Bash tool call. The verification engine reads the local cache, not this response.
  //
  // issue #94 — one request for all five memory categories, already filtered for this
  // trigger. Matching used to happen here, over iron rules only; see fetchHookContext for
  // why the fallback to `/type/iron_rule` exists and what `legacy` means.
  let relevant = [];
  let counts = null;
  let totals;
  let allNames;
  if (trigger !== 'command') {
    try {
      const ctx = await fetchHookContext({ apiUrl, apiKey, trigger });
      relevant = ctx.rules;
      // A legacy response knows the iron-rule count and nothing else. Printing the other four
      // as zeroes would claim they were consulted and found nothing, when they were not asked
      // — the precise confusion this issue is about. So the old line is printed instead.
      counts = ctx.legacy ? null : ctx.counts;
      totals = ctx.legacy ? undefined : ctx.totals;
      allNames = ctx.legacy ? undefined : ctx.names;
    } catch {
      // v1.31.5: a release report already in hand is printed before the silent exit the
      // ordinary command path takes when the rule lookup fails.
      if (releaseLines.length > 0) {
        console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: releaseLines.join('\n') } }));
      }
      process.exit(0);
    }
  }

  // v1.19.20: even without any reminder-relevant rule, the verification engine block may still
  // fire — do not early-return here.

  const lines = [];

  // v1.31.5: what the release check found; pushed into `lines` once they exist.
  lines.push(...releaseLines);

  // For git push: check that git tag matches package.json version.
  //
  // v1.26.90: scoped to the OwnMind checkout. This compares OwnMind's own version against
  // `git tag -l` in the user's current directory — a maintainer release gate that only ever
  // made sense in this repo. It had never executed (the hook exited at the empty-command
  // guard on every call), so without this scoping the fix would start blocking `git push`
  // in every other repository, telling the user to create OwnMind's version tag there.
  if (/git push/i.test(command) && inOwnMindCheckout()) {
    try {
      const pkgVersion = VERSION !== '?' ? VERSION : null;
      if (pkgVersion) {
        const expectedTag = `v${pkgVersion}`;
        const tagOutput = execSync(`git tag -l ${expectedTag}`, { encoding: 'utf8' }).trim();
        if (!tagOutput) {
          // Tag doesn't exist — block push
          const versionTag = `[OwnMind v${VERSION}] Version block`;
          const blockLines = [
            '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
            versionTag,
            '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
            `  package.json version is ${pkgVersion}, but no matching git tag ${expectedTag} exists`,
            `  ❌ Run first: git tag ${expectedTag}`,
            `  Then: git push --tags`,
            '',
            `Response format: the AI's first line must be "${versionTag}".`,
          ];
          // DENY ENVELOPE — see tests/hook-deny-envelope.test.js. The whole message goes in
          // the reason: on a deny, additionalContext is not a channel the model reads, which
          // is how this block used to arrive as a bare "denied this tool" with no version in
          // it at all.
          const blockReason = blockLines.join('\n');
          console.log(JSON.stringify({
            decision: 'block',
            reason: blockReason,
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: blockReason,
            }
          }));
          process.exit(0);
        }
      }
    } catch { /* ignore version check errors */ }
  }

  // commit trigger: compact mode (frequent — only show the result).
  // deploy/delete trigger: full mode (infrequent + high risk — list all rules with eye-catching markers).
  // v1.19.20: the 'command' fallback trigger does NOT show a reminder (it fires on command shape,
  // not operation type).
  // issue #94 — the counts line goes first, above whatever else this hook has to say. It is
  // the part that answers "did OwnMind actually look", and it is the same string the .sh
  // sibling prints, so the two copies no longer differ in what the user is told.
  // v1.26.154 — the same window as the .sh twin, keyed the same way. A guard present in only
  // one of two implementations of one protocol is a protocol whose behaviour depends on which
  // copy a platform happens to install.
  let names;
  let decision = null;
  if (counts) {
    decision = decideEditReminder(readEditReminderState(sessionId, trigger), Date.now());
    if (decision.mode === 'full') {
      // Everything that matched gets named, iron rules included, on every trigger — the same
      // rule the .sh twin applies, for the same reason. v1.26.154 excluded them wherever the
      // banner was going to print them; v1.26.160 reverses that on the owner's instruction,
      // because a category showing a bare count next to categories showing names reads as a
      // category that found nothing.
      names = allNames;
    }
  }

  const contextLine = counts
    ? renderHookContextLine({
      version: VERSION, trigger, counts, totals, names, withHowTo: trigger !== 'commit',
    })
    : '';
  if (contextLine) lines.push(contextLine);

  // Opened only when something was shown, for the reason spelled out in the .sh twin: a window
  // spent on a listing nobody saw would throttle the next operation against nothing.
  if (decision && decision.mode === 'full' && contextLine) {
    writeEditReminderState(sessionId, trigger, {
      window_start_ms: decision.window_start_ms,
      occurrence: decision.occurrence,
      rule_count: relevant.length,
      counts,
      totals,
    });
  }

  if (trigger !== 'commit' && trigger !== 'command' && relevant.length > 0) {
    const triggerTag = `[OwnMind v${VERSION}] Iron rule triggered (${trigger})`;
    lines.push('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    lines.push(triggerTag);
    lines.push('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    relevant.forEach(r => lines.push(`  ⚠️  ${r.code || 'IR-?'}: ${r.title}`));
    lines.push('');
    lines.push(`Response format: the AI's first line must be "${triggerTag}" so the user sees the rule trigger.`);
  }

  // Run verification engine for ALL triggers (commit/deploy/delete).
  //
  // v1.26.90: this reports, it does not block — see the matching note in the .sh sibling.
  // The conditions come from the local rule cache, which mirrors the server, and the
  // server-side data still carries verification templates that a pre-v1.26.89 bug attached
  // on its own (every one of them `block_on_fail`). Nobody has ever seen this path run, so
  // switching the hook back on would switch on enforcement of conditions no user wrote.
  // This copy is stricter than the .sh one — it evaluates on `commit` too, not just
  // deploy/delete — so it would have been the harsher of the two.
  try {
    const verificationPath = path.join(HOME, '.ownmind', 'shared', 'verification.js');
    const { evaluateConditions } = await importFile(verificationPath);

    const cachedRules = readJsonSafe(CACHE_FILE) || [];

    const triggerRules = cachedRules.filter(r => {
      const triggers = r.metadata?.verification?.trigger;
      if (!Array.isArray(triggers)) return false;
      // v1.19.20: trigger='command' iron rules are always evaluated regardless of current operation type.
      return triggers.includes(trigger) || triggers.includes('command');
    });

    if (triggerRules.length > 0) {
      const complianceEvents = readComplianceEvents();
      // v1.19.20: include command in context so command_matches / command_not_matches handlers
      // can pattern-match against the Bash command string.
      const context = { complianceEvents, command };
      const blockFailures = [];

      for (const rule of triggerRules) {
        const verification = rule.metadata?.verification;
        if (!verification?.conditions) continue;

        const result = evaluateConditions(verification.conditions, context);
        if (!result.pass && verification.block_on_fail) {
          const code = rule.code || rule.metadata?.code || 'IR-???';
          const title = rule.title || 'Unnamed rule';
          blockFailures.push(`${code}: ${title}`);
          for (const f of result.failures) {
            blockFailures.push(`    → ${f}`);
          }
        }
      }

      if (blockFailures.length > 0) {
        const warnTag = `[OwnMind v${VERSION}] Iron rule reminder (${trigger})`;
        lines.push('');
        lines.push('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
        lines.push(warnTag);
        lines.push('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
        blockFailures.forEach(f => lines.push(`  ⚠️  ${f}`));
        lines.push('');
        lines.push(`Response format: the AI's first line must be "${warnTag}" and address the points above. This is a reminder; it does not stop the ${trigger}.`);

        console.log(JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            additionalContext: lines.join('\n')
          }
        }));
        return;
      }
    }
  } catch {
    // Verification engine not available, continue with reminder only
  }

  // commit trigger with no block: show a compact pass message.
  if (trigger === 'commit' && lines.length === 0) {
    lines.push(`[OwnMind v${VERSION}] Iron rule check: commit — ${relevant.length} rules verified ✓`);
  }

  // v1.26.90: nothing to say — stay silent rather than injecting an empty context blob into
  // every Bash tool call.
  if (lines.length === 0) return;

  console.log(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      additionalContext: lines.join('\n')
    }
  }));
}

main().catch(() => {
  // #112: fail open, but not in silence. An edit that reached the guard and threw is an edit
  // nobody checked, so the caller is told in the same words the other two wirings use. A
  // command keeps the old behaviour — exit 0, print nothing — because the everyday Bash call
  // has nothing to report and a notice on each one would be noise that trains people to skip it.
  if (resolvedTrigger === 'edit') {
    try {
      console.log(JSON.stringify({
        hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: GUARD_DID_NOT_RUN },
      }));
    } catch { /* stdout is gone too; there is nothing left to try */ }
  }
  process.exit(0);
});
