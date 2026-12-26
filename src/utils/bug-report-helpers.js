/**
 * bug-report-helpers — pure-function helpers for the v1.19.14 bug-report tool
 *
 * Implements OpenSpec proposal v1.19.14-bug-report-tool (spec §2.5, §2.7, §5, §6).
 *
 * Design notes:
 *   - pure functions (don't touch req / res directly), called by the route handler
 *   - functions that interact with the DB take an externally-passed query function (easy to mock in tests)
 *   - the flag-attaching logic lives here in one place, to avoid getting it wrong across multiple routes
 */

import { isValidFingerprint } from '../../shared/bug-fingerprints.js';
import { redactPrivacyPatterns } from '../../shared/privacy-redact.js';
// The one the reply check runs before a reply leaves the machine, not a second list of what a
// key looks like: two of them is how one ends up weaker. The image copies hooks/ whole.
import { redact } from '../../hooks/lib/redact.js';

/**
 * Validate that confirm_string is the exact string "送出" (v4 design, server-side gate)
 *
 * @param {unknown} value
 * @returns {{ ok: true } | { ok: false, error: string }}
 */
export function validateConfirmString(value) {
  if (typeof value !== 'string') {
    return { ok: false, error: '需要使用者親口輸入「送出」才能建立回報' };
  }
  if (value !== '送出') {
    return { ok: false, error: '需要使用者親口輸入「送出」才能建立回報' };
  }
  return { ok: true };
}

/**
 * Add the suggest_report flag to an existing error body
 *
 * @param {Object} body - the JSON body originally being returned to the client
 * @param {string} fingerprint - a registered fingerprint
 * @param {Object} [options]
 * @param {string} [options.hint] - custom hint text (overrides the default)
 * @returns {Object} a new body with the flag added
 */
export function withReportSuggestion(body, fingerprint, options = {}) {
  if (!isValidFingerprint(fingerprint)) {
    throw new Error(
      `withReportSuggestion: unregistered or invalid fingerprint "${fingerprint}"; register it first in shared/bug-fingerprints.js`
    );
  }
  const hint = options.hint || '你覺得不該被擋？回報給開發者';
  return {
    ...body,
    suggest_report: true,
    bug_fingerprint: fingerprint,
    report_hint: hint,
  };
}

/**
 * Check whether the user is within a 24h spam block window
 *
 * @param {Function} query - DB query function (text, params) => Promise<{ rows }>
 * @param {number} userId
 * @returns {Promise<boolean>}
 */
export async function isUserInSpamBlock(query, userId) {
  const result = await query(
    `SELECT 1 FROM bug_report_spam_blocks
      WHERE user_id = $1 AND blocked_until > now()
      LIMIT 1`,
    [userId]
  );
  return result.rows.length > 0;
}

/**
 * Check whether the user declined this fingerprint in the past 24h (cooldown)
 *
 * @param {Function} query
 * @param {number} userId
 * @param {string} fingerprint
 * @returns {Promise<boolean>}
 */
export async function hasDeclinedRecently(query, userId, fingerprint) {
  const result = await query(
    `SELECT 1 FROM bug_report_declines
      WHERE user_id = $1
        AND bug_fingerprint = $2
        AND declined_at > now() - INTERVAL '24 hours'
      LIMIT 1`,
    [userId, fingerprint]
  );
  return result.rows.length > 0;
}

/**
 * Count the user's reports with the same fingerprint in the past 1h
 *
 * @param {Function} query
 * @param {number} userId
 * @param {string} fingerprint
 * @returns {Promise<number>}
 */
export async function countSameFingerprintInLastHour(query, userId, fingerprint) {
  const result = await query(
    `SELECT COUNT(*)::text AS count FROM bug_reports
      WHERE user_id = $1
        AND bug_fingerprint = $2
        AND created_at > now() - INTERVAL '1 hour'`,
    [userId, fingerprint]
  );
  return parseInt(result.rows[0]?.count || '0', 10);
}

/**
 * Decide whether to reject with a 429 because "3 reports with the same fingerprint within 1h"
 * (the interface layer's first line of defense, to stop the AI from over-eagerly resending the same error)
 *
 * @param {Function} query
 * @param {number} userId
 * @param {string} fingerprint
 * @returns {Promise<{ reject: boolean, message?: string, current_count?: number }>}
 */
