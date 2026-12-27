/**
 * "Release", typed by a person, as the answer to "may this be released?"
 *
 * A rule that asks before every release used to ask even when its owner had typed the answer a
 * minute earlier. The gate could not know that, so it stopped every time and the AI had to ask
 * every time. The transcript Claude Code keeps does know: it marks the messages a person typed,
 * apart from those of a timer, a script, another session or a background job that finished.
 *
 * So the gate looks for itself and takes nobody's word for it, the AI's included. What it accepts is
 * small on purpose: the last thing the person said, made of nothing but words for releasing, at
 * most two hours old, for one version on one remote out of one folder. A question, a "not yet" or a
 * word that is not listed here is asked about exactly as before, so a gap in the lists costs a
 * question and never lets one through.
 *
 * What it cannot tell is a one-word answer to a question about something else ("which label?" —
 * "deploy"). That is why the person is always told which version went out on which words.
 */

import fs from 'node:fs';
import path from 'node:path';

// --- the words ---

const LIVE = '(?:正式(?:機|机|環境|环境|站)?|production|prod)';
const TEST_MACHINE = '(?:(?:測試|测试)(?:機|机|環境|环境|站)|staging|test(?:ing)?\\s+(?:server|environment|env))';
const SEND = '(?:上|推|發|发|更新|部署|push)\\s*(?:到|上|至|to)?\\s*';
const TAG = '(?:tag|標籤|标签)';

const TO_LIVE = `${SEND}${LIVE}`;
const TO_TEST = `${SEND}${TEST_MACHINE}|上\\s*到?\\s*(?:測試|测试)|(?:打|推)\\s*rc(?:\\s*${TAG})?`;
const RELEASE = `發版|发版|上版|部署|(?:打|推)\\s*(?:v\\s*)?${TAG}|push\\s+(?:the\\s+)?tag|deploy|release|ship(?:\\s+it)?`;
const ORDER = `(?:${TO_LIVE}|${TO_TEST}|${RELEASE})`;

/** Tried first, whatever else may stand in the same place. */
const ALWAYS = [
  '(?<version>v?\\d+(?:\\.\\d+)+)',
  `(?<toLive>${TO_LIVE})`,
  `(?<toTest>${TO_TEST})`,
  `(?<release>${RELEASE})`,
  `(?<live>${LIVE})`,
  `(?<test>${TEST_MACHINE}|rc)`,
  '不(?:用|要|必)再?[問问]我?',
  '[，,。.、！!~～&+＋\\s]',
];

/**
 * Before the order: agreeing, merging first, and what has to be true before it goes out.
 * "Check", "test", "CI" or a pull request right in front of the order would make the release the
 * thing being checked ("檢查部署"), so they need something in between.
 */
const BEFORE = [
  '好(?:的|了|啊|喔|吧)?|可以|[沒没][問问][題题]|是的|[對对]|嗯|ok(?:ay)?(?:\\s+to)?|yes|yep|sure|go(?:\\s+ahead)?',
  '那|就|你|妳|自己|[幫帮]我|[請请]|麻[煩烦]|直接|[現现]在|[馬马]上|先|一起|同[時时]|都|也|要|去|把|再',
  '[並并]且?|且|然[後后]|[後后]|和|跟|到|上|了|的[話话]|[繼继][續续]吧?',
  "我?合[併并]|推上去|(?:merge|commit|push)(?!\\s+(?:release|ship))|let'?s|you|u|and|then|now|please|pls|just|it",
  `(?:[檢检]查|[測测][試试]?|[審审]|CI|(?:PR|MR)\\s*[#!]?\\d*|#\\d+)(?!\\s*${ORDER})`,
  '通[過过]|[過过]|完|[綠绿]|全部?|[改修做弄寫写][完好]',
];

/**
 * Right after the order. Not "done", "after", "before", "if" or "is fine" (部署好了, 發版後,
 * 發版前, 發版的話, 部署沒問題): those talk about a release instead of asking for one.
 */
const NEXT = [
  '(?<settled>了)',
  '到|至|上|主[機机]|一起|同[時时]|[並并]且?|且|和|跟|然[後后]|再|也|[現现]在|[馬马]上',
  '吧|啊|就(?:好|可以|行)',
  'it|now|this|to|and|then|please|pls|go|all|both',
];

/** Later in the message: what to do along with it, and a condition for a second step. */
const LATER = [
  ...NEXT.slice(1),
  '你|妳|自己|[幫帮]我|[請请]|麻[煩烦]|直接|先|都|就|把|[繼继][續续]',
  '合[併并]|推上去|[檢检]查|[測测][試试]?|[審审]|(?:PR|MR)\\s*[#!]?\\d*|#\\d+|merge|commit|push',
  '(?:好|完|通?[過过]|[綠绿]|[沒没][問问][題题])了?(?:的[話话])?(?=\\s*[，,]?\\s*[就再])',
];

