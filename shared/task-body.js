/**
 * What a task card may contain, decided once for the MCP client and the server (v1.31.3).
 *
 * A card is a dispatch note for one AI session: a project, a title, a body short enough to
 * be done in one sitting, and a few links. The caps are the design, not a safety margin —
 * a queue of epics is a backlog, and a backlog is what nobody works.
 */

export const MAX_TITLE_LENGTH = 500;
export const MAX_BODY_LENGTH = 4000;
export const MAX_RESULT_LENGTH = 4000;
export const MAX_LINKS = 10;
export const MAX_LINK_LENGTH = 1000;

export const TASK_STATUSES = Object.freeze(['open', 'claimed', 'done', 'reviewed', 'dropped']);

/**
 * v1.33.0: a card is closed by `done` with evidence — the verification the AI actually ran
 * and what it printed. Fewer characters than this is a method without a result ("ran the
 * tests"), which is what the person used to have to check by hand.
 */
export const MIN_EVIDENCE_LENGTH = 20;
export const MAX_EVIDENCE_LENGTH = 4000;
export const EVIDENCE_REQUIRED_ERROR = 'evidence is required: the verification you ran and what it printed';

/** Hours a claim may sit without a `done` before the daily job hands the card back. */
export const CLAIM_TTL_HOURS = 24;

/**
 * Issue #242: an `auto` card may be deferred this many times ("still cannot be checked, try
 * again at retry_at"). The next deferral hands it to its owner instead: no `not_before`,
 * `auto` off, so no scheduled run takes it again. A card that is not `auto` has a person in
 * the loop and is not capped.
 */
export const MAX_DEFERS = 3;

/**
 * Issue #242: an `auto` card still open this many hours after its `not_before` is marked
 * `overdue`. The run meant for it did not finish it: refused, the machine was off, it handed the
 * card back, or no run was scheduled. OwnMind cannot tell which, so the mark gives no reason.
 * Two hours, the maintainer's choice: long enough for a run that fired late or ran long.
 */
export const OVERDUE_AFTER_HOURS = 2;

function text(v) {
  return typeof v === 'string' ? v.trim() : '';
}

// An ISO 8601 time that names its offset. Without one, `new Date()` and Postgres would read it
// in the server's zone — UTC in the container — eight hours off for a person in Taipei.
const TIME_WITH_OFFSET = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})$/i;

/**
 * A time given to a card (`not_before`, `retry_at`): nothing, or an instant with its offset.
 *
 * The written date and clock must exist as written. `Date.parse` rolls 02-30 into March and
 * 24:00 into the next day, so a typo would quietly become another date; and a year before 1970
 * is no time a card waits for (year 0 would reach Postgres, which refuses it with a 500).
 * Nor is one past 9999 in UTC: 9999-12-31T23:59:59-08:00 is year 10000 there, which
 * `toISOString` writes as +010000 and Postgres cannot read (PR #243 review: a 500).
 * @returns {{ ok: true, value: string|null } | { ok: false, error: string }}  value in ISO (UTC)
 */
export function parseTaskTime(v, field) {
  if (v === undefined || v === null || v === '') return { ok: true, value: null };
  const error = `${field} must be a time with its offset, e.g. 2026-12-18T11:00:00+08:00`;
  const m = typeof v === 'string' ? TIME_WITH_OFFSET.exec(v.trim()) : null;
  if (!m) return { ok: false, error };
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map((x) => Number(x ?? 0));
  const wall = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  const exists = y >= 1970 && wall.getUTCFullYear() === y && wall.getUTCMonth() === mo - 1
    && wall.getUTCDate() === d && wall.getUTCHours() === h && wall.getUTCMinutes() === mi && wall.getUTCSeconds() === s;
  const ms = Date.parse(v.trim());
  if (!exists || Number.isNaN(ms)) return { ok: false, error };
  const at = new Date(ms);
  if (at.getUTCFullYear() > 9999) {
    return { ok: false, error: `${field} is past the end of year 9999 in UTC, the latest time OwnMind accepts` };
  }
  return { ok: true, value: at.toISOString() };
}