export async function shouldRejectByFingerprintRateLimit(query, userId, fingerprint) {
  const count = await countSameFingerprintInLastHour(query, userId, fingerprint);
  if (count >= 3) {
    return {
      reject: true,
      message: '同類錯誤回報太頻繁、請稍後再試（1 小時內已收 3 筆）',
      current_count: count,
    };
  }
  return { reject: false, current_count: count };
}

/**
 * Combined check: whether to attach the suggest_report flag to an error response.
 * Must pass: not within a spam block AND has not declined this fingerprint in the past 24h
 *
 * @param {Function} query
 * @param {number} userId
 * @param {string} fingerprint
 * @returns {Promise<boolean>}
 */
export async function isSuggestReportEligible(query, userId, fingerprint) {
  const [inBlock, declined] = await Promise.all([
    isUserInSpamBlock(query, userId),
    hasDeclinedRecently(query, userId, fingerprint),
  ]);
  return !inBlock && !declined;
}

const MASK = '[REDACTED]';
/** Length of bug_reports.component (db/016). */
const COMPONENT_MAX = 64;
/** Nothing here looks like a secret, so if a name makes `redact` blank it, the name is why. */
const PROBE = 'x'.repeat(24);

/** Does the name in front of a value (an object's key, a CLI flag) say the value is a secret? */
function namesSecret(name, separator) {
  const probe = `${name}${separator}"${PROBE}"`;
  return redact(probe) !== probe;
}

/** Every string in a JSON value, through `fn`. */
function mapStrings(value, fn) {
  if (typeof value === 'string') return fn(value);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, fn));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapStrings(item, fn)]));
  }
  return value;
}

const blank = (text) => (text === '' ? text : MASK);

/** Every string in a JSON value, masked; numbers, booleans and null are kept as they are. */
function maskSecrets(value, known) {
  if (typeof value === 'string') return redact(value, known);
  if (Array.isArray(value)) {
    // `args: ['--api-key', 'x']`: the flag and its value are two items of the list.
    return value.map((item, i) => {
      const before = value[i - 1];
      const named = typeof item === 'string' && !item.startsWith('-')
        && typeof before === 'string' && before.startsWith('-') && namesSecret(before, ' ');
      return named ? blank(item) : maskSecrets(item, known);
    });
  }
  if (value && typeof value === 'object') {
    // fromEntries, not assignment: the body may hold a key named "__proto__".
    return Object.fromEntries(Object.entries(value).map(([key, item]) => (
      [redact(key, known), namesSecret(key, ': ') ? mapStrings(item, blank) : maskSecrets(item, known)]
    )));
  }
  return value;
}

/**
 * The parts of a problem report a person or an AI writes into, without the keys and passwords
 * in them, for the row that is stored.
 *
 * A report is read by the people who fix OwnMind, and the thing being reported is often a
 * setup file, a command or a sign-in that failed. Until v1.33.25 only the conversation was
 * looked at, and only for e-mail addresses, phone numbers and ID numbers.
 *
 * Secrets first, then those labels: the other way round, the end of a password in
 * `postgres://app:pa.ss@db.example` is read as an e-mail address and the start of it is left.
 *
 * Throws on what it cannot walk (a value nested too deep); the route answers 500 and stores
 * nothing.
 *
 * @param {{ title: unknown, description: unknown, component?: unknown,
 *           reproduce_input?: unknown, context_blob?: unknown }} report
 * @param {{ secrets?: string[] }} [known] values known to be secret, masked wherever they stand.
 *   OwnMind's own keys are plain UUIDs, which no form gives away in the middle of a sentence.
 * @returns the same fields, masked; an absent field stays absent
 */
export function maskReportSecrets(report, known = {}) {
  const out = {};
  for (const field of ['title', 'description', 'component', 'reproduce_input', 'context_blob']) {
    if (field in report) out[field] = maskSecrets(report[field], known);
  }
  if (typeof out.component === 'string' && out.component !== report.component) {
    out.component = out.component.slice(0, COMPONENT_MAX);
  }
  if (Array.isArray(out.context_blob?.conversation_snippets)) {
    out.context_blob.conversation_snippets = mapStrings(
      out.context_blob.conversation_snippets, (text) => redactPrivacyPatterns(text).text,
    );
  }
  return out;
}

/**
 * Which fields are stored as something other than what was sent. The person confirmed the text
 * they were shown, so the answer has to say where the stored one differs.
 *
 * @param {object} report what was sent
 * @param {object} safe what maskReportSecrets made of it
 * @returns {string[]}
 */
export function maskedFields(report, safe) {
  return Object.keys(safe).filter((field) => JSON.stringify(safe[field]) !== JSON.stringify(report[field]));
}