const reader = (words) => new RegExp([...ALWAYS, ...words].join('|'), 'iy');
const BEFORE_IT = reader(BEFORE);
const RIGHT_AFTER_IT = reader(NEXT);
const AFTER_THAT = reader(LATER);

const LONGEST = 40;

/** 「部署到測試」: a place, even with the word for machine left out. */
const TO_A_TEST = /(?:到|上|至|\bto)\s*(?:the\s+)?(?:測試|测试|test\b|staging\b)/i;
/** 「可以發版了吧」 is half a question. */
const UNSURE = /了\s*[吧啊]/;
/** 「部署到」, "release to": a sentence that stops before it says where, or what else. */
const UNFINISHED = /(?:到|至|和|跟|且|[並并]|然[後后]|\b(?:to|and|then))$/i;
const CLOSING_MARKS = /[，,。.、！!~～\s]+$/;

/**
 * A message that says "release" and nothing else, or null.
 *
 * It is read word by word from the start, and one word that may not stand where it stands ends it.
 *
 * @param {unknown} text
 * @returns {{ scope: 'any'|'test', version: string|null }|null} scope 'test': only the test machine
 */
export function releaseGoAhead(text) {
  if (typeof text !== 'string') return null;
  const said = text.trim();
  if (said.length > LONGEST || said.includes('\n')) return null;
  const heard = {};
  const versions = [];
  let words = BEFORE_IT;
  for (let at = 0; at < said.length;) {
    words.lastIndex = at;
    const m = words.exec(said);
    if (!m) return null;
    const { version, settled, ...kinds } = m.groups;
    if (version) versions.push(version.replace(/^v/i, ''));
    // 「可以發版了」 is a yes; 「發版了」 is somebody saying it is done.
    if (settled && !said.slice(0, at).includes('可以')) return null;
    for (const [kind, found] of Object.entries(kinds)) if (found) heard[kind] = true;
    if (kinds.toLive || kinds.toTest || kinds.release) words = RIGHT_AFTER_IT;
    else if (words === RIGHT_AFTER_IT && m[0].trim()) words = AFTER_THAT;
    at += m[0].length;
  }
  if (words === BEFORE_IT || versions.length > 1) return null;
  if (UNSURE.test(said) || UNFINISHED.test(said.replace(CLOSING_MARKS, ''))) return null;
  const testOnly = (heard.toTest || heard.test || TO_A_TEST.test(said)) && !heard.toLive && !heard.live;
  return { scope: testOnly ? 'test' : 'any', version: versions[0] ?? null };
}

// --- the conversation ---

const FRESH_MS = 2 * 60 * 60 * 1000;
/** How far back to look. A transcript can be hundreds of megabytes; the answer is near its end. */
const FAR_ENOUGH = 32 * 1024 * 1024;
const PIECE = 4 * 1024 * 1024;

/** The lines of a file, last one first. */
function* linesFromTheEnd(file) {
  const fd = fs.openSync(file, 'r');
  try {
    let at = fs.fstatSync(fd).size;
    const stop = Math.max(0, at - FAR_ENOUGH);
    let rest = Buffer.alloc(0);
    while (at > stop) {
      const piece = Buffer.alloc(Math.min(PIECE, at - stop));
      at -= piece.length;
      if (fs.readSync(fd, piece, 0, piece.length, at) !== piece.length) throw new Error('short read');
      const block = Buffer.concat([piece, rest]);
      let end = block.length;
      while (end > 0) {
        const nl = block.lastIndexOf(10, end - 1);
        if (nl < 0) break;
        yield block.subarray(nl + 1, end);
        end = nl;
      }
      rest = block.subarray(0, end);
    }
    if (at === 0) yield rest;
  } finally { fs.closeSync(fd); }
}

const onlyText = (content) => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || !content.every((b) => b?.type === 'text')) return '';
  return content.map((b) => b.text).join('\n');
};

const REFUSED = /^The user doesn't want to (?:proceed with this tool use|take this action)/;
const refused = (b) => b?.type === 'tool_result' && b.is_error === true
  && REFUSED.test(typeof b.content === 'string' ? b.content : onlyText(b.content));

/**
 * What this entry of the transcript says to the AI.
 *
 * A string: a person typed it. null: somebody or something else spoke, or the person answered some
 * other way than by typing (picked an option, refused a tool, pressed stop, sent something the AI
 * has not read yet) — either way, whatever was typed before is no longer the last word. undefined:
 * nobody spoke; tool output, notes a hook or a skill put in, a background job that finished.
 *
 * @returns {string|null|undefined}
 */
