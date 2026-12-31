#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
// Node 18+ has global fetch — node-fetch is not required (dependency removed in v1.17.99).
import fs from 'fs';
import path from 'path';
import os from 'os';
import { pathToFileURL } from 'url';
import { exec, execSync } from 'child_process';
import { logEvent } from "./ownmind-log.js";
import { composeToolResponse } from "./lib/compose-tool-response.js";
import { isNetworkError, readMemoryCache, readHookInitPayload, writeMemoryCache, localSearch, findCachedMemory, enqueueOperation, readQueue, replayQueue, formatCacheAge } from './offline.js';
import { runMemorySearch } from './lib/memory-search.js';
import { runKeepingAction, saveNotice, assertEvidence, taskDoneNotice, taskDeferNotice, taskRescheduleNotice } from './lib/memory-keeping.js';
import { taskCreateDescription } from './lib/task-create-description.js';
import { appendCompliance, readComplianceEvents } from '../shared/compliance.js';
import { RULE_FULL_LAYER_SYNC, getEventDisplayName } from '../shared/lint-event-types.js';
import { shouldRetryForSyncToken, applyNewToken } from './lib/sync-token-retry.js';
import { buildApiErrorMessage } from './lib/api-error-message.js';
import { buildUpgradeNotice, stripUpgradeAction } from './lib/upgrade-notice.js';
import { describeFetchFailure } from './lib/fetch-failure.js';
import { makeNoticeHelpers } from './lib/offline-notices.js';
import { localDateOnly } from '../shared/local-date.js';
import { filterCacheableRules } from '../shared/cacheable-rules.js';
// v1.26.133 — a compact init response is not evidence that a collection is empty.
import { pickRulesForCache, mergeOfflineCacheData, previousDataForAccount } from '../shared/init-cache.js';
import { accountFingerprint } from '../shared/scanners/base.js';
import { writePrivateFile } from '../shared/private-file.js';
// v1.26.127: the tip list lives in shared/tips.js so this and INSTRUCTIONS_SOP cannot drift.
import { getRandomTip } from '../shared/tips.js';
import { hintsFromStandards, standardsFromPayload } from '../shared/invocable-standards.js';
import { projectAliases } from '../hooks/lib/project-aliases.js';
import { findMissingArgs, buildMissingArgsError } from './lib/required-args.js';
import { buildSessionLogBody } from './lib/session-log-body.js';
import { buildHandoffBody } from './lib/handoff-body.js';
import { startDailyHeartbeat } from './lib/daily-heartbeat.js';
import { writeSessionOffState, clearSessionOffState, readSessionOffState } from '../shared/session-off-state.js';
import { queueUpdateBanner } from '../shared/update-banner.js';
import {
  detectTriggerFromContext,
  sanitizeErrorMessage,
  pushBounded,
  shouldSkipDuplicate,
  resolveClientTool,
  resolveProjectName,
  getClientVersion,
} from '../shared/helpers.js';
import { parseStandardMarkdown } from '../src/utils/md-parser.js';
import { checkStandardUpload } from '../src/utils/standard-upload-check.js';
import { checkStandardFile } from './lib/standard-file-guard.js';
import { randomUUID } from 'crypto';
import { captureClientOriginContext, injectOriginSection, validateOriginContext } from '../src/utils/iron-rule-origin-context.js';
import { enrichErrorDetails } from './lib/enrich-error.js';
// v1.26.142 — the update lock is taken and released inside shared/auto-update.js now, and
// errorAliasFields went with the lock-failure event that used it. Both imports are dropped
// rather than left: this file does not type-check, so an unused import is indistinguishable
// from one that is quietly wrong.
import { logMcpCallSafe } from './lib/log-mcp-call.js';
import { refreshLocalCacheForLocale } from './lib/local-locale-refresh.js';
// v1.26.108 — `await import()` takes a module specifier, and an absolute filesystem path is
// only accidentally one. On Windows it starts with a drive letter, which the ESM loader reads
// as a URL scheme and rejects: ERR_UNSUPPORTED_ESM_URL_SCHEME. On macOS and Linux the same
// string begins with `/` and resolves, which is why this only ever failed on Windows — and
// failed into a catch that hid it.
const importFile = (p) => import(pathToFileURL(p).href);


// --- Verifiable rules cache (in-memory, loaded at init) ---
let cachedVerifiableRules = [];

function getCachedVerifiableRules() {
  if (cachedVerifiableRules.length > 0) return cachedVerifiableRules;
  // Fallback: try loading from local file cache
  try {
    const cachePath = path.join(os.homedir(), '.ownmind/cache/iron_rules.json');
    if (fs.existsSync(cachePath)) {
      cachedVerifiableRules = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    }
  } catch { /* ignore */ }
  return cachedVerifiableRules;
}

// --- Lazy-loaded verification engine ---
let evaluateConditions = null;
async function getEvaluateConditions() {
  if (evaluateConditions) return evaluateConditions;
  try {
    const mod = await importFile(path.join(os.homedir(), '.ownmind/shared/verification.js'));
    evaluateConditions = mod.evaluateConditions;
    return evaluateConditions;
  } catch {
    return null;
  }
}

// --- Cache refresh (called after iron_rule mutations) ---
const CACHE_PATH = path.join(os.homedir(), '.ownmind/cache/iron_rules.json');

async function refreshIronRulesCache() {
  try {
    const tokenParam = currentSyncToken ? `?sync_token=${currentSyncToken}` : '';
    const rules = await callApi('GET', `/api/memory/type/iron_rule${tokenParam}`);
    if (rules.new_token) currentSyncToken = rules.new_token;
    const allRules = Array.isArray(rules) ? rules : (rules.data || []);
    // v1.26.124: also keep rules carrying lint_validator — see shared/cacheable-rules.js.
    // The reply-lint hook reads this same file, and dropping its rules here made enabling a
    // reply check a no-op that reported nothing.
    const verifiable = filterCacheableRules(allRules);
    cachedVerifiableRules = verifiable;
    writePrivateFile(CACHE_PATH, JSON.stringify(verifiable, null, 2));
  } catch { /* silent fail — don't block the caller */ }
}

// --- Session audit helpers ---
function extractSessionChecks(conditions) {
  if (!conditions) return [];
  if (conditions.type === 'recent_event_exists') return [conditions];
  if (conditions.when) return extractSessionChecks(conditions.then);
  if (conditions.checks) return conditions.checks.flatMap(c => extractSessionChecks(c));
  return [];
}

/**
 * End-of-session audit (L6).
 * Only checks the recent_event_exists family of precondition rules.
 * Git-context checks (staged_files, commit_message) are handled by the L1 git pre-commit hook
 * before the action; we don't duplicate them here — if the commit completed, L1 either passed
 * (or was bypassed with --no-verify).
 */
async function auditSession() {
  try {
    if (!sessionStartTime) return { commits_checked: 0, violations_found: 0, violations: [] };
    const since = new Date(sessionStartTime).toISOString();
    const gitLog = execSync(`git log --since="${since}" --format="%H" 2>/dev/null`, { encoding: 'utf8' }).trim();
    if (!gitLog) return { commits_checked: 0, violations_found: 0, violations: [] };

    const commitHashes = gitLog.split('\n').filter(Boolean);
    const rules = getCachedVerifiableRules().filter(r =>
      r.metadata?.verification?.trigger?.includes('commit')
    );

    const evalFn = await getEvaluateConditions();
    if (rules.length === 0 || !evalFn) {
      return { commits_checked: commitHashes.length, violations_found: 0, violations: [] };
    }

    const violations = [];
    for (const hash of commitHashes) {
      for (const rule of rules) {
        const sessionChecks = extractSessionChecks(rule.metadata.verification.conditions);
        if (sessionChecks.length === 0) continue;

        const ctx = { complianceEvents };
        const result = evalFn({ operator: 'AND', checks: sessionChecks }, ctx);
        if (!result.pass) {
          violations.push({
            rule_code: rule.code,
            rule_title: rule.title,
            commit_hash: hash.substring(0, 7),
            failures: result.failures
          });
        }
      }
    }

    // Record violations using shared compliance module
    for (const v of violations) {
      appendCompliance({
        event: v.rule_code,
        action: 'violate',
        rule_code: v.rule_code,
        rule_title: v.rule_title,
        source: 'session_audit',
        commit_hash: v.commit_hash,
        failures: v.failures,
      });
    }

    return {
      commits_checked: commitHashes.length,
      violations_found: violations.length,
      violations
    };
  } catch (e) {
    return { commits_checked: 0, violations_found: 0, violations: [], error: e.message };
  }
}

const pendingUploads = new Map();

// --- Config from env ---
const API_URL_CONFIGURED = Boolean(process.env.OWNMIND_API_URL);
const API_URL = (process.env.OWNMIND_API_URL || "http://localhost:3100").replace(
  /\/$/,
  ""
);

// The wording lives in lib/offline-notices.js so a test can read it without starting a
// server, and so a notice added later cannot quietly disagree with the ones already here.
const { faultPrefix, queueNotice } = makeNoticeHelpers({
  apiUrl: API_URL,
  apiUrlConfigured: API_URL_CONFIGURED,
});
const API_KEY = process.env.OWNMIND_API_KEY || "";
// Offline answers come only from a cache this account wrote (see readMemoryCache).
const readOwnMemoryCache = () => readMemoryCache(accountFingerprint({ apiUrl: API_URL, apiKey: API_KEY }));

// --- Version & Sync Token (in-memory, per session) ---
const CLIENT_VERSION = (() => {
  try {
    // Read the version uniformly from the root package.json (single source of truth).
    const rootPkg = new URL('../package.json', import.meta.url);
    const pkg = JSON.parse(fs.readFileSync(rootPkg, 'utf8'));
    return pkg.version || '0.0.0';
  } catch { return '0.0.0'; }
})();
// Which AI tool is hosting this MCP. Cursor / Codex / Antigravity / OpenCode configs
// set OWNMIND_TOOL (what install.sh writes) or OWNMIND_CLIENT_TOOL; the resolver knows
// the precedence. Defaults to claude-code.
//
// v1.26.67 — this line read only OWNMIND_CLIENT_TOOL, which nothing in this repository
// sets, while install.sh writes OWNMIND_TOOL. Every non-Claude-Code client therefore
// sent its heartbeat as claude-code.
const CLIENT_TOOL = resolveClientTool();

let serverVersion = null;
let currentSyncToken = null;
// v1.26.148 (issue #85): the company's askable standards, reused on every response's tip.
// Held in memory rather than re-fetched: a tip is not worth a round trip, and an empty list
// simply leaves the static pool as it was.
let currentInvocableHints = [];
let hookHintsRead = false;

/**
 * The hints to draw a tip from, learned at init or, failing that, from the SessionStart
 * hook's cache.
 *
 * The fallback is not an edge case, it is the main client: Claude Code loads memory through
 * the hook and never calls `ownmind_init` (configs/CLAUDE.md states this), so on the surface
 * users see most — the tip on every tool response — an init-only list would stay empty for
 * the life of the process and the static line this change replaces would keep showing.
 *
 * The disk is read at most once per process, and only while the list is still empty.
 */
function tipInvocableHints() {
  if (currentInvocableHints.length > 0 || hookHintsRead) return currentInvocableHints;
  hookHintsRead = true;
  const payload = readHookInitPayload({ apiUrl: API_URL, apiKey: API_KEY });
  if (payload && (Array.isArray(payload.invocable_standards) || Array.isArray(payload.scoped_invocable_standards))) {
    currentInvocableHints = hintsFromStandards(standardsFromPayload(payload), TIP_PROJECT_ALIASES);
  }
  return currentInvocableHints;
}

// --- Unified version banner labels ---
const TYPE_MAP = {
  ownmind_init: 'Memory loaded',
  ownmind_get: {
    profile: 'Profile', principle: 'Working principle', iron_rule: 'Iron rule reminder',
    coding_standard: 'Coding standard', team_standard: 'Team standard', project: 'Project memory',
    env: 'Environment', portfolio: 'Portfolio', session_log: 'Session log',
    standard_detail: 'Team standard details',
  },
  ownmind_search: 'Memory search',
  ownmind_save: 'Memory write',
  ownmind_update: 'Memory write',
  ownmind_disable: 'Memory write',
  // v1.33.0 — the AI keeps the memory
  ownmind_consolidation_candidates: 'Consolidation candidates',
  ownmind_merge: 'Memories merged',
  ownmind_archive: 'Memory archived',
  ownmind_decide: 'Decision recorded',
  ownmind_restore: 'Memory restored',
  ownmind_ask_later: 'Question parked',
  ownmind_question_asked: 'Question asked',
  ownmind_lesson_set: 'Lesson decided',
  ownmind_handoff_create: 'Handoff created',
  ownmind_handoff_accept: 'Handoff accepted',
  ownmind_handoff_reopen: 'Handoff reopened',
  ownmind_task_create: 'Task card created',
  ownmind_task_list: 'Task cards',
  ownmind_task_claim: 'Task card claimed',
  ownmind_task_done: 'Task card finished',
  ownmind_task_drop: 'Task card handed back',
  ownmind_task_reschedule: 'Task card time changed',
  ownmind_task_result_seen: 'Task card result told',
  ownmind_task_reopen: 'Task card reopened',
  ownmind_bug_report_status: 'Bug report status recorded',
  ownmind_dismiss_notice: 'Notice turned off',
  ownmind_log_session: 'Session logged',
  ownmind_get_secret: 'Secret management',
  ownmind_list_secrets: 'Secret management',
  ownmind_set_secret: 'Secret management',
  ownmind_delete_secret: 'Secret management',
  ownmind_report_compliance: 'Compliance report',
  ownmind_set_locale: 'Locale preference',
};

function getVersion() { return serverVersion || CLIENT_VERSION; }
function formatTag(type) { return `[OwnMind v${getVersion()}] ${type}`; }

function resolveType(name, args) {
  const entry = TYPE_MAP[name];
  if (!entry) return name;
  if (typeof entry === 'string') return entry;
  // entry is object (ownmind_get)
  return entry[args?.type] || 'Memory loaded';
}

