/**
 * Issue #242, part 2, second half: write down each reply that says something can only be checked
 * after a later time, and whether the turn left a card or a schedule for it.
 *
 * Log only during the trial (the maintainer, issue #242): nothing is sent back to the AI and
 * nothing is shown. Once the requester has read the record and the false alarms are few, the
 * next step is to have the AI write the missing card. So this is a record, not yet a check
 * (CLAUDE.md, inference 3: a record is a stage, not where a rule ends).
 *
 * The record is ~/.ownmind/logs/later-check.jsonl: owner-only, redacted, never uploaded, one line
 * per reply that named a later check. A reply written after a pushback is recorded too (the
 * evidence check asks for "not verified, and why", which is often "only after 1/5"), marked
 * `after_pushback`; a sentence already recorded for the same message is not recorded again.
 * Every failure lets the reply through.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendPrivateFile } from '../../shared/private-file.js';
import { coverOf, findLaterChecks, isLaterCheckProject } from '../../shared/later-check.js';
import { isAttended } from './evidence-step.js';
import { redact } from './redact.js';
import { readTurnRecord } from './turn-record.js';

const LOG_MAX_BYTES = 1024 * 1024;
const SENTENCES_KEPT = 3;
const SENTENCE_CHARS = 300;
const MARK_TTL_MS = 2 * 24 * 60 * 60 * 1000;

const HOME = process.env.HOME || process.env.USERPROFILE || os.homedir();
const LOG_FILE = path.join(HOME, '.ownmind', 'logs', 'later-check.jsonl');
const STATE_DIR = path.join(HOME, '.ownmind', 'state', 'later-check');

function writeLog(file, entry) {
  try {
    if (fs.existsSync(file) && fs.statSync(file).size > LOG_MAX_BYTES) fs.renameSync(file, `${file}.old`);
    appendPrivateFile(file, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`);
  } catch { /* the record is for counting false alarms, not worth a turn */ }
}

const markOf = (dir, ...parts) => path.join(dir, `${createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 32)}.json`);

/** `wx`: true the first time a sentence is seen for this message; true as well if no mark can be written. */
function firstTime(file) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch {
    return true;
  }
  try {
    fs.writeFileSync(file, '{}', { flag: 'wx', mode: 0o600 });
    return true;
  } catch (err) {
    return err?.code !== 'EEXIST';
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

/**
 * @param {object} o
 * @param {object} o.payload          the Stop hook's stdin
 * @param {string|null} o.transcriptPath
 * @param {string} [o.assistantText]  the reply as the transcript has it, for a Claude Code too old
 *                                    to send last_assistant_message
 * @param {string|null} o.project     the session's project (folder name)
 * @returns {null | {action: string}} null when nothing was written: not a trial project, a run
 *   nobody watches (its prompt says what to do later; the record is about the person), no later
 *   check in the reply, or only sentences already recorded for this message.
 */
export function runLaterCheck({
  payload, transcriptPath, assistantText = '', project, secrets = [], env = process.env,
  logFile = LOG_FILE, stateDir = STATE_DIR,
}) {
  if (!isLaterCheckProject(project) || !isAttended(env)) return null;
  // The payload first: at this moment the transcript may not have the last message yet.
  // Redacted before it is split, so a key cut in two by a full stop is still masked whole.
  const reply = redact(String(payload.last_assistant_message || assistantText || ''), { secrets });
  const found = findLaterChecks(reply);
  if (!found.length) return null;
  const session = payload.session_id || 'unknown';
  const record = transcriptPath ? readTurnRecord(transcriptPath, { promptId: payload.prompt_id }) : null;
  const prompt = record?.promptKey || payload.prompt_id || null;
  const sentences = found.filter((s) => firstTime(markOf(stateDir, session, prompt, s)));
  if (!sentences.length) return null;
  const cover = coverOf({ sentences, record });
  writeLog(logFile, {
    action: cover.action,
    session,
    prompt,
    project,
    ...(payload.stop_hook_active === true && { after_pushback: true }),
    sentences: sentences.slice(0, SENTENCES_KEPT).map((s) => s.slice(0, SENTENCE_CHARS)),
  });
  sweep(stateDir);
  return cover;
}