function spoken(d) {
  if (d.isSidechain) return undefined;
  if (d.type === 'queue-operation') {
    // Something waiting to be read. Since Claude Code 2.1.304 it is written down without its text,
    // so all that can be told apart is a background job, which still says what it is.
    return d.operation === 'enqueue' && !String(d.content ?? '').startsWith('<task-notification>') ? null : undefined;
  }
  const queued = d.type === 'attachment' && d.attachment?.type === 'queued_command' ? d.attachment : null;
  if (!queued && (d.type !== 'user' || d.isCompactSummary)) return undefined;
  const from = (queued || d).origin?.kind;
  const content = queued ? queued.prompt : d.message?.content;
  if (from === 'human') return onlyText(content);
  if ((from || queued?.commandMode) === 'task-notification' && d.turnOrigin !== 'scheduled') return undefined;
  if (from || queued) return null;
  const blocks = Array.isArray(content) ? content : [];
  if (d.toolUseResult?.answers || d.permissionDecision?.source === 'user_reject' || blocks.some(refused)) return null;
  if (d.isMeta || (blocks.length && blocks.every((b) => b?.type === 'tool_result'))) return undefined;
  return null;
}

const MAY_SPEAK = ['"type":"user"', '"queued_command"', '"queue-operation"'];
const SAFE_ID = /^[A-Za-z0-9-]{1,64}$/;

/**
 * The last word of this conversation, when a person typed it and it is still fresh. Or null.
 *
 * @returns {{ text: string, at: number, message: string }|null} `message` is its id in the transcript
 */
export function lastTyped(transcriptPath, now) {
  for (const line of linesFromTheEnd(transcriptPath)) {
    if (!MAY_SPEAK.some((s) => line.includes(s))) continue;
    const entry = JSON.parse(line.toString('utf8'));
    const text = spoken(entry);
    if (text === undefined) continue;
    const at = Date.parse(entry.timestamp);
    const age = now - at;
    if (text === null || !(age <= FRESH_MS && age > -60_000)) return null;
    if (typeof entry.uuid !== 'string' || !SAFE_ID.test(entry.uuid)) return null;
    return { text, at, message: entry.uuid };
  }
  return null;
}

/** The go-ahead this conversation ends on, or null. */
function lastGoAhead(transcriptPath, now) {
  const typed = lastTyped(transcriptPath, now);
  const goAhead = typed && releaseGoAhead(typed.text);
  return goAhead && { ...goAhead, words: typed.text.trim(), message: typed.message };
}

// --- the version ---

const VERSION_TAG = /^(?:refs\/tags\/)?((?:[A-Za-z][A-Za-z0-9]*[-_])*(?:v|rc)?\d+(?:\.\d+)+(?:[-.][A-Za-z0-9]+)*)$/;
const PLAIN_WORD = /^(?:-q|--quiet|-v|--verbose|--progress|--porcelain|--atomic|-u|--set-upstream|[^-+:][^:]*(?::[^:]+)?)$/;
const TO_NOWHERE = /^\d?>(?:&\d|>?\/dev\/null)$/;
/** A remote by its name. An address or a folder is a place nobody was told about. */
const REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * What a push sends, as far as versions go: the remote, the version tags, and the words that named
 * them. `tags` is empty when it sends none. null when it cannot be taken as it stands: a word only
 * the shell can work out, a flag that forces, deletes or skips something, a version in the same
 * push as something else, one made out of something else on the way (`HEAD:v1.2.0`), or a version
 * sent to an address instead of a remote with a name.
 *
 * @param {Array<{ text: string, dynamic: boolean }>} words what `git push` was given
 * @returns {{ remote: string|null, tags: string[], words: Array<object> }|null}
 */
export function versionsPushed(words) {
  if (words.some((w) => w.dynamic || !PLAIN_WORD.test(w.text))) return null;
  const [remote, ...refs] = words.filter((w) => !w.text.startsWith('-') && !TO_NOWHERE.test(w.text));
  const sent = refs.map((word) => {
    const [from, to = from] = word.text.split(':');
    return { word, from, to, tag: to.match(VERSION_TAG)?.[1] };
  });
  if (!sent.some((r) => r.tag)) return { remote: remote?.text ?? null, tags: [], words: [] };
  if (!sent.every((r) => r.tag && r.from === r.to) || !REMOTE_NAME.test(remote.text)) return null;
  return { remote: remote.text, tags: sent.map((r) => r.tag), words: sent.map((r) => r.word) };
}