// --- Session tracking (for emergency shutdown log) ---
// v1.26.67: this was TOOL_NAME, a second constant resolving to the same value as
// CLIENT_TOOL. Two names for one answer in one file is how the two rules drifted apart
// in the first place, so there is now one.
let sessionStartTime = null;
const toolCallCounts = {};
let complianceEvents = [];
const COMPLIANCE_EVENTS_MAX = 500;
const AUTO_COMPLY_DEDUP_TTL_MS = 60_000;
let sessionLogged = false;
// v1.17.37: auto-detect project name (only-logic-works — don't make the user repeat
// it to the AI every time). CLAUDE_PROJECT_DIR is the project root passed in by Claude Code
// when it launches the MCP. If the user isn't in a git repo or is using another tool, fall
// back to the cwd basename.
// v1.26.98 — this derivation moved to shared/helpers.js so the activity logger can use the
// same one. Two copies would have been two answers to "which project is this" on the same
// machine, which is exactly the confusion the team page column was showing.
const AUTO_PROJECT = resolveProjectName();
// The names this directory answers to — folder first, then the git remote's repository name —
// so a team standard scoped to some projects is only named in a tip inside one of them.
// Same derivation as the SessionStart hook, so both surfaces agree on "which project is this".
const TIP_PROJECT_ALIASES = projectAliases({
  project: AUTO_PROJECT,
  projectDir: process.env.CLAUDE_PROJECT_DIR || process.env.OWNMIND_PROJECT_DIR || process.cwd(),
});

// --- v1.17.0 P4: Broadcast fetch + render ---
// Never block the tool call; failures stay silent; 2s timeout.
async function fetchBroadcastsSafely() {
  if (!API_KEY) return '';
  try {
    const controller = new AbortController();
    const to = setTimeout(() => controller.abort(), 2000);
    // v1.17.18: use CLIENT_VERSION read from package.json (process.env.OWNMIND_VERSION was
    // never being set, so broadcast inject never carried a version and the semver filter
    // skipped everything).
    const clientVersion = CLIENT_VERSION || process.env.OWNMIND_VERSION || '';
    const res = await fetch(`${API_URL}/api/broadcast/inject`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${API_KEY}`,
        ...(clientVersion ? { 'x-ownmind-version': clientVersion } : {})
      },
      body: JSON.stringify({ tool: CLIENT_TOOL, client_version: clientVersion || null }),
      signal: controller.signal
    }).finally(() => clearTimeout(to));
    if (!res.ok) return '';
    const data = await res.json();
    const bcList = Array.isArray(data.broadcasts) ? data.broadcasts : [];
    if (bcList.length === 0) return '';
    return renderBroadcasts(bcList);
  } catch {
    return '';  // network error / timeout → stay silent
  }
}

// Without this line the AI answered "noted" and the notice came back in every new
// conversation: nothing it could call turned one off.
const DISMISS_HINT = '[SYSTEM] If the user says they already know about a notice or do not want to see it again, call ownmind_dismiss_notice with its notice number. Replying "noted" does not turn it off.';

function renderBroadcasts(broadcasts) {
  const lines = ['📢 OwnMind broadcast'];
  for (const bc of broadcasts.slice(0, 3)) {
    const sev = String(bc.severity || 'info').toUpperCase();
    lines.push(`[${sev}] ${String(bc.title || '').replace(/\n/g, ' ')} (notice #${bc.id})`);
    const body = String(bc.body || '').split('\n').slice(0, 5).join(' ').slice(0, 400);
    if (body) lines.push(body);
    if (bc.cta_text) {
      const hint = bc.cta_action === 'upgrade_ownmind' ? '(let the AI run the upgrade)' : '';
      lines.push(`👉 Say "${bc.cta_text}" ${hint}`.trim());
    }
    if (bc.allow_snooze) {
      lines.push(`(Not ready? Say "snooze upgrade" to defer for ${bc.snooze_hours || 24} hours)`);
    }
    lines.push('');
  }
  if (broadcasts.length > 3) {
    lines.push(`(${broadcasts.length - 3} more broadcast(s) not shown)`);
  }
  lines.push(DISMISS_HINT);
  lines.push('---');
  return lines.join('\n');
}

// --- Helper ---
// Send MCP heartbeat so dashboard can mark this user as "installed" even
// without the scheduled scanner. Fire-and-forget — never block init.
//
// Crash-loop protection: a misconfigured MCP that starts → crashes → restarts
// in a fast loop would otherwise spam heartbeats at high rate. The module-
// scope `heartbeatSent` flag caps each MCP process at exactly one heartbeat,
// regardless of how many call sites trigger it (startup + ownmind_init).
// The flag is set BEFORE the await so parallel/rapid calls during the in-
// flight POST also short-circuit, instead of racing multiple POSTs.
let heartbeatSent = false;
// The version the server last heard from this process. Starts as the version loaded at
// startup; an auto-update moves it forward (see onApplied), so the daily beat below keeps
// reporting the version that is actually installed.
let reportedVersion = CLIENT_VERSION;
//
// v1.26.117 — OWNMIND_PREFLIGHT is the self-check starting this server on purpose, to find
// out whether the registered command produces one (scripts/install-helpers/mcp-preflight.cjs).
// That start is a diagnostic, not a session: letting it beat would refresh this machine's
// heartbeat on every self-check run, including the unattended daily one, and the heartbeat is
// what collector-silence reads to decide a machine has stopped reporting. A check that
// quietly vouches for the thing it is checking is worse than no check.
//
// The guard sits above the `heartbeatSent` one and both stay at the top of the body: the
// v1.17.x rule is that the flag is set synchronously before the await, and a comment long
// enough to push that out of sight is a comment in the wrong place (tests/heartbeat-once-
// per-process.test.js reads the first 400 characters of this function and says so).
async function sendMcpHeartbeat() {
  if (process.env.OWNMIND_PREFLIGHT === '1') return; // diagnostic start — see above
  if (heartbeatSent) return;
  heartbeatSent = true;
  try {
    await callApi('POST', '/api/usage/events', {
      events: [],
      heartbeat: {
        tool: CLIENT_TOOL,
        scanner_version: CLIENT_VERSION,
        machine: os.hostname(),
        os: os.platform(),
      },
    });
  } catch { /* silent fail — heartbeat is best-effort */ }
}

// #218: the repeating beat for a process that stays up for days (Hermes on a server).
// Scheduled at the bottom of this file through startDailyHeartbeat; not subject to the
// once-per-process guard above, which exists for crash loops that never live 24 hours.
//
// The version is read from package.json on disk each time, not from what this process
// loaded: the scheduled scanner can update the install while a long-running MCP keeps the
// old code in memory, and both write the same (user_id, tool, machine) row. Reporting the
// loaded version would flip that row back to the old number once a day.
function currentVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    if (pkg.version) return pkg.version;
  } catch { /* fall back below */ }
  return reportedVersion;
}

function sendPeriodicHeartbeat() {
  return callApi('POST', '/api/usage/events', {
    events: [],
    heartbeat: {
      tool: CLIENT_TOOL,
      scanner_version: currentVersion(),
      machine: os.hostname(),
      os: os.platform(),
    },
  }).catch(() => { /* best-effort */ });
}

async function callApi(method, path, body, _retried = false) {
  const url = `${API_URL}${path}`;
  const headers = {
    "Content-Type": "application/json",
    "x-ownmind-tool": CLIENT_TOOL,
  };
  if (API_KEY) {
    headers["Authorization"] = `Bearer ${API_KEY}`;
  }

  const opts = { method, headers };
  if (body !== undefined) {
    opts.body = JSON.stringify(body);
  }

  // #127: fetch rejects with a bare `fetch failed` and the cause discarded, which is
  // indistinguishable from every other connection fault and leaves nothing to compare against
  // a curl that works. The cause, the method, the URL and the elapsed time go into the message
  // here; the original error stays attached as `cause` so callers can still read `code`.
  const dialledAt = Date.now();
  let res;
  try {
    res = await fetch(url, opts);
  } catch (err) {
    throw new Error(
      describeFetchFailure(err, { method, url, elapsedMs: Date.now() - dialledAt }),
      { cause: err },
    );
  }
  const text = await res.text();

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }

  if (!res.ok) {
    const msg = buildApiErrorMessage(data, text);

    // v1.20.2 follow-up #2: on write 409 sync_token stale → auto-fetch a new token and retry once.
    // Background: when the user has multiple AI sessions open, session A's token gets bumped
    // by session B's writes; A's next write then 409s. Previously the AI had to manually call
    // ownmind_init and retry — bad UX.
    if (!_retried && shouldRetryForSyncToken({ method, status: res.status, errorMessage: msg, body: data })) {
      const newToken = await refreshSyncToken();
      if (newToken && applyNewToken(body, newToken)) {
        return callApi(method, path, body, true);
      }
    }

    throw new Error(`API ${res.status}: ${msg}`);
  }

  return data;
}

/**
 * v1.20.2 follow-up #2: GET /api/memory/sync-token to fetch the latest token and refresh
 * currentSyncToken — used by callApi's auto-retry. Side effects are minimal (no reset of
 * complianceEvents or other init-time side effects).
 *
 * @returns {Promise<string|null>} new token, or null on failure
 */
async function refreshSyncToken() {
  try {
    const data = await callApi('GET', '/api/memory/sync-token');
    if (data?.sync_token) {
      currentSyncToken = data.sync_token;
      return data.sync_token;
    }
  } catch {
    // Refresh failed → give up the retry and let the original 409 propagate to the caller.
  }
  return null;
}