/**
 * Links are a small map of name → URL-ish string. Keys are trimmed and lowercased so
 * `Issue` and `issue` are one link, values are kept as given but capped.
 */
export function normalizeLinks(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    const key = text(k).toLowerCase().slice(0, 64);
    const val = text(v).slice(0, MAX_LINK_LENGTH);
    if (!key || !val) continue;
    out[key] = val;
    if (Object.keys(out).length >= MAX_LINKS) break;
  }
  return out;
}

/**
 * @returns {{ ok: true, task: object } | { ok: false, error: string }}
 */
export function normalizeTaskCreate(args) {
  const a = (args && typeof args === 'object') ? args : {};
  const project = text(a.project);
  const title = text(a.title);
  const body = text(a.body);
  if (!project || project.length > 255) return { ok: false, error: 'project is required (at most 255 characters)' };
  if (!title) return { ok: false, error: 'title is required' };
  if (title.length > MAX_TITLE_LENGTH) return { ok: false, error: `title is longer than ${MAX_TITLE_LENGTH} characters` };
  if (body.length > MAX_BODY_LENGTH) {
    return { ok: false, error: `body is longer than ${MAX_BODY_LENGTH} characters; a card that needs more is more than one session's work — split it` };
  }
  const notBefore = parseTaskTime(a.not_before, 'not_before');
  if (!notBefore.ok) return { ok: false, error: notBefore.error };
  return {
    ok: true,
    task: {
      project,
      title,
      body,
      links: normalizeLinks(a.links),
      auto: a.auto === true,
      is_private: a.private === true || a.is_private === true,
      not_before: notBefore.value,
    },
  };
}

/**
 * Issue #242: a drop that carries `retry_at` defers the card to that time. No `retry_at` is a
 * plain drop (`retry_at: null`). A time not later than `now` would defer nothing.
 * @returns {{ ok: true, retry_at: string|null } | { ok: false, error: string }}
 */
export function normalizeTaskDefer(args, now = new Date()) {
  const a = (args && typeof args === 'object') ? args : {};
  const t = parseTaskTime(a.retry_at, 'retry_at');
  if (!t.ok) return { ok: false, error: t.error };
  if (t.value !== null && Date.parse(t.value) <= now.getTime()) return { ok: false, error: 'retry_at must be later than now' };
  return { ok: true, retry_at: t.value };
}

/**
 * PR #243 review: the new time its owner gives a card, or `null` (or an empty string) to clear
 * it. The key must be there: a call that forgot the argument must not free the card. A time not
 * later than `now` is refused like `retry_at`'s — clearing is how a card is freed now.
 * @returns {{ ok: true, not_before: string|null } | { ok: false, error: string }}
 */
export function normalizeTaskReschedule(args, now = new Date()) {
  const a = (args && typeof args === 'object') ? args : {};
  if (!Object.prototype.hasOwnProperty.call(a, 'not_before')) {
    return { ok: false, error: 'not_before is required: the new time with its offset, or null to clear it' };
  }
  const t = parseTaskTime(a.not_before, 'not_before');
  if (!t.ok) return { ok: false, error: t.error };
  if (t.value !== null && Date.parse(t.value) <= now.getTime()) {
    return { ok: false, error: 'not_before must be later than now; pass null to clear it' };
  }
  return { ok: true, not_before: t.value };
}

/**
 * @returns {{ ok: true, result: string, evidence: string, links: object } | { ok: false, error: string }}
 */
export function normalizeTaskDone(args) {
  const a = (args && typeof args === 'object') ? args : {};
  const result = text(a.result);
  if (!result) return { ok: false, error: 'result is required: say what was done and where to look' };
  if (result.length > MAX_RESULT_LENGTH) return { ok: false, error: `result is longer than ${MAX_RESULT_LENGTH} characters` };
  const evidence = text(a.evidence);
  if (evidence.length < MIN_EVIDENCE_LENGTH) return { ok: false, error: EVIDENCE_REQUIRED_ERROR };
  if (evidence.length > MAX_EVIDENCE_LENGTH) return { ok: false, error: `evidence is longer than ${MAX_EVIDENCE_LENGTH} characters` };
  return { ok: true, result, evidence, links: normalizeLinks(a.links) };
}

