/**
 * Issue #242, part 2, second half: a reply that tells the person something can only be checked
 * after a later time, and whether the turn left a card or a schedule for it.
 *
 * Pure: a reply in, sentences out; sentences and a turn record in, one word out. Rules only, no
 * model (the maintainer, issue #242: no model call, so it costs the user nothing). During the
 * trial the result is only written down (hooks/lib/later-check-step.js); nothing is sent back,
 * because a sentence about something that has already happened can read like a later check.
 *
 * The rules were tuned on one requester's DaaS transcripts last written on or after 2026-12-23
 * (170 files, turns going back to September): 3,271 replies, 114 with a later check, 92 of them
 * with no card or schedule for it; read by hand, about 70 of those 92 were later checks.
 * See openspec/changes/later-check/proposal.md.
 */

/** Where the trial runs. The tool description's sentence uses the same list. */
export const LATER_CHECK_PROJECTS = Object.freeze(['daas']);

/** Most sentences kept from one reply: the record is for counting, not for the whole reply. */
const MAX_SENTENCES = 5;
const MASK = '\u25A1';

/** 1/5, 1／5, 12-18 (a two-digit day, so step numbers like 4-3 are not dates), 2026/01/05, 1 月 5 日. */
const DATE = String.raw`(?:\d{4}[-\/]\d{1,2}[-\/]\d{1,2}|(?<![\d.\/／-])\d{1,2}[\/／]\d{1,2}(?![\d\/／-])|(?<![\d.\/／-])\d{1,2}-\d{2}(?![\d\/／-])|\d{1,2}\s*月\s*\d{1,2}\s*[日號]|\d{1,2}\s*號)`;
const CLOCK = String.raw`(?<![\d:])\d{1,2}:\d{2}(?![\d:])`;
/** "After" right behind the time: 之後, 以後, 過後, 後, 起, 再, 那天, 當天. Not 後面 / 後來 / 後續 / 後台, not 一起. */
const AFTER = String.raw`(?:之後|以後|過後|後(?![面來續台端])|(?<!一)起(?!來)|再(?!說)|那天|當天)`;
/** Every way a later time is written; each is searched for where it ends, see laterTimeAt. */
const LATER_TIMES = [
  // A date or clock time with "after" within the same clause; not "since" (從 11/26 之後), not 之後的.
  new RegExp(String.raw`(?<!從[^。！？\n]{0,3})(?:${DATE}|${CLOCK})[^。！？\n，,]{0,12}?${AFTER}(?!的)`, 'g'),
  // A date, then 到時 (by then) later in the same sentence: 延到 12/23，到時再查.
  new RegExp(String.raw`(?:${DATE}|${CLOCK})[^。！？\n]{0,20}?到時`, 'g'),
  // An hour written with 點, right before "after": 15 點後, 下午 3 點半以後. Not 第 1 點 (item one).
  new RegExp(String.raw`(?<!第\s{0,2})(?<![\d.])\d{1,2}\s*點(?:半|\d{1,2}\s*分)?\s*${AFTER}`, 'g'),
  // Words that point forward on their own.
  /明天|後天|明早|今晚|隔天|下週|下星期|下禮拜|下個月|過幾天|幾天後|(?:\d+|[一二三兩四五六七八九十])\s*(?:天|週|個?小時|個月)\s*(?:後|以後|之後)(?!的)/g,
  /\btomorrow\b|\btonight\b|\bnext (?:week|month|monday|tuesday|wednesday|thursday|friday)\b|\bin \d+ (?:days?|hours?|weeks?)\b|\bafter (?:\d{1,2}(?::\d{2}|\/\d{1,2})|\d{4}-\d{2}-\d{2})|\bnot until\b/gi,
];
const CHECK = /驗收|驗證|再驗|驗一下|檢查|確認|核對|回看|再看|看結果|看一下|再查|查一次|[才再](?:查|看)得到|才知道|觀察|複查|\bverify\b|\bre-?check\b|\bcheck\b|\bconfirm\b|\blook again\b/i;
/** A state that has held since a past time: the whole sentence is about the past. */
const SINCE = /以來|沒改過|紅過|曾經|(?<!是不是|有沒有)一直/;
/**
 * Something already done. Read per clause, in the clause where the time is and in the clause
 * with the check: 卡已經建好了，1/5 之後再查 still counts; 11/26 18:11 驗收通過後關閉 does not.
 */
const DONE = /已|(?:確認|核對|檢查|驗收|查)(?:過|了)|通過了|過了(?![再才])|通過後(?![再才])/;
const ASKS = /[?？]\s*$|嗎\s*$/;
const HEADING = /^\s*(?:#{1,6}\s|\*\*[^*]{1,5}\*\*\s*$)/;
/** A condition governs the rest of its sentence: "今天如果又判壞，要到明天的盤查才看得到". */
const SUPPOSES = /如果|萬一|要是|假如|若(?!干)|^[\s\-*\d.、)）]*(?:\*\*)?(?:if|when|unless)\b/i;
/** Full stops always end a sentence; ASCII ! and ? only before a space ("MR !723", "?tab=" do not). */
const SENTENCE = /(?:[^。！？；;\n!?]|[!?](?=\S))+(?:[。！？；;]|[!?](?=\s|$))?/g;
const CLAUSE = /[，,、：:]/;