// --- Tool definitions ---
const TOOLS = [
  {
    name: "ownmind_init",
    description:
      "Load initial memories (instructions, profile, principles, iron_rules, iron_rules_digest, active_handoff). Must be called at the start of every new conversation. iron_rules_digest is a condensed summary that must be internalized immediately as working guidelines.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    name: "ownmind_get",
    // v1.26.141: this used to end "Use standard_detail to pull the full text behind a
    // team_standard summary." Measured against production, that returns { data: [] } for a
    // standard whose text lives on its own record — the case for every standard written
    // recently. A tool description is read on every turn, so it outranked the session context
    // that was telling the AI the same wrong thing.
    description: "Retrieve memories. Pass id to read one memory in full — that is how you follow up a search result whose content was truncated. Pass type to list every memory of that type. To read a team standard you have only seen the title of, call ownmind_search with that title and then ownmind_get with the id of the row it returns: that gives you the whole standard, including any text held in child fragments, which arrive in document order in a `fragments` array. You do not need to know how a standard was stored.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Optional. A single memory id, returned in full including content and metadata. Use this after a search result shows content_truncated: true." },
        type: { type: "string", enum: ["profile", "principle", "iron_rule", "coding_standard", "team_standard", "project", "portfolio", "env", "session_log", "standard_detail"], description: "Memory type. Required unless id is given." },
        parent_id: { type: "string", description: "Optional. With type=standard_detail, return only the fragments of that one team_standard (its memory id). Omit to fetch every fragment of every standard." },
      },
      required: [],
    },
  },
  {
    name: "ownmind_search",
    // v1.26.141: the two "call this when" sentences. Everything else OwnMind delivers states
    // what is known; nothing said when to go and look, so a term that happened to match a
    // title in the startup list got looked up and the same thing said differently did not.
    // This description is in front of the model on every turn, which the startup context is
    // not — and it reaches every tool, including the ones that never see that context.
    description: "Search memories and session logs by keyword. CALL THIS when something in the request points at the user rather than at the world — a name, tool, site, process, server or decision you cannot resolve from the repo in front of you, or a phrase you would have to guess at (\"the company X\", \"our Y\", \"the usual Z\") — BEFORE you answer or start work. Also call it before you ask the user something they may have stored already. NEVER tell the user you have no information about something of theirs — a server, a project, a credential, a decision — until you have searched for it in this session; that is a claim about their memory, not about the world. Results are previews: content is cut to 400 characters, with content_length and content_truncated on each row. Call ownmind_get with that row's id to read one in full — and always do that before ownmind_update, or you will overwrite the rest of it. The response carries memory_total and memory_returned; when they differ the list was capped and a narrower query will reach the rest. Archived memories (subject ended, text true at the time) are left out unless include_archived is true.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search keyword" },
        include_archived: { type: "boolean", description: "(optional) true to also return archived memories — project memories whose subject has ended (a shipped project, a retired host). For history questions only; each row then carries `status` ('active' or 'archived'). Disabled memories are never returned." },
      },
      required: ["query"],
    },
  },
  {
    name: "ownmind_save",
    description: "⚠️ For sensitive data (passwords, tokens, API keys, credentials) use ownmind_set_secret instead — do not write secrets into memories (the memory API detects and rejects them with HTTP 400). Save a new memory: specify type, title, content, plus optional code, tags, metadata. When writing an iron_rule, the AI should also pass origin_event / user_quote describing \"why this rule was created at the time\" — if unknown, write \"user issued the rule directly\". When writing a team_standard that a person can ask for by name, set metadata.user_invocable: true together with metadata.invocation_hint — the sentence they are shown in the daily tip, in their own words. The flag without the sentence is rejected. The server checks for duplicates before inserting: an exact duplicate comes back as saved:false with duplicate_of and nothing is written; related memories of the same type come back as saved:false with `similar` (id, title, similarity, excerpt) — read them, then either ownmind_update the closest one or call ownmind_save again with force: true when none of them is this one.",
    inputSchema: {
      type: "object",
      properties: {
        type: { type: "string", enum: ["profile", "principle", "iron_rule", "coding_standard", "team_standard", "project", "portfolio", "env", "session_log"], description: "Memory type" },
        title: { type: "string", description: "Memory title" },
        content: { type: "string", description: "Memory content" },
        force: { type: "boolean", description: "(optional) true to insert even though the server found related memories or an exact duplicate. Only on a second call, after you read the `similar` list the first call returned and decided none of them is this memory. A first call never passes it." },
        code: { type: "string", description: "Related code (optional)" },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Tag list (optional). For iron_rule, use the `trigger:` prefix to mark trigger conditions, e.g. trigger:git, trigger:commit, trigger:deploy, trigger:delete",
        },
        metadata: {
          type: "object",
          description: "Additional metadata (optional). For an iron_rule, `required_skills` lists the skills the rule tells the AI to use (e.g. [\"zh-tw-doc-copy\"]); each machine that loads the rule says so when one is not installed there. Leave it out and OwnMind guesses it from backticked names the rule calls skills or calls up (\"use skill `x`\", \"調用 `x`\"); the response carries required_skills_note when it did. [] means the rule needs no skill. Sending metadata back with required_skills_source: \"auto\" keeps the list a guess; to set your own list, leave that key out.",
        },
        // v1.18.2: iron_rule only — AI fills in time-and-place context
        origin_event: {
          type: "string",
          description: "(iron_rule only) Event description inferred by the AI from conversation context. Example: \"Upgrade-helper testing surfaced an IR-XXX misapplied scenario.\" If unknown, write \"user issued the rule directly, no work context.\"",
        },
        user_quote: {
          type: "string",
          description: "(iron_rule only) The user's verbatim quote that triggered the rule's creation (optional). Example: \"I think iron rules should record their time-and-place context.\"",
        },
        origin_confidence: {
          type: "string",
          enum: ["high", "user_direct", "unknown"],
          description: "(iron_rule only) Confidence in the captured context: high = confidently inferred from conversation; user_direct = user issued the rule directly; unknown = cannot determine. Default unknown.",
        },
        related_rules: {
          type: "array",
          items: { type: "string" },
          description: "(iron_rule only) Related iron rule codes (optional). Example: ['IR-XXX', 'IR-YYY']",
        },
        // v1.19: iron rule tier
        tier: {
          type: "string",
          enum: ["critical", "default", "advisory"],
          description: "(iron_rule only) Rule tier (optional, default \"default\"). critical = core hard rule, blocked since v1.20; default = standard rule, raises a warning; advisory = pure hint, only logged.",
        },
      },
      required: ["type", "title", "content"],
    },
  },
  {
    name: "ownmind_update",
    description: "⚠️ For sensitive data (passwords, tokens, API keys, credentials) use ownmind_set_secret instead — do not write secrets into memories (the memory API detects and rejects them with HTTP 400). Update an existing memory: provide the memory ID and an update_reason. The previous content is automatically archived to history.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "number", description: "Memory ID" },
        title: { type: "string", description: "Updated title (optional; keeps existing title if omitted). Must be non-empty when provided. Iron rule titles still go through the quality check." },
        content: { type: "string", description: "Updated content (optional; keeps existing content if omitted)" },
        update_reason: { type: "string", description: "Reason for the update (required)" },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Updated tags (optional). For iron_rule, use the `trigger:` prefix, e.g. trigger:commit, trigger:deploy",
        },
        metadata: {
          type: "object",
          description: "Updated metadata (optional). MERGED into the stored metadata: each key you send replaces that key, keys you leave out keep their stored value, and a key sent as null is removed (e.g. {\"enforcement\": null}). A nested object you send (verification, enforcement) replaces that key as a whole, so send all of it. On a team_standard, two keys control the daily tip: `user_invocable: true` marks a standard a person can ask for by name, and `invocation_hint` is the one-line sentence they are shown, written in their words (e.g. 想把東西變成網址傳給人看？直接說「幫我發 pages」). Both are required together — the flag without the sentence is rejected. A standard with neither is never named in a tip. Add `invocation_projects` (a list of project folder or repository names, e.g. [\"idaytour\"]) when the sentence only makes sense inside those projects; the tip then shows it only in sessions started there. On an iron_rule, `required_skills` is the list of skills the rule needs; a list you send is kept as yours, and leaving it out keeps the stored one.",
        },
        // v1.19: iron rule tier
        tier: {
          type: "string",
          enum: ["critical", "default", "advisory"],
          description: "(iron_rule only) Rule tier (optional). One of: critical, default, advisory.",
        },
      },
      required: ["id", "update_reason"],
    },
  },
  {
    name: "ownmind_disable",
    description: "Disable a memory that is wrong or superseded (an iron rule withdrawn, a fact that was never true, a duplicate that lost a merge). A disabled memory never comes back into search. For a project memory whose subject has simply ended — the project shipped, the host was retired — use ownmind_archive instead, which keeps it readable as history. A reason is required.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "number", description: "Memory ID" },
        reason: { type: "string", description: "Reason for disabling" },
      },
      required: ["id", "reason"],
    },
  },
  // v1.33.0 — the AI keeps the memory. The monthly consolidation card (整理記憶 YYYY-MM, project
  // ownmind) is worked with these; the judgement rules live in
  // the ownmind-consolidate skill. Every write answers with a `notice` the AI
  // relays, ending in 要撤銷跟我說一聲, because the person pressed nothing and the chat is where
  // the undo is offered. See openspec/changes/v1.33.0-ai-keeps-the-memory/spec.md.
  {
    name: "ownmind_consolidation_candidates",
    description: "What the server found worth a look for the monthly memory consolidation card, computed from the caller's own memories and changing nothing: duplicates (pairs of same-type memories with high text similarity), concluded (project memories whose title carries a done marker such as 【已結案】 or 【已過時】), stale (project memories untouched for 90 days — a flag only, never archive on that alone), waiting (memories still marked 待決定 / 待確認 / 待執行), lessons older than 7 days, and task cards closed this month. Call it first when working the card, right after ownmind_task_claim. The judgement is yours, following the `ownmind-consolidate` skill: merge true duplicates with ownmind_merge, archive concluded project memories with ownmind_archive, settle waiting items with ownmind_decide when a newer memory answers them, park with ownmind_ask_later what only the person can answer, keep or dismiss lessons with ownmind_lesson_set. Append a progress line to the card as you go, so a run that stops half-way leaves a trail the next run continues from.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    name: "ownmind_merge",
    description: "Merge two active memories of the same type that say the same thing: `keep` stays active, `drop` is disabled with the reason 'merged into #keep' and can never come back as a historical fact. When the two conflict, the newer wins: if `keep` is the older one, ownmind_update it with the newer wording first, then merge; the older text goes to history, not into the kept body. Use it only for true duplicates — the pairs ownmind_consolidation_candidates lists, or the `similar` rows a save returned. A memory that is wrong or superseded goes to ownmind_disable; one whose subject has ended goes to ownmind_archive. Relay the returned notice to the person.",
    inputSchema: {
      type: "object",
      properties: {
        keep: { type: "number", description: "Memory id that stays active" },
        drop: { type: "number", description: "Memory id that is disabled as 'merged into #keep'" },
      },
      required: ["keep", "drop"],
    },
  },
  {
    name: "ownmind_archive",
    description: "Archive a project memory whose subject has ended — the project shipped, the host was retired, the decision was carried out — so it leaves the local index, the sync payload and the default search but stays readable with ownmind_search include_archived: what it says was true at the time. Not for memories that are wrong or superseded (those go to ownmind_disable), and never for an iron rule, team standard, preference or env — the server refuses anything but type project with 409. Before archiving something as finished, check git log, the file system or the server; ask the person with ownmind_ask_later only about things outside the machine. Pass the reason in plain words. Relay the returned notice; ownmind_restore undoes it.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "number", description: "Memory id (type project)" },
        reason: { type: "string", description: "Why its subject has ended, in plain words; shown on the console next to the row" },
      },
      required: ["id", "reason"],
    },
  },
  {
    name: "ownmind_decide",
    description: "Record that a memory marked 待決定 / 待確認 / 待執行 has been settled, citing the memory that settles it: the content becomes 決定（date，依據 #source_id）：decision above the old text, and the old text goes to history. `source_id` must be a memory of the same person created after `id` — the server refuses an older source with 409 source must be newer. Find the answer in memories created after the waiting one and cite that id; do not decide from your own reading of the situation. Afterwards: a one-off item is archived with ownmind_archive; a standing decision stays active and you remove 待決定 from its title with ownmind_update. Relay the returned notice.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "number", description: "The waiting memory" },
        decision: { type: "string", description: "What was decided, one or two sentences" },
        source_id: { type: "number", description: "The newer memory that records the answer" },
      },
      required: ["id", "decision", "source_id"],
    },
  },
  {
    name: "ownmind_restore",
    description: "Put an archived memory back to active, with the archive reason cleared (the console 還原 button calls the same route). Call it when the person asks to undo an archive, or when the consolidation pass archived something that is still running. Only archived rows; a disabled memory is not restored this way. Relay the returned notice.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "number", description: "Memory id" },
      },
      required: ["id"],
    },
  },
  {
    name: "ownmind_ask_later",
    description: "Park a question for the person about one memory, to be asked at a natural moment in a session whose project matches the memory's (at most three per session start). Use it only for what the machine cannot answer — did a colleague open the API, was the form resent; git log, the file system and the server answer the rest, so check those first. One open question per memory; a second call replaces the text. Being listed in a session's context is not being asked: right after you put the question to the person, call ownmind_question_asked with its Q# number as question_id. A question asked on two different days and still unanswered 14 days later archives its project memory automatically (兩次未確認，自動歸檔), so park only what is worth that. Relay the returned notice.",
    inputSchema: {
      type: "object",
      properties: {
        memory_id: { type: "number", description: "The memory the question is about" },
        question: { type: "string", description: "The question, in the person's words, one line" },
      },
      required: ["memory_id", "question"],
    },
  },
  {
    name: "ownmind_question_asked",
    description: "Record that you have just asked the person one of the questions listed under 'Questions for the person' at session start (the Q# number). Call it right after you asked, in the conversation, whether or not they answered — not when a question was only read at session start or still waits for a natural moment. Only these calls count as asking: a question asked on two different days and unanswered 14 days after the latest ask archives its project memory, so never call it for a question you did not put to the person. When they answer, settle the memory with ownmind_decide or ownmind_archive as the session context says; that closes the question.",
    inputSchema: {
      type: "object",
      properties: {
        question_id: { type: "number", description: "The question id: the number after Q# in the session context, not the memory id" },
      },
      required: ["question_id"],
    },
  },
  {
    name: "ownmind_lesson_set",
    description: "Decide one lesson that ownmind_log_session stored: status 'promoted' turns it into a project memory now (the console 還是留 button does the same); status 'dismissed' drops it with a one-line reason, required then. Use it at the monthly pass on the lessons ownmind_consolidation_candidates lists (older than 7 days): keep the ones still true and not already fixed in code or CLAUDE.md, dismiss the rest with the reason. A lesson seen a second time is promoted by the server on its own; this tool is for the rest. Relay the returned notice; to take back a promotion, archive the memory it made with ownmind_archive.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "number", description: "Lesson id" },
        status: { type: "string", enum: ["promoted", "dismissed"], description: "promoted = make it a project memory now; dismissed = drop it with a reason" },
        reason: { type: "string", description: "(required with dismissed) One line: why it is not worth keeping, e.g. already fixed in CLAUDE.md" },
      },
      required: ["id", "status"],
    },
  },
  {
    name: "ownmind_handoff_create",
    description:
      "Create a handoff record so another tool or session can take over unfinished work.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Project name" },
        content: { type: "string", description: "Handoff content" },
        // v1.30.4: worded like ownmind_log_session's, which is the same decision on the same
        // two fields. Left as a bare "(optional)", `from_model` would go permanently empty —
        // an AI that can name its own model has no reason to volunteer it, and the console
        // groups handoffs by that column.
        from_tool: { type: "string", description: "(optional) Source tool name (e.g., claude-code, cursor, codex). Defaults to the tool hosting this MCP." },
        from_model: { type: "string", description: "(optional) Source model name (e.g., claude-opus-5, gpt-5). Supply it when you know it; it is recorded as unreported rather than guessed." },
        from_machine: { type: "string", description: "Source machine name (optional)" },
      },
      required: ["project", "content"],
    },
  },
  {
    name: "ownmind_handoff_accept",
    description: "Accept a pending handoff record.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "number", description: "Handoff record ID" },
        accepted_by: { type: "string", description: "Acceptor name" },
      },
      required: ["id", "accepted_by"],
    },
  },
  {
    name: "ownmind_handoff_reopen",
    description: "Put an accepted handoff back to pending, so the next session that starts in that project picks it up again (the console 重開 button does the same). Use it when a session accepted a handoff it did not actually carry on — a test window that swallowed it, or the person asks to undo the accept. Not for a handoff that was finished; that one stays accepted. Relay the returned notice.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "number", description: "Handoff record ID" },
      },
      required: ["id"],
    },
  },
  {
    name: "ownmind_dismiss_notice",
    description: "Turn off an OwnMind notice (the 📢 broadcast lines) for this person in every tool and on every machine. CALL THIS when the user says they already know about a notice, it is handled, or they do not want to see it again — saying \"noted\" back to them does NOT turn it off, and it will reappear in the next conversation. Each notice shows its number as (notice #N). Pass snooze_hours instead to hide it for a while, only on notices that offer a snooze.",
    inputSchema: {
      type: "object",
      properties: {
        broadcast_id: { type: "number", description: "The notice number shown as (notice #N)" },
        snooze_hours: { type: "number", description: "(optional) Hide it for this many hours instead of for good. Only for notices that offer a snooze." },
      },
      required: ["broadcast_id"],
    },
  },
  {
    name: "ownmind_log_session",
    description: "Log a work session's summary and context. Must be called before a conversation ends; does not require user confirmation. Pass `lessons` whenever the work got stuck at any point: each one says where it got stuck, what unstuck it, and what to do differently next time. A lesson that says the same thing as an earlier one is promoted into a project memory by the server at once (seen a second time); the rest wait for the monthly consolidation pass, where the AI keeps or dismisses them with ownmind_lesson_set. Nobody reviews them in the console, so do not write a lesson into memory yourself at close.",
    inputSchema: {
      type: "object",
      properties: {
        summary: { type: "string", description: "Session summary (1-2 sentences describing what was done)" },
        lessons: {
          type: "array",
          description: "(v1.31.0) What this session learned. One entry per time the work got stuck. Leave it out only when nothing got stuck.",
          items: {
            type: "object",
            properties: {
              stuck: { type: "string", description: "Where the work got stuck, in one sentence" },
              fix: { type: "string", description: "(optional) What unstuck it" },
              next_time: { type: "string", description: "(optional) What to do differently next time" },
            },
            required: ["stuck"],
          },
        },
        tool: { type: "string", description: "(optional) Tool used (e.g., claude-code, cursor, codex). Defaults to the tool hosting this MCP." },
        model: { type: "string", description: "(optional) Model used (e.g., claude-opus-5, gpt-5). Supply it when you know it; it is recorded as unreported rather than guessed." },
        machine: { type: "string", description: "Machine the session ran on (optional)" },
        details: {
          type: "object",
          description: "Structured context report",
          properties: {
            project: { type: "string", description: "Primary project name" },
            duration_turns: { type: "number", description: "Number of conversation turns" },
            actions: { type: "array", items: { type: "string" }, description: "Action types performed (e.g., code_edit, git_commit, deploy, debug, research)" },
            rules_triggered: { type: "array", items: { type: "string" }, description: "Iron rule codes triggered (e.g. IR-XXX)" },
            rules_complied: { type: "array", items: { type: "string" }, description: "Iron rule codes complied with" },
            rules_skipped: { type: "array", items: { type: "string" }, description: "Iron rule codes skipped" },
            friction_points: { type: "string", description: "Friction points the user encountered" },
            suggestions: { type: "string", description: "Improvements to OwnMind the AI observed" },
          },
        },
      },
      required: ["summary"],
    },
  },
  // v1.31.3 — task cards an AI session can pick up. See docs/task-runner.md.
  // v1.33.0 — done with evidence closes the card; nobody reviews it. The verification the AI
  // ran and what it printed is the evidence, and ownmind_task_reopen is the undo.
  {
    name: "ownmind_task_create",
    // Issue #242, part 2: in a DaaS session only (the trial), one more sentence has the AI write
    // a card for a check that has to wait (mcp/lib/task-create-description.js).
    description: taskCreateDescription("Write a task card for one AI session to pick up later: a project, a title, and a body that is the whole brief (at most 4000 characters — a card that needs more is more than one session's work; split it). Use when the person says to queue, park, or hand off a piece of work rather than do it now. Set auto=true only when the person says it may be done unattended.", AUTO_PROJECT),
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Project name (the repository folder name)" },
        title: { type: "string", description: "One line: what done looks like" },
        body: { type: "string", description: "The brief: context, files, how to verify. At most 4000 characters" },
        links: { type: "object", description: "(optional) name → URL, e.g. { issue: 'https://...' }", additionalProperties: { type: "string" } },
        auto: { type: "boolean", description: "(optional) true when a scheduled run of this person's own account may pick it up with nobody watching. A scheduled run never takes a card someone else opened" },
        private: { type: "boolean", description: "(optional) true to hide the card from other members" },
        not_before: { type: "string", description: "(optional) The earliest time the card may be worked, when the work can only be done or checked from then on: ISO 8601 with the person's offset, e.g. 2026-12-18T11:00:00+08:00 (a time without an offset is refused). The card is listed before then but nobody can claim it" },
      },
      required: ["project", "title"],
    },
  },
  {
    name: "ownmind_task_list",
    description: "Open and claimed task cards. Pass project to see a project's queue, mine=true for the cards this person owns or holds, or both for theirs in that project. Call this when the person says 'continue #N', 'what is queued', or 'pick a card'. A card with too_early=true waits until its not_before and cannot be claimed yet; one with needs_owner=true was deferred too many times and waits for its owner to decide; one with overdue=true was for a scheduled run and is still open 2 or more hours after its not_before, and opened_by_me says whether this person opened it.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Project name; the queue of that project" },
        mine: { type: "boolean", description: "true: cards this person owns or has claimed, in every project unless project is given too" },
      },
    },
  },
  {
    name: "ownmind_task_claim",
    description: "Take a task card for this session. Refused when someone else holds it, and refused before the card's not_before (the error says until when). If the person who opened the card says it can be worked now, or that its time is wrong, change or clear that time with ownmind_task_reschedule first (only that person can); a scheduled run never does. A card held by this person from another conversation moves to this one. A scheduled run passes scheduled_run: true: it then takes only an open card marked auto that this person opened and nobody holds, and stops when refused. A claim older than 24 hours is handed back by the server.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "number", description: "Card id" },
        scheduled_run: { type: "boolean", description: "true only when this session is a scheduled run with nobody in the conversation, or the background subagent working the memory consolidation card. Refused then unless the card is open, marked auto, opened by this person and held by nobody, this person's other sessions included" },
      },
      required: ["id"],
    },
  },
  {
    name: "ownmind_task_done",
    description: "Finish the card this session holds. Run the card's verification first — the 'how to verify' in its body: the test, the command, the page — and pass what it printed as `evidence`; the server refuses done without it, and a method with no output is not evidence. result says what changed and where; links may add a branch, merge request or commit. done closes the card: there is no review step, the monthly consolidation report lists it, and ownmind_task_reopen (or the console 退回 button) brings it back. Relay the returned notice.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "number", description: "Card id" },
        result: { type: "string", description: "What was done and where to look. At most 4000 characters" },
        evidence: { type: "string", description: "The verification you ran and what it printed — command and output, test counts, the page you opened. At least 20 characters; a method with no result is refused" },
        links: { type: "object", description: "(optional) name → URL", additionalProperties: { type: "string" } },
      },
      required: ["id", "result", "evidence"],
    },
  },
  {
    name: "ownmind_task_drop",
    description: "Hand back the card this session holds, with the reason it could not be finished (a question for the owner, a card too big, out of time). The reason is appended to the card. When the work cannot be done or checked yet but will be later (the run it checks has not finished), pass retry_at: the card waits until then and nobody can claim it before. An unattended (auto) card deferred 3 times is not deferred a 4th time: it waits for its owner instead, and no scheduled run takes it again. Relay the returned notice.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "number", description: "Card id" },
        reason: { type: "string", description: "Why it is handed back" },
        retry_at: { type: "string", description: "(optional) When to try again: ISO 8601 with the person's offset, e.g. 2026-12-19T11:00:00+08:00, later than now. Defers the card to that time" },
      },
      required: ["id", "reason"],
    },
  },
  // PR #243 review: a card written with the wrong time could be taken by nobody, its owner
  // included. Its owner changes or clears that time; the server refuses everyone else.
  {
    name: "ownmind_task_reschedule",
    description: "Change or clear the time a task card waits for (its not_before). Only the person who opened the card can, and only while it is open; anyone else is refused. Use it when that person says, in this conversation, that the time on the card is wrong (the wrong year, a typo) or that it can be worked now. Never from a scheduled run, and never to put off a card you cannot finish: that is ownmind_task_drop with retry_at, which counts toward the limit on deferrals. OwnMind keeps no schedule: if a run was scheduled for the card's old time, move that run to the new time. Relay the returned notice.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "number", description: "Card id" },
        not_before: { type: "string", description: "The new time: ISO 8601 with the person's offset, e.g. 2026-12-18T11:00:00+08:00, later than now. An empty string clears it, so the card can be taken now" },
      },
      required: ["id", "not_before"],
    },
  },
  // Issue #242, part 2: the person was told a finished card's result, so the next conversation
  // in the project stops listing it. Never a run's: nobody was told there.
  {
    name: "ownmind_task_result_seen",
    description: "Record that the person has been told the result of a finished task card, so the next conversation in its project stops listing it. Call it right after you told the person the result in this conversation, once per card. Never from a scheduled or unattended run, never before you have told them, and never for a result you did not tell: the listing is how the result reaches them. Only the person who opened the card can.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "number", description: "Card id" },
      },
      required: ["id"],
    },
  },
  {
    name: "ownmind_bug_report_status",
    description: "Record what was decided about a bug report (admins only): triaged, in_progress, fixed, or wontfix with a reason. Call this when the person says a report is handled, is being worked on, or will not be fixed. fixed and wontfix close the report, and the person who sent it is told at their next conversation.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "number", description: "Bug report id" },
        status: { type: "string", enum: ["triaged", "in_progress", "fixed", "wontfix"], description: "The new status" },
        status_reason: { type: "string", enum: ["by_design", "duplicate", "low_priority", "cannot_reproduce", "wontfix_other"], description: "(required with wontfix) Why it will not be fixed" },
        status_reason_note: { type: "string", description: "(required with wontfix_other; optional otherwise) One line the reporter reads" },
      },
      required: ["id", "status"],
    },
  },
  {
    name: "ownmind_task_reopen",
    description: "Put a done task card back to open with a note saying why (the console 退回 button does the same); owner or admin only. Use it when the person says the work was not actually done, or the evidence turned out to be wrong. The claim, result and evidence are cleared and the note is appended to the card, so the next session sees why it came back. Not for a card someone else holds — that is theirs to drop. Relay the returned notice.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "number", description: "Card id" },
        note: { type: "string", description: "(optional) Why it is reopened, one line; appended to the card" },
      },
      required: ["id"],
    },
  },
  {
    name: "ownmind_get_secret",
    description: "Retrieve a secret's value. Requires the key.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Secret key" },
      },
      required: ["key"],
    },
  },
  {
    name: "ownmind_list_secrets",
    description: "List all stored secret keys (values not included).",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    name: "ownmind_set_secret",
    description: "Save or update a secret (upsert: if the key already exists, the value is overwritten).",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Secret key" },
        value: { type: "string", description: "Secret value" },
        description: { type: "string", description: "Description (optional)" },
      },
      required: ["key", "value"],
    },
  },
  {
    name: "ownmind_delete_secret",
    description: "Permanently delete a secret. Warning: deletion is irreversible. Recommended: confirm the key with ownmind_list_secrets first to avoid accidental deletion.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Secret key to delete" },
      },
      required: ["key"],
    },
  },
  {
    name: "ownmind_report_compliance",
    description: "Report iron rule compliance. When an iron rule is triggered, the AI must call this tool to report whether it complied. action: 'comply' (complied), 'skip' (user asked to skip), 'violate' (violated).",
    inputSchema: {
      type: "object",
      properties: {
        rule_title: { type: "string", description: "Iron rule title" },
        rule_code: { type: "string", description: "Iron rule code (e.g. IR-XXX)" },
        action: { type: "string", enum: ["comply", "skip", "violate"], description: "comply = complied; skip = user asked to skip; violate = violated" },
        context: { type: "string", description: "Operation context that triggered the rule (optional)" },
      },
      required: ["rule_title", "action"],
    },
  },
  {
    name: "ownmind_upload_standard",
    description: "Read a local Markdown standard file and produce a chunked preview. Returns chunk titles and diff statistics.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "Absolute path to the Markdown file" },
        title: { type: "string", description: "Standard title (optional; defaults to the file name)" },
      },
      required: ["file_path"],
    },
  },
  {
    name: "ownmind_confirm_upload",
    description: "Confirm and commit the standard upload. Requires the session_id returned by upload_standard.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "The session_id returned by the upload stage" },
      },
      required: ["session_id"],
    },
  },
  {
    name: "ownmind_report_bug",
    description: "Report a bug or design issue in OwnMind itself (plain words: the user thinks OwnMind misbehaved and wants to tell the developer).\n\nIMPORTANT: Before calling this tool, show the field contents to the user, then wait until they type the submit phrase, and pass exactly what they typed as confirm_string.\n\nThis is a protocol you are asked to follow, NOT something the server enforces. The server checks that confirm_string has the expected value; it cannot tell whether you or the user produced those characters. Report which it was in confirmation_declared: 'user_typed' only when the user actually typed the phrase in response to your preview, 'ai_filled' when you supplied it yourself. Reports are read by a person deciding what to act on, and one that nobody looked at is worth knowing about as such.\n\nWrite what a key or a password was for, never the value. The server replaces whatever looks like one with [REDACTED] before it stores the report and lists the fields it changed in masked_fields; when that is not empty, tell the user which ones, because the stored text is then not the one they confirmed.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "One-line problem description" },
        description: { type: "string", description: "Full reproduction steps + expected vs actual behavior" },
        severity: {
          type: "string",
          enum: ["low", "medium", "high", "critical"],
          description: "Severity (blocked → medium; error raised → high; repeatedly triggered → critical)",
        },
        component: { type: "string", description: "Module where the error occurred (e.g., memory, setup, lint)" },
        reproduce_input: { type: "string", description: "Minimal input that reproduces the error" },
        context_summary: {
          type: "object",
          description: "Surrounding conversation snippet + environment info (the system mandatorily passes this through a PII masking middleware)",
        },
        bug_fingerprint: {
          type: "string",
          description: "Error fingerprint. Prefer the value from a server suggest_report response. If reporting a newly discovered design issue with no matching registered fingerprint, use \"clt_user_reported_other\" instead of inventing a name (free-form names are rejected with HTTP 400).",
        },
        related_lint_event_ids: {
          type: "array",
          items: { type: "number" },
          description: "(optional) Associated reply-lint event ids",
        },
        confirm_string: {
          type: "string",
          description: "Pass back what the user typed, verbatim. If you do not know the phrase, call with your best attempt: the server refuses with an error naming the required phrase, and you then show the user that phrase and ask them to type it. Do not ask the user to guess. The server checks this value only; it cannot see who produced it, so this one is on you. Whichever it was, say so in confirmation_declared.",
        },
        confirmation_declared: {
          type: "string",
          enum: ["user_typed", "ai_filled"],
          description: "Who produced confirm_string. 'user_typed' only when the user typed the phrase after seeing your preview; 'ai_filled' when you supplied it. Nothing verifies this — it is your statement, recorded as such, and it is what tells the person reading these reports whether anyone else has looked at this one. An absent or unrecognised value is recorded as 'unknown'.",
        },
      },
      required: ["title", "description", "bug_fingerprint", "confirm_string", "confirmation_declared"],
    },
  },
  {
    name: "ownmind_report_check_feedback",
    description: "Record whether an OwnMind compliance check got it right. Call this when the user replies \"誤判 <id>\" (or otherwise says a block was wrong) with verdict 'false_positive', and when they confirm a block was a good catch with verdict 'correct'. The check id is the number shown to them in the block notice.\n\nThis is the ONLY way a verdict is recorded. The user typing \"誤判 770\" does nothing on its own — nothing reads their message but you. Until this call is made the check stays unrated, and the false-positive rate, which is the threshold for switching enforcement on for anyone else, is computed from nothing.\n\nDo not call it on your own judgement of a block. It records what the user said, and a rate the AI filled in for itself measures the AI.",
    inputSchema: {
      type: "object",
      properties: {
        check_id: {
          type: "number",
          description: "The check id shown in the block notice (the number in \"誤判 770\")",
        },
        verdict: {
          type: "string",
          enum: ["false_positive", "correct"],
          description: "'false_positive' = the user says the block was wrong; 'correct' = they confirmed it was right",
        },
      },
      required: ["check_id", "verdict"],
    },
  },
  {
    name: "ownmind_session_off",
    description: "Temporarily disable OwnMind hooks for this session (response-quality lint + pre-commit check). AI responses will not be intercepted or rewritten; git commits will not be blocked by iron rules. Automatically restored when a new session starts, or call ownmind_session_on to re-enable immediately. While disabled, every 10 AI responses the user sees a terminal reminder \"OwnMind is currently disabled\".",
    inputSchema: {
      type: "object",
      properties: {
        reason: { type: "string", description: "Reason for disabling (optional; recorded for audit purposes)" },
      },
      required: [],
    },
  },
  {
    name: "ownmind_session_on",
    description: "Re-enable OwnMind hooks for this session (response-quality lint + pre-commit check). The state file is removed; the next AI response / git commit will run the hooks normally.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    name: "ownmind_set_locale",
    description: "Sets the language OwnMind's own tool and gate messages display in, across all of this user's machines (this does not translate the user's other content, only OwnMind's own output). Takes effect immediately on this machine; on the user's other machines it takes effect at each one's next session start. Pass 'zh', 'en' or 'ja' to pin that language; pass 'auto' to clear the preference so it reverts to each machine's OS-detected language.",
    inputSchema: {
      type: "object",
      properties: {
        locale: {
          type: "string",
          enum: ["zh", "en", "ja", "auto"],
          description: "Language code to pin ('zh' | 'en' | 'ja'), or 'auto' to clear the stored preference and follow the OS language instead.",
        },
      },
      required: ["locale"],
    },
  },
];