/** What may follow the version of a tag for the test machine: `-rc.1`, `-beta`, `-staging2`. */
const TEST_SUFFIX = /^[-.](?:rc|beta|alpha|test|staging|dev|pre)(?:[-.]?\d+)*$/i;
const LIVE_REMOTE = /prod|live/i;

/** `app-rc1.2.0` and `v1.2.0-rc.1` are for the test machine; `v1.2.0-test.passed` only mentions one. */
function partsOf(tag) {
  const [, product, marker, version, suffix] = tag.match(/^(.*?)[-_]?(v|rc)?(\d+(?:\.\d+)+)(.*)$/);
  return { product, version, test: marker === 'rc' || TEST_SUFFIX.test(suffix) };
}

const sameUse = (a, b) => a.tag === b.tag && a.remote === b.remote && a.dir === b.dir;

/**
 * One go-ahead is one version in one place: a tag for the test machine, a tag for production,
 * either of them again, all on the remote and out of the folder the first one went from. The same
 * tag to another remote, or from another folder, is another release.
 */
function covers(goAhead, record, use) {
  if (record.uses.some((u) => sameUse(u, use))) return true;
  const { product, version, test } = partsOf(use.tag);
  if (record.closed) return false;
  if (goAhead.scope === 'test' && (!test || LIVE_REMOTE.test(use.remote))) return false;
  if (goAhead.version && !`${version}.`.startsWith(`${goAhead.version}.`)) return false;
  return record.uses.every((u) => {
    const o = partsOf(u.tag);
    return u.remote === use.remote && u.dir === use.dir && o.product === product && o.version === version && o.test !== test;
  });
}

/**
 * What a message has been used for. Kept under the message's own id, not the session's, so a copy
 * of the conversation cannot spend it twice.
 */
const recordPath = (stateDir, message) => path.join(stateDir, `gate-typed-${message}.json`);

/** A file that is not what this gate writes is not read as "unused": it throws, and the answer is to ask. */
function readRecord(file) {
  if (!fs.existsSync(file)) return { uses: [] };
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  const sound = record && Array.isArray(record.uses)
    && record.uses.every((u) => u && [u.tag, u.remote, u.dir].every((x) => typeof x === 'string'))
    && (record.closed === undefined || record.closed === true);
  if (!sound) throw new Error('not a record this gate wrote');
  return record;
}

/** Whole or not at all: written beside the file, then put in its place. */
function writeRecord(file, record) {
  const draft = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(draft, JSON.stringify(record));
  fs.renameSync(draft, file);
}

const LOCK_LEFT_BEHIND_MS = 10_000;

/**
 * Runs `work` with the record to itself. Two releases checked in the same instant would each read
 * the message as unused; the one that arrives second throws here and is asked about instead.
 */
function alone(file, work) {
  const lock = `${file}.lock`;
  const take = () => fs.closeSync(fs.openSync(lock, 'wx'));
  try {
    take();
  } catch (taken) {
    // A run that died half-way leaves its lock. Nothing in here takes ten seconds.
    if (Date.now() - fs.statSync(lock).mtimeMs < LOCK_LEFT_BEHIND_MS) throw taken;
    fs.unlinkSync(lock);
    take();
  }
  try { return work(); } finally { fs.rmSync(lock, { force: true }); }
}

/**
 * The typed go-ahead these releases may go out on, or null: ask.
 *
 * Its use is written down before anything is let through, and one that cannot be is not used.
 *
 * @param {{ sent: Array<{ tag: string, remote: string, dir: string }>|null, transcriptPath?: string, stateDir: string, now?: number }} opts
 * @returns {{ words: string, message: string }|null}
 */
export function typedRelease({ sent, transcriptPath, stateDir, now = Date.now() }) {
  if (!sent?.length || !transcriptPath) return null;
  try {
    const goAhead = lastGoAhead(transcriptPath, now);
    if (!goAhead) return null;
    const file = recordPath(stateDir, goAhead.message);
    return alone(file, () => {
      const record = readRecord(file);
      for (const use of sent) {
        if (!covers(goAhead, record, use)) return null;
        if (!record.uses.some((u) => sameUse(u, use))) record.uses.push(use);
      }
      writeRecord(file, record);
      return { words: goAhead.words, message: goAhead.message };
    });
  } catch { return null; }
}

/** A release just went out on another approval, so words typed for it have no version left to give. */
export function closeTypedRelease({ transcriptPath, stateDir, now = Date.now() }) {
  if (!transcriptPath) return;
  try {
    const goAhead = lastGoAhead(transcriptPath, now);
    if (!goAhead) return;
    const file = recordPath(stateDir, goAhead.message);
    alone(file, () => writeRecord(file, { ...readRecord(file), closed: true }));
  } catch { /* nothing readable to close */ }
}
