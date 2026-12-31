/**
 * Send a conclusion back to the AI when it does not match what the session's record shows.
 *
 * Runs at the end of a turn, while the user waits. The transcript is read on every attended turn
 * (a tile resolved on the wrap-up pane is a conclusion the reply may not repeat); a model is asked
 * only when a rule found something. At most one pushback per user message, and every
 * failure lets the reply through. See openspec/changes/evidence-check/proposal.md.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendPrivateFile, writePrivateFile } from '../../shared/private-file.js';
import { findClaims, findSuspicions } from '../../shared/evidence-claims.js';
import { EVIDENCE_TIMEOUT_MS, judgeEvidence } from './evidence-judge.js';
import { redact } from './redact.js';
import { readTurnRecord } from './turn-record.js';

const MARK_TTL_MS = 2 * 24 * 60 * 60 * 1000;
const LOG_MAX_BYTES = 1024 * 1024;

const HOME = process.env.HOME || process.env.USERPROFILE || os.homedir();
const STATE_DIR = path.join(HOME, '.ownmind', 'state', 'evidence-check');
const LOG_FILE = path.join(HOME, '.ownmind', 'logs', 'evidence-check.jsonl');

const WHERE_TO_LOOK = {
  'no-remote': 'the merged branch on the remote, the release, or the running service, not the local working copy',
  'local-only': 'the merged branch on the remote, the release, or the running service, not the local working copy',
  'no-handoff-lookup': 'the actual list of handoffs and todo items',
  'not-rechecked': 'the thing you changed, by running or reading it as it is now',
  contradiction: 'the full result you already have; read what its status field means and find the real count',
};

function buildReason(problems) {
  const lines = ['[OwnMind] Your last reply states something as fact that this session\'s record does not back:'];
  for (const p of problems) {
    lines.push(`- "${p.sentence.slice(0, 300)}": ${p.suspicion}.${WHERE_TO_LOOK[p.code] ? ` Look at ${WHERE_TO_LOOK[p.code]}.` : ''}`);
  }
  lines.push(
    '',
    'Do this now:',
    '1. Look it up with a tool call. If you did look earlier in this conversation and nothing has changed since, use that result instead.',
    '2. Then send one short message, in the language the user writes in. They have already read your last reply, so do not resend or rewrite it.',
    '   - It was wrong: start with "Correction:" in their language (in Chinese, 更正：), then say what is true.',
    '   - It was right: one sentence saying what you looked at and what it showed.',
    '   - You cannot check it: say it is not verified, and why.',
  );
  if (problems.some((p) => p.code === 'contradiction')) {
    lines.push('   For "no problem" or "it works": say what you expected to see and what you actually saw.');
  }
  lines.push('Keep to the facts; the user does not need this notice explained.');
  return lines.join('\n');
}

const markPath = (dir, session, key) => path.join(dir, `${createHash('sha256').update(`${session}\n${key}`).digest('hex').slice(0, 32)}.json`);

/**
 * Notices meant for the user cannot travel with a pushback: Claude Code shows them on exit 0 only.
 * They wait here for the end of the correction, seconds later.
 */
export function holdNotices(session, notices, stateDir = STATE_DIR) {
  try {
    if (notices.length) writePrivateFile(`${markPath(stateDir, session, 'notices')}.held`, JSON.stringify(notices));
  } catch { /* they are in the audit spool already */ }
}

export function takeHeldNotices(session, stateDir = STATE_DIR) {
  const file = `${markPath(stateDir, session, 'notices')}.held`;
  try {
    const notices = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.unlinkSync(file);
    return Array.isArray(notices) ? notices.filter((n) => typeof n === 'string') : [];
  } catch {
    return [];
  }
}

function sweep(dir) {
  try {
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      if (Date.now() - fs.statSync(file).mtimeMs > MARK_TTL_MS) fs.unlinkSync(file);
    }
  } catch { /* another session's sweep got there first */ }
}

/** `wx`: of two hooks ending at once, one gets the mark. False when it cannot be written at all. */
function claimMark(file) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}', { flag: 'wx', mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

function writeLog(file, entry) {
  try {
    if (fs.existsSync(file) && fs.statSync(file).size > LOG_MAX_BYTES) fs.renameSync(file, `${file}.old`);
    appendPrivateFile(file, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`);
  } catch { /* the record is for counting false alarms, not worth a turn */ }
}

/**
 * `claude -p` and the SDK run for a program, which takes the last message as its answer. Sending a
 * reply back there would hand that program the correction instead. The entry point alone is not
 * enough: a run started from inside a desktop session inherits the desktop's.
 */
export function isAttended(env = process.env) {
  if (env.CLAUDE_CODE_SESSION_ATTENDED) return env.CLAUDE_CODE_SESSION_ATTENDED !== '0';
  return !/^sdk-/.test(env.CLAUDE_CODE_ENTRYPOINT || '');
}

/** A killed CLI can leave a child holding its pipe open; the user must not wait on that. */
function within(ms, promise) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => { timer = setTimeout(() => resolve({ outcome: 'failed', failure: 'timeout' }), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * @param {object} o
 * @param {object} o.payload          the Stop hook's stdin
 * @param {string} o.transcriptPath
 * @param {string} [o.assistantText]  the reply as the transcript has it, for a Claude Code too old
 *                                    to send last_assistant_message
 * @returns {Promise<{reason: string|null}>}
 */
export async function runEvidenceCheck({
  payload, transcriptPath, assistantText = '', secrets = [], cli, model,
  timeoutMs = EVIDENCE_TIMEOUT_MS, graceMs = 2000, stateDir = STATE_DIR, logFile = LOG_FILE, judgeImpl = judgeEvidence,
}) {
  const none = { reason: null };
  // The payload first: at this moment the transcript may not have the last message yet.
  const text = payload.last_assistant_message || assistantText;
  const session = payload.session_id || 'unknown';
  const safe = (s, n) => redact(String(s ?? ''), { secrets }).slice(0, n);

  const seen = (key) => key && fs.existsSync(markPath(stateDir, session, key));
  const followUp = (key) => {
    writeLog(logFile, { action: 'followup', session, prompt: key, followup: safe(text, 300) });
    return none;
  };
  if (seen(payload.prompt_id)) return followUp(payload.prompt_id);

  const claims = findClaims(text);
  const record = readTurnRecord(transcriptPath, { promptId: payload.prompt_id });
  if (!record?.promptKey) return none;
  if (seen(record.promptKey)) return followUp(record.promptKey);
  const suspicions = findSuspicions({ text, record, redact: (t) => redact(t, { secrets }) });
  if (!suspicions.length) return none;

  const answers = await Promise.all(suspicions.map((suspicion) => within(timeoutMs + graceMs,
    Promise.resolve().then(() => judgeImpl({ suspicion, record, text, secrets, cli, model, timeoutMs })))
    .catch(() => ({ outcome: 'failed', failure: 'error' }))));

  const problems = suspicions.filter((_, i) => answers[i].outcome === 'unsupported');
  const push = problems.length > 0 && claimMark(markPath(stateDir, session, record.promptKey));
  suspicions.forEach((s, i) => writeLog(logFile, {
    action: answers[i].outcome === 'unsupported' ? (push ? 'pushed-back' : 'not-sent') : answers[i].outcome,
    session, prompt: record.promptKey, code: s.code, claims: claims.length,
    sentence: safe(s.sentence, 300), suspicion: safe(s.suspicion, 300),
    why: answers[i].why, failure: answers[i].failure, latencyMs: answers[i].latencyMs,
  }));
  if (!push) return none;
  sweep(stateDir);
  return { reason: buildReason(problems) };
}