// --- Tool handlers ---
async function handleTool(name, args) {
  // Session tracking
  if (!sessionStartTime) sessionStartTime = Date.now();
  toolCallCounts[name] = (toolCallCounts[name] || 0) + 1;

  // Client-side required-argument guard (mirrors src/utils/require-fields.js).
  // Reject an incomplete call before any network round-trip, so a caller that
  // delivers a partial arguments object gets a fast, actionable error instead of
  // a confusing server-side 400 that looks like OwnMind dropped the fields.
  // `required` is derived from each tool's own inputSchema, so new tools are
  // covered automatically.
  const requiredArgs = TOOLS.find((t) => t.name === name)?.inputSchema?.required;
  const missingArgs = findMissingArgs(name, args, requiredArgs);
  if (missingArgs.length > 0) {
    throw new Error(buildMissingArgsError(name, missingArgs, args));
  }

  switch (name) {
    case "ownmind_init": {
      // Reset session state (the MCP process may outlive a single session).
      complianceEvents = [];
      let data;
      try {
        data = await callApi("GET", `/api/memory/init?client_version=${CLIENT_VERSION}&compact=true${AUTO_PROJECT ? `&project=${encodeURIComponent(AUTO_PROJECT)}` : ''}`);
      } catch (initErr) {
        if (isNetworkError(initErr)) {
          const cache = readOwnMemoryCache();
          if (cache) {
            logEvent('init', { status: 'offline', details: { saved_at: cache.saved_at } });
            return {
              _offline: true,
              _offline_notice: faultPrefix(initErr)
                + `[OwnMind offline mode] Data is served from the local cache (${formatCacheAge(cache.saved_at)}) and may be behind the server`,
              // No invocable hints on this path, deliberately: the offline cache keys memories by
              // type and its `team_standard` bucket is filled from the init response's
              // `team_standards` field, which only a non-compact response carries — and every
              // caller asks for compact. Measured on this machine 2026-08-12: the cache file has
              // no `team_standard` key at all. So there is nothing here to derive hints from, and
              // an offline session falls back to the static pool.
              iron_rules: cache.data.iron_rule || [],
              principles: cache.data.principle || [],
              profile: (cache.data.profile || [])[0] || null,
              coding_standards: cache.data.coding_standard || [],
              team_standards: cache.data.team_standard || [],
              projects: cache.data.project || [],
              envs: cache.data.env || [],
              portfolios: cache.data.portfolio || [],
            };
          }
        }
        throw initErr;
      }
      if (data.sync_token) {
        currentSyncToken = data.sync_token;
      }
      if (Array.isArray(data.invocable_standards) || Array.isArray(data.scoped_invocable_standards)) {
        currentInvocableHints = hintsFromStandards(standardsFromPayload(data), TIP_PROJECT_ALIASES);
      }
      if (data.server_version) serverVersion = data.server_version;
      // The update command is fixed on this side (mcp/lib/upgrade-notice.js). The server's
      // own command and message are dropped before `data` reaches the AI or the cache, so the
      // AI sees one command — ours — and not a server-supplied one beside it.
      const upgradeNotice = buildUpgradeNotice(data.upgrade_action, data.server_version);
      if (upgradeNotice) data._upgrade_notice = upgradeNotice;
      data.upgrade_action = stripUpgradeAction(data.upgrade_action);
      data._client_version = CLIENT_VERSION;
      // Enforcement Alerts are already embedded in iron_rules_digest by the server — no need to re-format on the client.
      // E4: Sync verifiable rules to local cache
      // v1.26.124: "verifiable" is now "anything a cache consumer needs" — the reply-lint
      // hook's rules live here too. See shared/cacheable-rules.js.
      //
      // v1.26.133: this request asks for `compact=true`, and a compact response carries
      // `iron_rules_digest` rather than `iron_rules`. So `data.iron_rules || []` filtered an
      // empty array on every single init and wrote `[]` over the cache. Measured on Windows
      // 2026-08-10: the account's only rule carrying a lint_validator was in the cache at
      // 20:25 and gone at 20:30 after one init — leaving the reply-lint Stop hook with zero
      // validators for the rest of the session. See shared/init-cache.js.
      //
      // When the response cannot answer, ask the endpoint that can; when that fails too,
      // leave the cache as it is. `absent` is not `empty`.
      let ironRules = Array.isArray(data.iron_rules) ? data.iron_rules : null;
      if (!ironRules) {
        try {
          const fetched = await callApi('GET', '/api/memory/type/iron_rule');
          ironRules = pickRulesForCache(null, Array.isArray(fetched) ? fetched : fetched?.data);
        } catch { /* offline or 5xx: both caches keep what they already hold */ }
      }

      if (ironRules) {
        try {
          const verifiableRules = filterCacheableRules(ironRules);
          cachedVerifiableRules = verifiableRules;
          const cachePath = path.join(os.homedir(), '.ownmind/cache/iron_rules.json');
          writePrivateFile(cachePath, JSON.stringify(verifiableRules, null, 2));
        } catch { /* silent fail */ }
      }

      // Write full memory cache for offline fallback.
      // v1.26.133: merged rather than replaced, for the same reason — a compact response
      // carries no team standards, coding standards, projects, envs or portfolios, and
      // storing `|| []` for each erased them from the offline cache on every session start.
      // The offline probe on 2026-08-10 came back with no iron rules and no team standards
      // for precisely that.
      //
      // The `account` stamp is what makes merging safe. Replacing needed no such question;
      // keeping what is already on disk does, because a key pointing at another account must
      // not inherit this one's collections. Same rule as the SessionStart cache (v1.26.82):
      // an unattributed cache counts as somebody else's.
      try {
        const fingerprint = accountFingerprint({ apiUrl: API_URL, apiKey: API_KEY });
        writeMemoryCache({
          saved_at: new Date().toISOString(),
          sync_token: data.sync_token || null,
          account: fingerprint,
          data: mergeOfflineCacheData(
            previousDataForAccount(readMemoryCache(), fingerprint), data, ironRules,
          ),
        });
      } catch { /* silent fail */ }

      // Queue replay: send any queued operations now that server is online
      const replayResult = await replayQueue(callApi, currentSyncToken, accountFingerprint({ apiUrl: API_URL, apiKey: API_KEY }));
      if (replayResult.message) data._queue_replay = replayResult.message;

      // Eagerly load verification engine
      getEvaluateConditions().catch(() => {});

      logEvent('init', { status: 'ok', details: { rules: data.iron_rules?.length || 0, profile: !!data.profile, handoff: !!data.active_handoff, version: data.server_version } });
      sendMcpHeartbeat();
      if (data._onboarding?.is_new_user) {
        data._onboarding_instruction =
          `[OwnMind new-user onboarding] Detected a fresh account with no memories yet. ` +
          `Tool in use: ${data._onboarding.detected_tool} (auto-recorded). ` +
          `Immediately ask the user: "${data._onboarding.question}" ` +
          `Once they reply, call ownmind_save to create a type=profile memory whose content includes name, occupation, and tools used. ` +
          `Then confirm to the user that the memory has been created.`;
      }
      return data;
    }

    case "ownmind_get": {
      const tokenParam = currentSyncToken ? `?sync_token=${currentSyncToken}` : '';
      // v1.26.64 — the way back to a full memory. Search answers with 400-character
      // previews now, and without this there would be no way to read the one you wanted:
      // this tool took a type and never an id. Truncation without a fetch-one path trades
      // "too much" for "not enough".
      if (args.id !== undefined && args.id !== null && args.id !== '') {
        try {
          const row = await callApi("GET", `/api/memory/${encodeURIComponent(args.id)}`);
          logEvent('memory_get', { by_id: true });
          return { data: row ? [row] : [] };
        } catch (err) {
          // Every other branch in this tool degrades to the cache when the network is
          // gone; the first version of this one did not, and would have thrown instead.
          // Caught in review of this release. The cache holds whole memories, so offline
          // the follow-up to a truncated search result still works.
          if (isNetworkError(err)) {
            const idCache = readOwnMemoryCache();
            const cached = findCachedMemory(idCache, args.id);
            logEvent('memory_get', { by_id: true, offline: true });
            // v1.26.146: online, a team standard whose text lives in child fragments comes
            // back whole. The local cache holds seven memory types and standard_detail is not
            // one of them (shared/init-cache.js), so on this path the same read is the one
            // line of upload boilerplate that issue #89 is about — and the tool description
            // has just promised the caller a whole standard. Say which one this is, because
            // "short standard" and "standard read short" are indistinguishable otherwise.
            const partialStandard = cached && cached.type === 'team_standard';
            return {
              data: cached ? [cached] : [],
              _offline: true,
              _offline_notice: !cached
                ? faultPrefix(err) + `[OwnMind offline mode] Memory ${args.id} is not in the local cache (${formatCacheAge(idCache?.saved_at)}), which is not evidence that it does not exist on the server`
                : partialStandard
                  ? faultPrefix(err) + `[OwnMind offline mode] Served from the local cache (${formatCacheAge(idCache?.saved_at)}); it may be behind the server. `
                    + 'This is a team standard, and if its text was uploaded as sections they are not '
                    + 'in the local cache — what you are reading may be a summary line rather than the '
                    + 'whole standard. Do not act on it as if it were complete.'
                  : faultPrefix(err) + `[OwnMind offline mode] Served from the local cache (${formatCacheAge(idCache?.saved_at)}); it may be behind the server`,
            };
          }
          throw err;
        }
      }
      if (!args.type) {
        return { error: 'Provide either id (one memory in full) or type (all memories of that type).' };
      }
      // v1.17.13 Dana case: session_log lives in its own session_logs table rather than memories,
      // so we proxy to /api/session/recent — keeping write (ownmind_log_session) and read (ownmind_get) consistent.
      if (args.type === 'session_log') {
        try {
          // v1.26.64: an explicit limit. This is a listing, not a search, so the search
          // default of 20 would hide most of a month; 50 is the server's ceiling.
          const rows = await callApi("GET", `/api/session/recent?days=30&include_compressed=true&limit=50`);
          logEvent('memory_get', { type: args.type, from_session_logs: true });
          return { data: Array.isArray(rows) ? rows : [] };
        } catch (err) {
          if (isNetworkError(err)) {
            logEvent('memory_get', { type: args.type, offline: true });
            return {
              data: [],
              _offline: true,
              _offline_notice: faultPrefix(err) + '[OwnMind offline mode] session_log requires a live connection to query the session_logs table',
            };
          }
          throw err;
        }
      }
      try {
        // v1.26.38: parent_id narrows standard_detail to one team standard.
        const parentParam = args.parent_id
          ? `${tokenParam ? '&' : '?'}parent_id=${encodeURIComponent(args.parent_id)}`
          : '';
        const data = await callApi("GET", `/api/memory/type/${encodeURIComponent(args.type)}${tokenParam}${parentParam}`);
        if (data.new_token) currentSyncToken = data.new_token;
        logEvent('memory_get', { type: args.type });
        return data;
      } catch (err) {
        if (isNetworkError(err)) {
          const cache = readOwnMemoryCache();
          const items = cache?.data?.[args.type] || [];
          logEvent('memory_get', { type: args.type, offline: true });
          return {
            data: items,
            _offline: true,
            _offline_notice: faultPrefix(err) + `[OwnMind offline mode] Data served from local cache (${formatCacheAge(cache?.saved_at)}). `
              + 'Anything saved since that cache is missing from this list.',
          };
        }
        throw err;
      }
    }

    case "ownmind_search": {
      // #129: the flow lives in mcp/lib/memory-search.js so a test can cut the network and
      // read what the caller is told. Inline, the offline branch was unreachable from a test
      // and shipped a swallowed error for months.
      const result = await runMemorySearch(
        { callApi, isNetworkError, readMemoryCache: readOwnMemoryCache, localSearch, logEvent, formatCacheAge, apiUrl: API_URL, apiUrlConfigured: API_URL_CONFIGURED },
        { query: args.query, syncToken: currentSyncToken, includeArchived: args.include_archived === true },
      );
      if (result._new_token) {
        currentSyncToken = result._new_token;
        delete result._new_token;
      }
      return result;
    }

    case "ownmind_save": {
      const body = {
        type: args.type,
        title: args.title,
        content: args.content,
        sync_token: currentSyncToken,
      };
      if (args.code !== undefined) body.code = args.code;
      if (args.tags !== undefined) body.tags = args.tags;
      if (args.metadata !== undefined) body.metadata = args.metadata;
      // v1.19: iron rule tiering — the server validates that non-iron-rule entries cannot set a tier.
      if (args.tier !== undefined) body.tier = args.tier;
      // v1.33.0: only after the AI read the `similar` list a first call returned.
      if (args.force === true) body.force = true;

      // v1.18.2: iron_rule auto-capture + inject origin_context (situational context).
      // - Technical fields (cwd / git_branch / captured_at) are filled in by the client.
      // - Event description (event / user_quote / confidence) is supplied by the AI via args.origin_event etc.
      // - If absent → confidence='unknown'; written into metadata but not blocked.
      // - The body is auto-injected with a "## Origin" section so future AIs see the context.
      if (args.type === 'iron_rule') {
        const oc = captureClientOriginContext({
          confidence: args.origin_confidence || (args.origin_event ? 'high' : 'unknown'),
          event: args.origin_event,
          userQuote: args.user_quote,
          relatedRules: args.related_rules,
        });
        // git branch (best-effort; skip if git is not installed)
        try {
          const branch = execSync('git rev-parse --abbrev-ref HEAD', {
            encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'],
          }).trim();
          if (branch) oc.git_branch = branch;
        } catch { /* not a git repo */ }

        // Write into metadata.
        body.metadata = body.metadata || {};
        body.metadata.origin_context = oc;

        // Inject the "## Origin" body section (rendered from oc).
        body.content = injectOriginSection(body.content, oc);
      }

      try {
        const data = await callApi("POST", "/api/memory", body);
        if (data.sync_token) currentSyncToken = data.sync_token;
        // v1.33.0: the server declines an exact duplicate (duplicate_of) or holds back when
        // related memories exist (similar); nothing was written either way. The notice tells
        // the AI which, and what to do next — it is the AI that has the model to judge the
        // similar list, not the server.
        const notice = saveNotice(data);
        if (notice) {
          logEvent('memory_save', { type: args.type, title: args.title, saved: false, duplicate_of: data.duplicate_of?.id ?? null, similar: Array.isArray(data.similar) ? data.similar.length : 0 });
          return { ...data, notice };
        }
        logEvent('memory_save', { type: args.type, title: args.title });
        // Refresh cache if iron_rule was saved
        if (args.type === 'iron_rule') {
          refreshIronRulesCache().catch(() => {});
        }
        return data;
      } catch (err) {
        if (isNetworkError(err)) {
          const queueLen = readQueue().length;
          enqueueOperation({ method: 'POST', path: '/api/memory', body, account: accountFingerprint({ apiUrl: API_URL, apiKey: API_KEY }) });
          logEvent('memory_save', { type: args.type, title: args.title, queued: true });
          return { _queued: true, _queue_notice: queueNotice(err, queueLen + 1) };
        }
        throw err;
      }
    }

    case "ownmind_update": {
      const body = { update_reason: args.update_reason, sync_token: currentSyncToken };
      if (args.title !== undefined) body.title = args.title;
      if (args.content !== undefined) body.content = args.content;
      if (args.tags !== undefined) body.tags = args.tags;
      if (args.metadata !== undefined) body.metadata = args.metadata;
      // v1.19: iron rule tiering — the server validates that non-iron-rule entries cannot change tier.
      if (args.tier !== undefined) body.tier = args.tier;
      try {
        const data = await callApi("PUT", `/api/memory/${encodeURIComponent(String(args.id))}`, body);
        if (data.sync_token) currentSyncToken = data.sync_token;
        logEvent('memory_update', { id: args.id, reason: args.update_reason });
        // Refresh cache if iron_rule was updated
        if (data.type === 'iron_rule' || data.memory?.type === 'iron_rule') {
          refreshIronRulesCache().catch(() => {});
        }
        return data;
      } catch (err) {
        if (isNetworkError(err)) {
          const queueLen = readQueue().length;
          enqueueOperation({ method: 'PUT', path: `/api/memory/${encodeURIComponent(String(args.id))}`, body, account: accountFingerprint({ apiUrl: API_URL, apiKey: API_KEY }) });
          logEvent('memory_update', { id: args.id, queued: true });
          return { _queued: true, _queue_notice: queueNotice(err, queueLen + 1) };
        }
        throw err;
      }
    }

    case "ownmind_disable": {
      const disableBody = { reason: args.reason, sync_token: currentSyncToken };
      try {
        const data = await callApi("PUT", `/api/memory/${encodeURIComponent(String(args.id))}/disable`, disableBody);
        if (data.sync_token) currentSyncToken = data.sync_token;
        logEvent('memory_disable', { id: args.id, reason: args.reason });
        // Refresh cache if iron_rule was disabled
        if (data.type === 'iron_rule' || data.memory?.type === 'iron_rule') {
          refreshIronRulesCache().catch(() => {});
        }
        return data;
      } catch (err) {
        if (isNetworkError(err)) {
          const queueLen = readQueue().length;
          enqueueOperation({ method: 'PUT', path: `/api/memory/${encodeURIComponent(String(args.id))}/disable`, body: disableBody, account: accountFingerprint({ apiUrl: API_URL, apiKey: API_KEY }) });
          logEvent('memory_disable', { id: args.id, queued: true });
          return { _queued: true, _queue_notice: queueNotice(err, queueLen + 1) };
        }
        throw err;
      }
    }

    case "ownmind_handoff_create": {
      // v1.30.4: the body is built by mcp/lib/handoff-body.js, which fills from_tool from
      // CLIENT_TOOL and never invents from_model. Assembled inline, this sent exactly the
      // fields the caller passed — so a call made the way the schema describes it arrived
      // without two fields the endpoint then demanded. Same shape as bug #9, one table over.
      const body = {
        ...buildHandoffBody(args, { clientTool: CLIENT_TOOL }),
        sync_token: currentSyncToken,
      };
      const data = await callApi("POST", "/api/handoff", body);
      if (data.sync_token) currentSyncToken = data.sync_token;
      logEvent('handoff_create', { project: args.project });
      return data;
    }

    case "ownmind_handoff_accept": {
      const data = await callApi("PUT", `/api/handoff/${encodeURIComponent(String(args.id))}/accept`, {
        accepted_by: args.accepted_by,
        sync_token: currentSyncToken,
      });
      if (data.sync_token) currentSyncToken = data.sync_token;
      logEvent('handoff_accept', { id: args.id, accepted_by: args.accepted_by });
      return data;
    }

    // v1.33.0 — the AI keeps the memory. One case per tool so the source-level tests can find
    // each handler; the method, path, body and notice live in mcp/lib/memory-keeping.js. None
    // of these queue offline: each updates a row by id against the state the server holds now.
    case "ownmind_consolidation_candidates":
    case "ownmind_merge":
    case "ownmind_archive":
    case "ownmind_decide":
    case "ownmind_restore":
    case "ownmind_ask_later":
    case "ownmind_question_asked":
    case "ownmind_lesson_set":
    case "ownmind_task_reopen":
    case "ownmind_handoff_reopen": {
      const data = await runKeepingAction({ callApi, syncToken: currentSyncToken }, name, args);
      if (data.sync_token) currentSyncToken = data.sync_token;
      logEvent(name.replace(/^ownmind_/, ''), { id: args.id ?? args.keep ?? args.memory_id ?? args.question_id ?? null });
      return data;
    }

    case "ownmind_dismiss_notice": {
      // ALL_TOOLS ('*' in src/lib/broadcast-filter.js): turned off once, it stays off in
      // every tool. The per-tool form is what the upgrade script's own snooze still uses.
      const body = { broadcast_id: args.broadcast_id, tool: '*' };
      if (args.snooze_hours !== undefined && args.snooze_hours !== null) body.snooze_hours = args.snooze_hours;
      const data = await callApi("POST", "/api/broadcast/dismiss", body);
      logEvent('notice_dismiss', { id: args.broadcast_id, snooze: body.snooze_hours ?? null });
      return data;
    }

    case "ownmind_log_session": {
      // v1.26.61: `tool` defaults to this client and `model` may be absent, so a call
      // that arrives carrying only `summary` still records the session. See
      // mcp/lib/session-log-body.js and member-6's bug #9.
      const body = {
        ...buildSessionLogBody(args, { clientTool: CLIENT_TOOL }),
        sync_token: currentSyncToken,
      };

      // E5: Session audit (L6) — check commits against compliance events
      try {
        const auditResult = await auditSession();
        if (auditResult.violations_found > 0 || auditResult.commits_checked > 0) {
          if (!body.details) body.details = {};
          body.details.session_audit = auditResult;
        }
      } catch { /* audit failure should not block session log */ }

      const data = await callApi("POST", "/api/session", body);
      if (data.sync_token) currentSyncToken = data.sync_token;
      sessionLogged = true;
      logEvent('session_log', { summary: args.summary, lessons: body.lessons ? body.lessons.length : 0 });
      // v1.31.0: a reminder, declared as one. It raises the odds the next close carries
      // lessons; it does not make it. Refusing the close instead would discard the whole
      // session record to protect a list the AI may honestly have nothing to put in.
      if (body.lessons && data && data.lessons_saved === undefined) {
        // The server answered without the field only a v1.31.0+ server sets: it is older,
        // ignored `lessons`, and logged the session without them. Say so rather than let
        // the AI report lessons as kept.
        return {
          ...data,
          lessons_notice: 'This OwnMind server is older than v1.31.0 and does not keep lessons; the session was logged without them.',
        };
      }
      if (!body.lessons) {
        return {
          ...data,
          lessons_notice: 'No lessons were recorded for this session. If the work got stuck anywhere, call ownmind_log_session again with `lessons`: a repeat is promoted into memory at once, the rest are kept or dismissed at the monthly consolidation pass.',
        };
      }
      return data;
    }

    case "ownmind_task_create": {
      const data = await callApi("POST", "/api/tasks", { ...args, sync_token: currentSyncToken });
      logEvent('task_create', { project: args.project, id: data?.id });
      return data;
    }

    case "ownmind_task_list": {
      const project = args.project || AUTO_PROJECT || '';
      if (args.mine !== true && !project) {
        throw new Error('ownmind_task_list: pass project (or mine=true); this session has no project directory to infer it from.');
      }
      // With mine, only a project the caller named: the one this session is in was not asked for.
      const listed = args.mine === true ? (args.project || null) : project;
      const qs = [args.mine === true && 'mine=true', listed && `project=${encodeURIComponent(listed)}`].filter(Boolean).join('&');
      const data = await callApi("GET", `/api/tasks?${qs}`);
      logEvent('task_list', { project: listed, mine: args.mine === true, count: Array.isArray(data) ? data.length : 0 });
      return data;
    }

    case "ownmind_task_claim": {
      const scheduledRun = args.scheduled_run === true || args.scheduled_run === 'true';
      const data = await callApi("PUT", `/api/tasks/${encodeURIComponent(String(args.id))}/claim`, {
        tool: CLIENT_TOOL,
        session_id: sessionStartTime ? String(sessionStartTime) : '',
        // PR #243 review: two runs under one account must not both take a card. "true" as text
        // counts too: read as false, a run would fall back to a conversation's claim.
        scheduled_run: scheduledRun,
        sync_token: currentSyncToken,
      });
      logEvent('task_claim', { id: args.id, scheduled_run: scheduledRun });
      return data;
    }

    case "ownmind_task_done": {
      // v1.33.0: done closes the card, so the evidence has to be real before it goes. Same
      // sentence as the server's 400, checked here to save the round-trip.
      assertEvidence(args.evidence);
      const data = await callApi("PUT", `/api/tasks/${encodeURIComponent(String(args.id))}/done`, {
        result: args.result, evidence: args.evidence, links: args.links, sync_token: currentSyncToken,
      });
      if (data?.sync_token) currentSyncToken = data.sync_token;
      logEvent('task_done', { id: args.id });
      return { ...data, notice: taskDoneNotice(args.id) };
    }

    case "ownmind_task_drop": {
      const data = await callApi("PUT", `/api/tasks/${encodeURIComponent(String(args.id))}/drop`, {
        reason: args.reason, retry_at: args.retry_at, sync_token: currentSyncToken,
      });
      logEvent('task_drop', { id: args.id, deferred: Boolean(args.retry_at) });
      // Issue #242: a deferral says until when, or that the card now waits for its owner.
      const notice = taskDeferNotice(data);
      return notice ? { ...data, notice } : data;
    }

    case "ownmind_task_reschedule": {
      // An empty string clears the time; the server reads it as null.
      const data = await callApi("PUT", `/api/tasks/${encodeURIComponent(String(args.id))}/reschedule`, {
        not_before: args.not_before === '' ? null : args.not_before, sync_token: currentSyncToken,
      });
      logEvent('task_reschedule', { id: args.id, cleared: !args.not_before });
      const notice = taskRescheduleNotice(data);
      return notice ? { ...data, notice } : data;
    }

    case "ownmind_task_result_seen": {
      const data = await callApi("PUT", `/api/tasks/${encodeURIComponent(String(args.id))}/result-seen`, {
        sync_token: currentSyncToken,
      });
      logEvent('task_result_seen', { id: args.id });
      return data;
    }

    case "ownmind_bug_report_status": {
      const data = await callApi("PATCH", `/api/bug-reports/${encodeURIComponent(String(args.id))}/status`, {
        status: args.status, status_reason: args.status_reason, status_reason_note: args.status_reason_note,
      });
      logEvent('bug_report_status', { id: args.id, status: args.status });
      return data;
    }

    case "ownmind_get_secret": {
      // Accept `name` as a fallback alias — AIs frequently confuse this with
      // the memory tools (ownmind_get / ownmind_update) which key off `name`.
      // Without this, a `name=...` call would silently send /api/secret/undefined
      // and return a misleading 404.
      const key = args.key || args.name;
      if (!key) {
        throw new Error("ownmind_get_secret: missing required argument `key` (string). The parameter is `key`, not `name` — `name` is used by the memory tools.");
      }
      return await callApi("GET", `/api/secret/${encodeURIComponent(key)}`);
    }

    case "ownmind_list_secrets":
      return await callApi("GET", "/api/secret");

    case "ownmind_set_secret": {
      const key = args.key || args.name;
      if (!key) {
        throw new Error("ownmind_set_secret: missing required argument `key` (string).");
      }
      if (args.value === undefined || args.value === null) {
        throw new Error("ownmind_set_secret: missing required argument `value` (string).");
      }
      const body = { key, value: args.value };
      if (args.description !== undefined) body.description = args.description;
      return await callApi("POST", "/api/secret", body);
    }

    case "ownmind_delete_secret": {
      // v1.17.91: permanently delete a single secret. The server writes an activity_log audit
      // entry (secret hygiene — do not leak the value; only record the key and the action).
      const key = args.key || args.name;
      if (!key) {
        throw new Error("ownmind_delete_secret: missing required argument `key` (string).");
      }
      return await callApi("DELETE", `/api/secret/${encodeURIComponent(key)}`);
    }

    case "ownmind_report_bug": {
      // Two-stage confirmation flow: show the preview, then pass back what the user typed.
      //
      // v1.26.97: the server checks the VALUE of confirm_string, not who produced it, and
      // it cannot — the AI authenticates with the same API key as the person, so nothing
      // server-side can separate them. What is recorded instead is the client's own
      // statement, in confirmation_declared.
      // device_fingerprint is computed locally on demand (a hash of OS-provided machine identifiers).
      let deviceFingerprint = 'unknown';
      let fingerprintSource = 'unavailable';
      try {
        const { generateDeviceFingerprint } = await import('../shared/device-fingerprint.js');
        const fp = await generateDeviceFingerprint();
        deviceFingerprint = fp.device_fingerprint;
        fingerprintSource = fp.fingerprint_source;
      } catch (err) {
        logEvent('device_fingerprint_failed', { error: err.message });
      }

      const body = {
        title: args.title,
        description: args.description,
        severity: args.severity || 'medium',
        component: args.component || null,
        reproduce_input: args.reproduce_input || null,
        context_blob: {
          // Text spread into an object comes out one character per key, which nobody can read and
          // the server's masking cannot either.
          ...(typeof args.context_summary === 'string' ? { summary: args.context_summary } : args.context_summary),
          env: {
            os: process.platform,
            node: process.version,
            client_version: CLIENT_VERSION,
            fingerprint_source: fingerprintSource,
          },
        },
        bug_fingerprint: args.bug_fingerprint,
        related_lint_event_ids: Array.isArray(args.related_lint_event_ids)
          ? args.related_lint_event_ids
          : null,
        confirm_string: args.confirm_string,
        confirmation_declared: args.confirmation_declared,
        device_fingerprint: deviceFingerprint,
        client_tool: CLIENT_TOOL,
      };

      return await callApi('POST', '/api/bug-reports', body);
    }

    case "ownmind_report_compliance": {
      pushBounded(complianceEvents, { rule_title: args.rule_title, action: args.action, rule_code: args.rule_code || '', ts: new Date().toISOString() }, COMPLIANCE_EVENTS_MAX);
      logEvent('iron_rule_compliance', {
        rule_title: args.rule_title,
        rule_code: args.rule_code || null,
        action: args.action,
        context: args.context || null,
      });

      // E1: Write to compliance JSONL using shared module
      appendCompliance({
        event: args.rule_code || args.rule_title,
        action: args.action,
        rule_code: args.rule_code || '',
        rule_title: args.rule_title,
        source: 'mcp',
        session_id: sessionStartTime ? String(sessionStartTime) : '',
      });

      // E3: Auto-verify on trigger detection
      const trigger = detectTriggerFromContext(args.context);
      if (trigger) {
        try {
          const evalFn = await getEvaluateConditions();
          if (evalFn) {
            const rules = getCachedVerifiableRules().filter(r =>
              r.metadata?.verification?.trigger?.includes(trigger)
            );
            // v1.20.2 follow-up: read from the file rather than only the in-memory variable.
            // Background: ownmind_init resets the complianceEvents variable in the MCP process,
            // so anything in memory is wiped whenever the MCP process restarts. The pre-commit
            // hook reads the jsonl file and is unaffected by restarts. Using two different
            // sources leads to inconsistent behavior — the hook lets things through while
            // ownmind_report_compliance reports status: blocked.
            // Fix: merge the in-memory variable with the file; the file is the source of truth,
            // memory is just a session-scoped cache.
            const fileEvents = readComplianceEvents();
            const mergedEvents = [...complianceEvents, ...fileEvents];

            const failures = [];
            for (const rule of rules) {
              const conditions = rule.metadata?.verification?.conditions;
              if (!conditions) continue;
              const sessionChecks = extractSessionChecks(conditions);
              if (sessionChecks.length === 0) continue;
              const ctx = { complianceEvents: mergedEvents };
              const result = evalFn({ operator: 'AND', checks: sessionChecks }, ctx);
              if (!result.pass) {
                const shouldBlock = rule.metadata?.verification?.block_on_fail;
                failures.push({
                  rule_code: rule.code,
                  rule_title: rule.title,
                  block: !!shouldBlock,
                  failures: result.failures
                });
              }
            }
            const blockingFailures = failures.filter(f => f.block);
            if (blockingFailures.length > 0) {
              return {
                status: 'blocked',
                action: args.action,
                rule: args.rule_title,
                verification_failures: blockingFailures,
                message: `Blocked by verification: ${blockingFailures.map(f => f.rule_code || f.rule_title).join(', ')}`
              };
            }
          }
        } catch { /* verification engine not available, skip */ }
      }

      return { status: 'ok', action: args.action, rule: args.rule_title };
    }

    case "ownmind_upload_standard": {
      const { file_path, title } = args;
      // Security review 2026-10-03 item 10: this used to read any path it was handed and
      // publish it to the whole team. Markdown only, no credential folders, and a secret scan
      // before anything is staged — the server runs the same scan again.
      const fileCheck = checkStandardFile(file_path);
      if (!fileCheck.ok) throw new Error(fileCheck.error);
      const rawContent = fileCheck.content;
      const standardTitle = title || path.basename(file_path).replace(/\.(md|markdown)$/i, '');
      const chunks = parseStandardMarkdown(rawContent, 3);
      const secretCheck = checkStandardUpload({ parent_title: standardTitle, chunks });
      if (!secretCheck.ok) {
        // The matched fragment stays out of this message, and so does the section's title: a
        // key pasted as a heading makes the title the secret itself, and this message goes
        // into the conversation the upload was meant to keep it out of.
        const where = secretCheck.body.section ? `section ${secretCheck.body.section} of ${chunks.length}` : 'the title';
        throw new Error(`Not uploaded: ${where} contains something that looks like a key or password (${secretCheck.body.detected_by || 'secret scan'}). Team standards are visible to the whole team; remove it and try again.`);
      }

      const sessionId = randomUUID();
      pendingUploads.set(sessionId, {
        parent_title: standardTitle,
        chunks,
        created_at: Date.now()
      });

      return {
        session_id: sessionId,
        parent_title: standardTitle,
        file: fileCheck.realPath,
        bytes: fileCheck.size,
        chunk_count: chunks.length,
        preview: chunks.map(c => ({ title: c.title, level: c.level, starts_with: String(c.content || '').replace(/\s+/g, ' ').trim().slice(0, 80) })),
        notice: "[OwnMind] Preview generated. This will be published to EVERY member of the team. Show the user the file path and the section list, and call ownmind_confirm_upload only after they say yes. Review each chunk and decide whether any should be saved as an iron_rule."
      };
    }

    case "ownmind_confirm_upload": {
      const pending = pendingUploads.get(args.session_id);
      if (!pending) {
        throw new Error(`No pending upload found (Session ID: ${args.session_id})`);
      }
      
      // TTL check (10 minutes).
      if (Date.now() - pending.created_at > 10 * 60 * 1000) {
        pendingUploads.delete(args.session_id);
        throw new Error(`Upload session expired (Session ID: ${args.session_id}). Please call ownmind_upload_standard again.`);
      }
      
      const body = {
        parent_title: pending.parent_title,
        chunks: pending.chunks,
        sync_token: currentSyncToken,
      };
      
      const data = await callApi("POST", "/api/memory/batch-sync-standard", body);
      if (data.sync_token) currentSyncToken = data.sync_token;
      
      pendingUploads.delete(args.session_id);
      logEvent('memory_sync_standard', { title: pending.parent_title, stats: data.stats });

      return data;
    }

    case "ownmind_report_check_feedback": {
      // v1.30.1. POST /api/compliance/feedback has existed since the enforcement work landed
      // and had no caller but its own test: the block notice told the user to reply "誤判 770",
      // and their reply reached nobody. This is the missing half.
      const checkId = Number(args.check_id);
      const verdict = args.verdict;
      if (!Number.isInteger(checkId) || checkId <= 0) {
        return { status: 'error', message: 'check_id must be the positive integer shown in the block notice' };
      }
      if (verdict !== 'false_positive' && verdict !== 'correct') {
        return { status: 'error', message: "verdict must be 'false_positive' or 'correct'" };
      }
      try {
        await callApi('POST', '/api/compliance/feedback', { check_id: checkId, verdict });
        logEvent('compliance_check_feedback', { check_id: checkId, verdict });
        return {
          status: 'ok',
          check_id: checkId,
          verdict,
          message: verdict === 'false_positive'
            ? `Recorded: check ${checkId} was a false alarm. It now counts against the false-positive rate.`
            : `Recorded: check ${checkId} was a good catch.`,
        };
      } catch (err) {
        // Never queued for later: the endpoint updates one row by id, and a verdict that
        // arrives silently minutes later is indistinguishable from one that was never sent.
        // Say it did not land, so the user can say it again.
        logEvent('compliance_check_feedback_failed', { check_id: checkId, verdict, error: err.message });
        return {
          status: 'error',
          message: `Could not record the verdict for check ${checkId} (${err.message}). Nothing was saved — tell the user it did not go through.`,
        };
      }
    }

    case "ownmind_session_off": {
      // v1.20.3: temporarily disable this session's OwnMind hooks (lint + pre-commit).
      const sessionId = sessionStartTime ? String(sessionStartTime) : `noinit_${Date.now()}`;
      const existing = readSessionOffState();
      const alreadyOff = existing && existing.session_id === sessionId;

      const ok = writeSessionOffState(sessionId);
      if (!ok) {
        return {
          status: 'error',
          message: 'Failed to write state file — OwnMind remains in its current state (in other words: the disable did not take effect, the hooks will still run).',
        };
      }

      logEvent('session_off', { session_id: sessionId, reason: args.reason || null });

      return {
        status: 'ok',
        already_off: !!alreadyOff,
        message: alreadyOff
          ? 'OwnMind is already disabled. A new session will auto-restore, or call ownmind_session_on to re-enable immediately.'
          : 'OwnMind is now temporarily disabled (lint + pre-commit check skipped). A new session will auto-restore, or call ownmind_session_on to re-enable immediately. While disabled, every 10 AI responses you will see a terminal reminder.',
        session_id: sessionId,
      };
    }

    case "ownmind_session_on": {
      // v1.20.3: re-enable this session's OwnMind hooks.
      const existing = readSessionOffState();
      const wasOff = !!existing;
      clearSessionOffState();

      logEvent('session_on', { was_off: wasOff });

      return {
        status: 'ok',
        was_off: wasOff,
        message: wasOff
          ? 'OwnMind is re-enabled. The next AI response / git commit will run the hooks normally.'
          : 'OwnMind was already enabled; no action taken.',
      };
    }

    case "ownmind_set_locale": {
      // Task 5 (gate-message-i18n): a small authenticated write, same shape as
      // ownmind_delete_secret — one server round trip. 'auto' is forwarded as-is; the server
      // is what decides it means "delete the key" (src/routes/memory.js PUT /locale).
      const data = await callApi("PUT", "/api/memory/locale", { locale: args.locale });
      // Fix round 2: this write DOES move the cache-freshness token — the account's locale is
      // one of its hash inputs (src/utils/syncToken.js) — so adopt the fresh one the route
      // returns, exactly like every sibling write here. Without it the next memory write in
      // this session presents the pre-write token and pays a 409 plus an auto-retry round
      // trip, for a change this session made itself.
      if (data.sync_token) currentSyncToken = data.sync_token;
      logEvent('set_locale', { locale: args.locale });

      // Fix round 1: the server write already changed this account's sync_token (locale is
      // now a hash input — src/utils/syncToken.js), so every machine's normal
      // conditional-sync re-inits on its own at its *next* session start. This machine does
      // not have to wait for that: refresh its own cache/memories.json right now, reusing
      // the exact function hooks/lib/conditional-sync.js already owns, so the very next hook
      // invocation here already resolves the new language.
      const refresh = await refreshLocalCacheForLocale({ apiUrl: API_URL, apiKey: API_KEY });

      // Fix round 2: `account_mismatch` needs its own sentence. This MCP resolves its
      // credentials from process.env alone, while the hooks resolve theirs files-first
      // (scripts/install-helpers/resolve-credentials.cjs), so on a multi-account machine the
      // hook cache can belong to somebody else — in which case it is deliberately left
      // untouched. The generic degraded message would promise "it will apply here at the next
      // session start too", which for this outcome can never come true: the hooks on this
      // machine are a different account and will keep resolving that account's language.
      let message;
      if (refresh.ok) {
        message = "Applied immediately on this machine. On the user's other machines it applies at each one's next session start.";
      } else if (refresh.source === 'account_mismatch') {
        message = "Saved on the server for this account. This machine's OwnMind hooks are configured with a different account, so their local cache was left untouched — hook messages here keep following that other account's language. This account's own machines pick the change up at each one's next session start.";
      } else {
        message = "Saved on the server, but this machine's local cache could not be refreshed immediately — it will apply here at the next session start too, same as the user's other machines.";
      }

      return { ...data, message };
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

// --- Server setup ---
const server = new Server(
  { name: "ownmind-mcp", version: CLIENT_VERSION },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS,
}));

// v1.17.41 — Codex round 4 review fix:
// In v1.17.40 we wrote system observations as action='comply', which is self-deceptive — an
// integrity issue. Changed to action='observed_trigger': honestly says "the system observed
// a tool being called", instead of pretending "iron rule compliance has been verified".
// Also removed the handoff_create → commit-rule overreach (commit rules should be enforced
// by the git hook).
//
// Three-layer semantics:
//   - observed_trigger (system-automatic) = the system saw a trigger point; it does NOT prove compliance.
//   - comply (AI-initiated ownmind_report_compliance) = the AI claims compliance.
//   - verified_comply (reserved for future) = independently verified by a git hook or similar.
//
// In-memory dedup: sliding time window (same rule + tool within 60s counts once).
// v1.17.59 change: the original used a "minute bucket" as the key; :59 → :00 boundary hits
// would land in different buckets and both pass. Switched to Map<key, first_seen_ts> +
// sliding window to avoid the boundary bug.
const _autoComplyDedup = new Map();
function _dedupKey(name, ruleCode) {
  return `${ruleCode}|${name}`;
}

async function autoComplyForToolCall(name, args, result) {
  const triggers = [];
  // v1.26.32: de-identified. Keys on the neutral event RULE_FULL_LAYER_SYNC
  // instead of one user's personal rule code (the "anything learned must be
  // synced across all layers" discipline). rule_code is left empty;
  // cache-holding callers resolve the user's own code.
  const ruleTitle = getEventDisplayName(RULE_FULL_LAYER_SYNC);
  // ownmind_disable rule → full-layer-sync trigger.
  // We observe the "iron rule memory was disabled" trigger, but cannot prove that other
  // layers (OpenSpec, skills, etc.) were synced as well.
  if (name === 'ownmind_disable' &&
      (result?.type === 'iron_rule' || result?.memory?.type === 'iron_rule')) {
    triggers.push({
      triggered_by_event: RULE_FULL_LAYER_SYNC,
      rule_code: '',
      rule_title: ruleTitle,
      action: 'observed_trigger',
      context: `Iron rule disabled (id=${args.id}) — system observed the trigger; cross-layer sync not verified.`,
    });
  }
  // ownmind_save / ownmind_update with type=iron_rule
  if ((name === 'ownmind_save' && args.type === 'iron_rule') ||
      (name === 'ownmind_update' &&
       (result?.type === 'iron_rule' || result?.memory?.type === 'iron_rule'))) {
    triggers.push({
      triggered_by_event: RULE_FULL_LAYER_SYNC,
      rule_code: '',
      rule_title: ruleTitle,
      action: 'observed_trigger',
      context: `Iron rule ${name === 'ownmind_save' ? 'added' : 'updated'} (id=${args.id || result?.id || '?'}) — system observed; not verified.`,
    });
  }
  // Removed the handoff_create → commit-rule overreach.
  // Codex review: creating a handoff does NOT prove the commit followed those iron rules.
  // Those belong to the git hook, not to the MCP handoff handler self-claiming compliance.

  for (const trig of triggers) {
    // Dedup: same trigger event + same tool within 60s counts once (sliding window).
    const key = _dedupKey(name, trig.triggered_by_event);
    if (shouldSkipDuplicate(_autoComplyDedup, key, AUTO_COMPLY_DEDUP_TTL_MS)) continue;

    // logEvent writes to stderr on its own failure; the extra try/catch here MUST NOT swallow the message.
    try {
      logEvent('iron_rule_compliance', {
        rule_code: trig.rule_code,
        rule_title: trig.rule_title,
        triggered_by_event: trig.triggered_by_event,
        action: trig.action,
        context: trig.context,
        source: 'system_auto',
        tool_call: name,
      });
    } catch (e) {
      console.error('[autoComply] logEvent failed:', sanitizeErrorMessage(e?.message));
    }
    try {
      // Aligned with the manual ownmind_report_compliance path (mcp/index.js:907).
      appendCompliance({
        event: trig.triggered_by_event,
        action: trig.action,
        rule_code: trig.rule_code,
        rule_title: trig.rule_title,
        triggered_by_event: trig.triggered_by_event,
        source: 'system_auto',
        tool_call: name,
        context: trig.context,
      });
    } catch (e) {
      console.error('[autoComply] appendCompliance failed:', sanitizeErrorMessage(e?.message));
    }
    pushBounded(complianceEvents, {
      ...trig,
      source: 'system_auto',
      ts: new Date().toISOString(),
    }, COMPLIANCE_EVENTS_MAX);
  }
}

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  // v1.18.9: measure "the latency the user actually feels before seeing the result",
  // including broadcast / autoComply / compose.
  const startedAt = Date.now();

  try {
    const result = await handleTool(name, args || {});
    // v1.17.40: auto-invoke iron_rule_compliance on the side (never blocks the main flow).
    // v1.17.41: no longer silent — errors go to stderr so at least debugging is possible.
    autoComplyForToolCall(name, args || {}, result).catch((e) => {
      console.error('[autoComply] failed:', sanitizeErrorMessage(e?.message));
    });
    const typeName = resolveType(name, args);
    const tag = formatTag(typeName);
    const body = typeof result === "string" ? result : JSON.stringify(result, null, 2);

    // v1.17.0 P4: after every ownmind_* tool call, ping the server to request broadcast injection.
    // Never block the main flow: fetch failure → silent skip (a broadcast must not break the tool).
    const broadcastText = await fetchBroadcastsSafely();

    // v1.18.9: success path writes an mcp_call event including latency_ms.
    logMcpCallSafe({ logEvent, tool: name, latencyMs: Date.now() - startedAt, status: 'ok' });

    // v1.17.69: combine into a single text part. v1.17.0–v1.17.68 used 4 separate parts
    // (broadcast / prefix line / body / tip); most clients render them in order so the user
    // sees everything, but Claude Code's UI folds the card and visually swallows the gap
    // between parts — the final tip is completely hidden. Combining into one part is
    // consistent across all clients. Semantics: since v1.17.7 the tip is attached every time
    // (not once every 10 calls).
    return composeToolResponse({
      broadcastText,
      tag,
      body,
      tip: getRandomTip({ invocableHints: tipInvocableHints() }),
      tipTag: formatTag('Tip'),
    });
  } catch (error) {
    // v1.18.9: error path also carries latency_ms (spread alongside the existing enrichErrorDetails result).
    const latencyMs = Date.now() - startedAt;
    logEvent('error', { ...enrichErrorDetails(error, name, args), latency_ms: latencyMs });
    logMcpCallSafe({ logEvent, tool: name, latencyMs, status: 'error' });
    const tag = formatTag('Error report');
    return {
      content: [
        {
          type: "text",
          text: `${tag}：${error.message}`,
        },
      ],
      isError: true,
    };
  }
});