const CARD_CALL = /(?:^|__)ownmind_task_(?:create|reschedule|drop)$/;
/** A card's time: not_before on create and reschedule, retry_at on a card handed back for later. */
const TIMED = /"(?:not_before|retry_at)"\s*:\s*"[^"]+"/;
const SCHEDULE_CALL = /(?:^|__)create_scheduled_task$|^CronCreate$/;
const CARD_NAMED = /任務卡\s*#\s*\d+|卡\s*#\s*\d+|\bcard #\d+/i;
/**
 * The sentence says the AI set a schedule or a reminder that is still there. Not just any 排程:
 * DaaS replies talk about the platform's own schedules ("明天的排程跑完後再查") every day.
 */
const SCHEDULE_NAMED = /(?:排程|提醒)[^。！？\n]{0,6}(?:設好|排好|建好|還在)|(?:設|排|建)(?:了|好)[^。！？\n]{0,8}(?:排程|提醒)|\bscheduled (?:a|it|the)\b/i;

/**
 * Code, quotations, table rows, links, addresses and quoted words keep their length but lose
 * their text, so a time in a file name or a quoted note is not read as the reply's own. Bounded,
 * so a long line of brackets costs nothing.
 */
function mask(text) {
  const blank = (m) => MASK.repeat(m.length);
  return text
    .replace(/```[\s\S]*?(?:```|$)/g, (m) => m.replace(/[^\n]/g, MASK))
    .replace(/^[ \t]*>.*$/gm, blank)
    .replace(/^[ \t]*\|.*$/gm, blank)
    .replace(/\[[^\]\n]{0,300}\]\([^)\n]{0,500}\)/g, blank)
    .replace(/https?:\/\/[^\s)）」』]{1,500}/g, blank)
    // A question inside brackets ends neither the sentence nor makes it a question.
    .replace(/（[^（）\n]{0,200}[？?][^（）\n]{0,200}）|\([^()\n]{0,200}\?[^()\n]{0,200}\)/g, blank)
    .replace(/`[^`\n]*`|「[^「」\n]*」|『[^『』\n]*』|“[^“”\n]*”|"[^"\n]*"/g, blank);
}

/**
 * A sentence's clauses, each with where it ends, and the clauses a condition governs: a
 * condition's clause and every one after it.
 */
function clausesOf(sentence) {
  const clauses = [];
  let at = 0;
  let supposed = false;
  for (const text of sentence.split(CLAUSE)) {
    if (SUPPOSES.test(text)) supposed = true;
    clauses.push({ text, end: at + text.length, supposed });
    at += text.length + 1;
  }
  return clauses;
}

/**
 * A later time the sentence means: the clause where it ends is not about something done and is
 * not under a condition. Where it ends, because 延到 12/23，到時再查 is a time in the second clause.
 */
function laterTimeAt(sentence, clauses) {
  for (const re of LATER_TIMES) {
    re.lastIndex = 0;
    for (const m of sentence.matchAll(re)) {
      const clause = clauses.find((c) => m.index + m[0].length - 1 <= c.end) || clauses.at(-1);
      if (!clause.supposed && !DONE.test(clause.text)) return true;
    }
  }
  return false;
}

/** A clause that names a check and is neither a question, about a check already done, nor supposed. */
const checksLater = (clauses) => clauses.some((c) => !c.supposed && CHECK.test(c.text) && !DONE.test(c.text) && !ASKS.test(c.text));

/**
 * @param {string} text the reply
 * @returns {string[]} the sentences that say something can only be checked later, as written
 */
export function findLaterChecks(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const masked = mask(text);
  const found = [];
  for (const m of masked.matchAll(SENTENCE)) {
    const s = m[0];
    if (!s.trim() || HEADING.test(s) || SINCE.test(s)) continue;
    const clauses = clausesOf(s);
    if (!checksLater(clauses) || !laterTimeAt(s, clauses)) continue;
    found.push(text.slice(m.index, m.index + s.length).replace(/^(?:[\s*|\-・]|#+(?=\s))+|[\s*|]+$/g, ''));
    if (found.length === MAX_SENTENCES) break;
  }
  return found;
}

function madeCard(calls, { timed }) {
  return calls.some((c) => CARD_CALL.test(c.name) && !c.isError && TIMED.test(c.input) === timed);
}

/**
 * @param {object} o
 * @param {string[]} o.sentences what findLaterChecks found
 * @param {null | {complete: boolean, current: {calls: Array}, earlier: Array<{calls: Array}>}} o.record
 *   hooks/lib/turn-record.js readTurnRecord
 * @returns {{action: 'card-this-turn'|'card-earlier'|'card-named'|'schedule'|'schedule-named'|'card-no-time'|'missed'|'unknown'}}
 *   `unknown`: the start of the turn was not found and nothing seen covers it, so a card's
 *   absence proves nothing.
 */
export function coverOf({ sentences, record }) {
  if (!record) return { action: 'unknown' };
  const calls = record.current?.calls || [];
  if (madeCard(calls, { timed: true })) return { action: 'card-this-turn' };
  if (!record.complete) return { action: 'unknown' };
  const earlier = (record.earlier || []).flatMap((t) => t.calls || []);
  if (madeCard(earlier, { timed: true })) return { action: 'card-earlier' };
  if (sentences.some((s) => CARD_NAMED.test(s))) return { action: 'card-named' };
  if (calls.some((c) => SCHEDULE_CALL.test(c.name) && !c.isError)) return { action: 'schedule' };
  if (sentences.some((s) => SCHEDULE_NAMED.test(s))) return { action: 'schedule-named' };
  if (madeCard(calls, { timed: false })) return { action: 'card-no-time' };
  return { action: 'missed' };
}

/** @param {string|null|undefined} project the session's project (folder name) */
export function isLaterCheckProject(project) {
  const p = typeof project === 'string' ? project.trim().toLowerCase() : '';
  return Boolean(p) && LATER_CHECK_PROJECTS.includes(p);
}