/** The note appended to a card's body when its owner or an admin sends it back to open. */
export function reopenNote({ name, note, at }) {
  const when = at instanceof Date ? at.toISOString() : String(at || '');
  const why = text(note);
  return `\n\n[reopened ${when} by ${name || 'the owner'}]${why ? ` ${why}` : ''}`;
}

/** The note appended when a session defers the card to `until` (issue #242). */
export function deferNote({ name, reason, at, until }) {
  const when = at instanceof Date ? at.toISOString() : String(at || '');
  return `\n\n[deferred ${when} by ${name || 'the holder'} until ${until}] ${text(reason) || 'no reason given'}`;
}

/** The note appended when the card's owner changes its time, or clears it (`until` null). */
export function rescheduleNote({ name, at, until }) {
  const when = at instanceof Date ? at.toISOString() : String(at || '');
  return `\n\n[time changed ${when} by ${name || 'the owner'}] `
    + (until ? `waits until ${until}` : 'no longer waits; anyone can take it now');
}

/** The note appended instead when an `auto` card has been deferred MAX_DEFERS times already. */
export function deferLimitNote({ name, reason, at }) {
  const when = at instanceof Date ? at.toISOString() : String(at || '');
  return `\n\n[deferred ${when} by ${name || 'the holder'}] ${text(reason) || 'no reason given'} — `
    + `deferred ${MAX_DEFERS} times already; no scheduled run takes it now, its owner decides what happens next.`;
}

/** The note appended to a card's body when a claim is dropped or expires. */
export function claimNote(kind, { name, reason, at }) {
  const when = at instanceof Date ? at.toISOString() : String(at || '');
  if (kind === 'expired') return `\n\n[claim expired ${when}] ${name || 'the holder'} did not finish within ${CLAIM_TTL_HOURS} hours; the card is open again.`;
  return `\n\n[dropped ${when} by ${name || 'the holder'}] ${text(reason) || 'no reason given'}`;
}

/**
 * Issue #242, part 2: where a card was written — the Claude Code conversation, its working
 * folder and the machine — recorded once by hooks/ownmind-task-origin.js right after the
 * create, and only within ORIGIN_WINDOW_MINUTES of it. Only the card's owner ever reads it back.
 */
export const ORIGIN_WINDOW_MINUTES = 10;
export const ORIGIN_LIMITS = Object.freeze({ session_id: 200, cwd: 1000, machine: 255 });

/**
 * @returns {{ ok: true, origin: { session_id: string, cwd: string, machine: string } } | { ok: false, error: string }}
 */
export function normalizeTaskOrigin(args) {
  const a = (args && typeof args === 'object' && !Array.isArray(args)) ? args : {};
  const origin = {};
  for (const [field, max] of Object.entries(ORIGIN_LIMITS)) {
    const v = text(a[field]);
    if (!v || v.length > max) return { ok: false, error: `${field} must be text of 1 to ${max} characters` };
    origin[field] = v;
  }
  return { ok: true, origin };
}

/** Results the owner has not been told, at most this many at the start of a conversation. */
export const MAX_UNSEEN_RESULTS = 3;
export const RESULT_PREVIEW_LENGTH = 300;

/**
 * A result cut to RESULT_PREVIEW_LENGTH characters (code points, so an emoji is never halved),
 * with `…` and `result_cut: true` when it was cut.
 */
export function previewResult(result) {
  const chars = Array.from(typeof result === 'string' ? result : '');
  if (chars.length <= RESULT_PREVIEW_LENGTH) return { result: chars.join(''), result_cut: false };
  return { result: `${chars.slice(0, RESULT_PREVIEW_LENGTH).join('')}…`, result_cut: true };
}