// --- Auto-update check (background, non-blocking) ---
// v1.17.22 fix: root cause of Alice (Windows) / Bob being stuck on old versions:
//   1. process.env.HOME is undefined on Windows; OWNMIND_DIR became a relative path, so the
//      whole block silently skipped. → switched to os.homedir() (cross-platform — reads
//      USERPROFILE on Windows automatically).
//   2. exec(bashScript) — the bash syntax can't be interpreted by Windows cmd, so even
//      when the path resolved correctly, no upgrade happened. → switched to execFile on
//      the git/npm binaries, cross-platform.
//   3. The branch where no condition holds originally did a silent return → added an
//      update_skipped event for observability.
const OWNMIND_DIR = path.join(os.homedir(), '.ownmind');
const MARKER_FILE = path.join(OWNMIND_DIR, '.last-mcp-update-check');
const LOCK_FILE = path.join(OWNMIND_DIR, '.update-lock');

import { execFile as _execFile } from 'child_process';
import { promisify } from 'util';
import { runAutoUpdate as sharedAutoUpdate } from '../shared/auto-update.js';
const execFile = promisify(_execFile);

async function runAutoUpdate() {
  // v1.26.142 — the body of this function moved to shared/auto-update.js so that something
  // other than an AI tool could run it. The scheduled usage scanner now calls the same
  // implementation, which is what finally reaches the machines whose editor does not speak
  // MCP to OwnMind: before this, those upgraded only when somebody happened to open a tool
  // that did, and one of them sat eight weeks on the version it was installed with.
  //
  // Everything specific to this process stays here: its logger, its banner queue, its
  // marker file, and the post-upgrade heartbeat below, which exists because an MCP process
  // outlives the upgrade and would otherwise report the version it started with for the
  // rest of the conversation.
  const result = await sharedAutoUpdate({
    ownmindDir: OWNMIND_DIR,
    markerFile: MARKER_FILE,
    lockFile: LOCK_FILE,
    source: 'mcp',
    execFile,
    logEvent: (event, details) => logEvent(event, details),
    queueBanner: (banner) => queueUpdateBanner(banner),
    onApplied: async (freshVersion) => {
      // CLIENT_VERSION is a constant cached at module load, and heartbeatSent fires once
      // per process, so a long-running MCP would otherwise report the old version forever
      // — the root cause of two members appearing stuck on old releases.
      if (!freshVersion || freshVersion === CLIENT_VERSION) return;
      reportedVersion = freshVersion;
      await Promise.race([
        callApi('POST', '/api/usage/events', {
          events: [],
          heartbeat: {
            tool: CLIENT_TOOL,
            scanner_version: freshVersion,
            machine: os.hostname(),
            os: os.platform(),
          },
        }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('heartbeat_timeout_5s')), 5000)),
      ]);
    },
  });
  return result;
}

// Fire-and-forget — must not block MCP startup.
// v1.17.23: the catch is no longer silent — any unexpected error writes update_failed step=outer.
// v1.26.142: the lock cleanup that used to live here is gone. It guarded against this
// function throwing while holding the lock, and the shared implementation now releases it
// in a `finally` on every path — including the one where it never acquired it. Keeping a
// second releaser here would mean two programs could each believe they were tidying up
// after themselves while one of them released the other's lock.
//
// v1.33.11 — a preflight start (OWNMIND_PREFLIGHT=1, see sendMcpHeartbeat) does not update.
// The self-check kills this process the moment it has counted the tools, and on an archive
// install that kill can land while the update holds `.update-lock` and waits for the server.
// The signal handlers below exit without running the update's `finally`, so the lock stayed
// on disk until it went stale ten minutes later, and every update in those ten minutes -
// including the upgrade a person runs right after installing - failed with `lock_held`.
// tests/mcp-preflight-skips-update.test.js holds both halves: a normal start still updates.
if (process.env.OWNMIND_PREFLIGHT === '1') {
  try { logEvent('update_skipped', { source: 'mcp', reason: 'preflight' }); } catch {}
} else {
  runAutoUpdate().catch((e) => {
    try {
      logEvent('update_failed', {
        source: 'mcp',
        step: 'outer',
        error: e?.code || e?.message || String(e).slice(0, 120),
      });
    } catch {}
  });
}

// --- Emergency shutdown: persist the session log ---
async function emergencySessionLog(reason = 'mcp_shutdown') {
  if (sessionLogged || !sessionStartTime) return;
  const totalCalls = Object.values(toolCallCounts).reduce((a, b) => a + b, 0);
  if (totalCalls <= 1) return; // only init was called — don't log
  sessionLogged = true; // prevent repeated triggers

  const summary = `[auto] ${AUTO_PROJECT ? AUTO_PROJECT + ' · ' : ''}${Object.entries(toolCallCounts).map(([k, v]) => `${k}:${v}`).join(', ')}`;
  // v1.17.37: auto-attach project + duration_turns so the report page can group by project.
  const turns = Math.max(1, Math.round(totalCalls / 2));  // estimate conversation turns (~2 tool calls per turn)
  const details = {
    _recovery: reason,
    project: AUTO_PROJECT || undefined,  // ⚠️ undefined gets stripped by sanitizeDetails
    duration_ms: Date.now() - sessionStartTime,
    duration_turns: turns,
    tool_calls: { ...toolCallCounts },
    compliance: [...complianceEvents],
  };

  // 1. Write to the local JSONL log (resilient to power loss / network outage).
  logEvent('session_log_emergency', { summary, ...details });

  // 2. best-effort POST to server, with timeout
  try {
    await Promise.race([
      callApi('POST', '/api/session', {
        summary,
        tool: CLIENT_TOOL,
        model: 'unknown',
        details,
        sync_token: currentSyncToken,
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 3000)),
    ]);
  } catch {
    // Silent fail — local JSONL is the safety net
  }
}

// v1.17.37: trigger on multiple exit signals — SIGTERM/SIGINT for graceful exit,
// SIGHUP for terminal close, process.on('exit') as the synchronous last-chance fallback.
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGQUIT']) {
  process.on(sig, async () => {
    await emergencySessionLog('signal_' + sig);
    process.exit(0);
  });
}
// 'exit' is a synchronous event — async writes can't complete; we can only fire-and-forget
// logEvent (which writes to the local JSONL).
process.on('exit', () => {
  if (!sessionLogged && sessionStartTime) {
    const totalCalls = Object.values(toolCallCounts).reduce((a, b) => a + b, 0);
    if (totalCalls > 1) {
      logEvent('session_log_emergency', {
        summary: `[exit_sync] ${AUTO_PROJECT ? AUTO_PROJECT + ' · ' : ''}${totalCalls} calls`,
        project: AUTO_PROJECT,
        _recovery: 'process_exit',
        tool_calls: { ...toolCallCounts },
      });
    }
  }
});

// Fire-and-forget heartbeat on every MCP startup so already-installed users
// appear as "installed" in Admin without manually running ownmind_init.
// UPSERT keyed by (user_id, tool, machine) — repeat calls just refresh last_reported_at.
sendMcpHeartbeat();
// #218: and again every 24 hours while this process stays up.
startDailyHeartbeat({ send: sendPeriodicHeartbeat });

const transport = new StdioServerTransport();
await server.connect(transport);
