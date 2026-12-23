/**
 * Conclusions in a reply that the session's own record does not back.
 *
 * Pure: a reply and a record of tool calls in, a short list of suspicions out. Every suspicion is
 * a fact a program can check (nothing remote was looked at, a result says "failed"). Whether the
 * sentence is really unsupported is left to a model (hooks/lib/evidence-judge.js), because rules
 * alone cannot tell a conclusion from a quotation, or know that an earlier turn already looked.
 * So these rules may over-suspect a little; what they must not do is stay silent on the three
 * incidents in openspec/changes/evidence-check/proposal.md.
 */

/** Most suspicions to raise for one reply: each costs a model call the user waits for. */
const MAX_SUSPICIONS = 2;
const MASK = '\u25A1';

const NOT_YET = '(?:還沒有?|尚未|還未|並未)';
const SHIPPED = '(?:上線|部署|發版|發布|合併)';
/** Not "merged with the defaults" or "the lock is released when": the same words about code. */
const SHIPPED_EN = '(?:live|deployed|shipped|merged(?! with)|released(?! (?:in the|when|by|after|if)\\b))(?![\\w-])';

/**
 * Checked in this order, one kind per clause: a negation has to be read before the word it
 * negates.
 */
const KINDS = [
  ['notlive', new RegExp(`${NOT_YET}(?:正式)?${SHIPPED}|\\b(?:not|isn't|wasn't|hasn't been|haven't been)(?: yet)?(?: been)? ${SHIPPED_EN}`, 'i')],
  ['notdone', new RegExp(`${NOT_YET}(?:做|完成|處理)|沒做完|\\b(?:not|isn't)(?: yet)? (?:done|finished|complete|completed)\\b`, 'i')],
  ['ok', /沒(?:有)?(?:發現)?(?:任何)?(?:問題|錯誤|異常)|(?:全部|都|檢查|測試|審查)[^，,。]{0,4}(?:通過|正常)|\bno (?:issues|problems|errors)\b|\ball(?: \w+)?(?: \w+)? pass(?:ed|ing)?\b/i],
  ['fixed', /修(?:好|復)了|已經?修(?:好|復|正)|不會再(?:出現|發生)|\b(?:is|are|now|been) fixed\b/i],
  ['live', new RegExp(`已經?${SHIPPED}|${SHIPPED}(?:完成|好)?了|\\b(?:is|are|now|been|already) (?:now )?${SHIPPED_EN}`, 'i')],
  ['done', /(?:做|處理|裝|設定|寄|送)(?:好|完)了|已經?(?:完成|處理|做好|做完|裝好)|完成了|\b(?:is|are|now|all) (?:done|complete|completed|finished)\b/i],
];

/** A clause that asks, supposes or plans states nothing. */
const ASKS = /[?？]\s*$|嗎|是否|有沒有|是不是|了沒|\bwhether\b/i;
const SUPPOSES = /如果|若|假如|要是|一旦|只要|預計|打算|即將|應該|希望|才會|就會|^\s*等|[我你]等|等到|(?<!申)請|\b(?:if|once|when|until|unless|after|before|will|would|should|could|might|may)\b/i;
const THEN = /^(?:之?後|以後|的|時|前|再|才)/;
/** Someone else's text being reported: "the draft says it is live". */
const REPORTS = /寫(?![好完入進])|寫成|講成/;
/** A bold line of a few characters is a label ("done"); a longer one can be the conclusion itself. */
const HEADING = /^\s*(?:#{1,6}\s|\*\*[^*]{1,5}\*\*\s*$)/;
/** "No problem" as a view (fine to do), as opposed to a finding (nothing found). */
const AGREES = /^沒(?:有)?問題$/;

/** Calls that move no fact about the world into the conversation. */
const BOOKKEEPING = /^(?:mcp__ccd_|mcp__visualize__|mcp__wrapup-check__|TodoWrite$|Task(?:Create|Update)$|MarkChapter$|ToolSearch$|Skill$|AskUserQuestion$|SendUserFile$|SendMessage$|ScheduleWakeup$|ExitPlanMode$|EnterPlanMode$|mcp__ownmind__ownmind_(?:log_session|save|update|task_done|report_compliance|session_o))/;
const EDITS = /^(?:Edit|Write|MultiEdit|NotebookEdit)$/;
const LOCAL_MCP = /^mcp__(?:ownmind|terminal)__/;
/** `git merge` is not remote, but it is what a claim about merging rests on. */
const REMOTE_COMMAND = /\bgit (?:-C \S+ )?(?:fetch|pull|push|ls-remote|merge)\b|\bgit (?:-C \S+ )?(?:log|show|diff|branch|rev-list|merge-base)\b[^&;|\n]{0,300}origin\/|\bdeploy|\bpublish\b|\bdocker(?: |-)(?:compose )?(?:push|up)\b|\b(?:rsync|scp|gh|glab|curl|wget|ssh|kubectl|vercel|railway|flyctl|heroku|aws|gcloud)\b|https?:\/\//i;
const LOCAL_GIT = /\bgit (?:-C \S+ )?(?:status|diff|log|show|stash|branch)\b/;
const COMMIT_ONLY = /^\W*command\W+(?:cd [^&;]+(?:&&|;)\s*)?git (?:add|commit)\b(?!.*\b(?:test|check|lint)\b)/;
/** Said of the handoffs themselves, not of a page or a document about them. */
const HANDOFF_CLAIM = /(?:交接|\bhand-?offs?\b)(?![^，。]{0,4}(?:文件|筆記|說明|頁|功能))[^，。]{0,12}(?:處理|完成|沒問題|沒有問題|清|\b(?:done|handled|clear|complete))/i;
const HANDOFF_TILE = /交接|待辦|\bhand-?off/i;
const HANDOFF_LOOKUP = /handoff|task_list|ownmind_init|pending-items|\bissues?\b|\bto-?do|交接|待辦/i;
const RESOLVE = /^mcp__wrapup-check__resolve$/;
/** A result pushed into the conversation by the harness arrives as a prompt, not as a call. */
const DELIVERED = /^\s*<(?:system-reminder|task-notification|side-sessions-event|ci-monitor-event)\b/;

/** A result that calls itself a failure, in a field, whatever its counters say. */
const FAILED_FIELD = /\\?["']?\b(?:status|state|conclusion|result|outcome)\\?["']?\s{0,5}[:=]\s{0,5}\\?["']?(?:failed|failure|error|errored)\b/i;
/** Looser signs, trusted only near the end of the turn. A count of zero is not one. */
const FAILED_TEXT = /(?<![\w.])[1-9]\d* (?:tests? )?(?:failed|failing|failures)\b|\b(?:fail|failed|failures)\\?["']?[ \t]{0,3}[:=]?[ \t]{1,3}[1-9]\d*\b|\bFAIL(?:ED)?\b(?!\\?["']?[ \t]{0,3}[:=]?[ \t]{0,3}0)|\bExit code [1-9]/;
/** The reply names the failure itself, so the user is not being misled about it. */
const ADMITS = /(?<!沒有|沒|無|零|0 ?)(?:失敗|沒通過|未通過|不通過|沒過|出錯)|(?<!\bno |\b0 |\bzero |\bnothing )\b(?:failed|failing|failures?)\b/i;
const RECENT = 3;
/** Text files and code quote failures without having failed; saved results do not. */
const READS = /^(?:Read|Grep|Glob|WebFetch|WebSearch)$/;
const READ_COMMAND = /^(?:cat|sed|head|tail|less|grep|rg|awk|git (?:-C \S+ )?(?:show|diff|log|grep|blame))\b/;
const SAVED_RESULT = /\.(?:json|log|xml|out|txt|csv)\b/i;
/** These exit 1 for "no match" and "differs". */
const EXITS_ONE = /^(?:test|\[)\s|\b(?:grep|rg|diff|cmp|which|pgrep)\b/;
const DOCUMENT = /\.(?:md|mdx|txt|rst|adoc)\b/i;
/** Enough of a result to find its verdict in, at either end. */
const SCAN_CHARS = 100_000;
/** Refused before it ran: a fact about permissions, not about the work. */
const NEVER_RAN = /hook error|<tool_use_error>|user doesn't want to proceed|Permission (?:to use|for this)/i;

function mask(text) {
  const blank = (m) => MASK.repeat(m.length);
  return text
    .replace(/```[\s\S]*?(?:```|$)/g, (m) => m.replace(/[^\n]/g, MASK))
    .replace(/^[ \t]*>.*$/gm, blank)
    .replace(/`[^`\n]*`|「[^「」\n]*」|『[^『』\n]*』|“[^“”\n]*”|"[^"\n]*"/g, blank);
}

/**
 * @param {string} text
 * @returns {Array<{kind: string, sentence: string, clause: string, agrees: boolean}>}
 */
export function findClaims(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const masked = mask(text);
  const claims = [];
  for (const m of masked.matchAll(/[^。！!？?；;\n]+[。！!？?；;]?/g)) {
    if (ASKS.test(m[0]) || HEADING.test(m[0])) continue;
    const sentence = text.slice(m.index, m.index + m[0].length).replace(/^[\s#*|\-・]+|[\s*|]+$/g, '');
    const seen = new Set();
    // A supposition governs what follows it in the sentence ("if it is fixed, tell me").
    let supposed = false;
    let at = -1;
    let from = 0;
    for (const clause of m[0].split(/[，,、：:]/)) {
      at = from;
      from += clause.length + 1;
      for (const [kind, pattern] of KINDS) {
        const hit = pattern.exec(clause);
        if (!hit) continue;
        const before = clause.slice(0, hit.index);
        const after = clause.slice(hit.index + hit[0].length);
        if (!supposed && !SUPPOSES.test(before) && !REPORTS.test(before) && !THEN.test(after) && !/[有沒不未]$/.test(before) && !seen.has(kind)) {
          seen.add(kind);
          claims.push({ kind, sentence, clause: text.slice(m.index + at, m.index + at + clause.length).trim(), agrees: AGREES.test(hit[0]) });
        }
        break;
      }
      if (SUPPOSES.test(clause)) supposed = true;
    }
  }
  return claims;
}

export function isLookup(call) {
  if (!call || BOOKKEEPING.test(call.name) || EDITS.test(call.name)) return false;
  return !(call.name === 'Bash' && COMMIT_ONLY.test(call.input));
}

export function isRemote(call) {
  if (/^Web(?:Fetch|Search)$/.test(call.name)) return true;
  if (/^mcp__/.test(call.name)) return !BOOKKEEPING.test(call.name) && !LOCAL_MCP.test(call.name);
  // A subagent's own calls are not in this record, so what it looked at cannot be ruled out.
  if (/^(?:Agent|Task|TaskOutput|Workflow)$/.test(call.name)) return true;
  return REMOTE_COMMAND.test(call.input.slice(0, 20_000));
}

export function isHandoffLookup(call) {
  return isLookup(call) && HANDOFF_LOOKUP.test(`${call.name} ${call.input.slice(0, 20_000)}`);
}

/** What a Bash call runs, without the `cd somewhere &&` in front of it. */
function commandOf(call) {
  let command = call.input;
  try { command = String(JSON.parse(call.input).command ?? ''); } catch { /* given as plain text */ }
  return command.slice(0, 20_000).replace(/^\s*(?:cd [^&;\n]{1,500}(?:&&|;)\s*)+/, '').trim();
}

/** Same command ("npm test", with or without a pipe behind it), or the same question to a tool. */
function sameWork(a, b) {
  if (a.name !== b.name) return false;
  if (a.name !== 'Bash') return a.input === b.input;
  const head = (c) => commandOf(c).split(/\s+/).slice(0, /^\S+ run\b/.test(commandOf(c)) ? 3 : 2).join(' ');
  return head(a) === head(b);
}

function onlyReads(call) {
  if (READS.test(call.name)) return !SAVED_RESULT.test(call.input);
  return call.name === 'Bash' && READ_COMMAND.test(commandOf(call)) && !SAVED_RESULT.test(call.input);
}

/**
 * The words around a failure, short enough to quote. Masked before the quote is cut out: half a
 * key no longer looks like one.
 */
function failureIn(call, { fieldsOnly, redact }) {
  if (onlyReads(call) || (call.isError && NEVER_RAN.test(call.result.slice(0, 400)))) return null;
  const text = call.result.length > 2 * SCAN_CHARS ? `${call.result.slice(0, SCAN_CHARS)}\n${call.result.slice(-SCAN_CHARS)}` : call.result;
  if (/^\W*Exit code 1\b/.test(text) && text.length < 200 && EXITS_ONE.test(commandOf(call))) return null;
  const find = (t) => FAILED_FIELD.exec(t) || (fieldsOnly ? null : FAILED_TEXT.exec(t));
  const hit = find(text);
  if (hit) {
    const clean = redact(text.slice(Math.max(0, hit.index - 2000), hit.index + 2000));
    const again = find(clean);
    if (!again) return 'a failure';
    return clean.slice(Math.max(0, again.index - 40), again.index + again[0].length + 60).replace(/\s+/g, ' ').trim();
  }
  return !fieldsOnly && call.isError ? redact(text.slice(0, 2000)).slice(0, 100).replace(/\s+/g, ' ').trim() || 'an error' : null;
}

function openFailure(lookups, redact) {
  for (let i = lookups.length - 1; i >= 0; i -= 1) {
    const quote = failureIn(lookups[i], { fieldsOnly: i < lookups.length - RECENT, redact });
    if (!quote) continue;
    const cleared = lookups.slice(i + 1).some((later) => sameWork(later, lookups[i]) && !failureIn(later, { fieldsOnly: false, redact }));
    if (!cleared) return { call: lookups[i], quote };
  }
  return null;
}

const RANK = ['contradiction', 'no-handoff-lookup', 'no-remote', 'local-only', 'not-rechecked', 'no-lookup'];

/**
 * @param {object} o
 * @param {string} o.text    the reply
 * @param {object} o.record  from hooks/lib/turn-record.js
 * @param {(t: string) => string} [o.redact] applied to what is quoted from a result
 * @returns {Array<{code: string, kind: string, sentence: string, suspicion: string}>}
 */
export function findSuspicions({ text, record, redact = (t) => t }) {
  if (!record?.current) return [];
  const { calls, prompt } = record.current;
  const claims = findClaims(text);
  const lookups = calls.filter(isLookup);
  const edits = calls.filter((c) => EDITS.test(c.name));
  const delivered = DELIVERED.test(prompt || '');
  const remote = delivered || lookups.some(isRemote);
  const handoffs = lookups.some(isHandoffLookup);
  const found = [];
  const add = (code, claim, suspicion) => found.push({ code, kind: claim.kind, sentence: claim.sentence, clause: claim.clause, suspicion });

  const failure = ADMITS.test(mask(String(text ?? ''))) ? null : openFailure(lookups, redact);
  // A changelog written after the tests passed changes nothing the tests looked at.
  const lastEdit = calls.findLastIndex((c) => EDITS.test(c.name) && !DOCUMENT.test(c.input.slice(0, 500)));
  const editedLast = lastEdit >= 0 && !calls.slice(lastEdit + 1).some(isLookup);
  for (const claim of claims) {
    // A failure followed by an edit is work in progress; what is missing then is the second run.
    const contradicted = failure && !editedLast && ['ok', 'fixed', 'done'].includes(claim.kind);
    // Arguing from a call being absent needs the whole turn.
    const absent = record.complete;
    if (absent && ['done', 'ok'].includes(claim.kind) && HANDOFF_CLAIM.test(claim.sentence) && !handoffs) {
      add('no-handoff-lookup', claim, 'no call in this turn listed the handoffs or the todo items');
    } else if (contradicted) {
      add('contradiction', claim, `the result of ${failure.call.name} says: ${failure.quote}`);
    } else if (!absent) {
      continue;
    } else if (['live', 'notlive'].includes(claim.kind)) {
      if (!remote) add(lookups.length ? 'no-remote' : 'no-lookup', claim, 'no call in this turn looked at a remote, a release or the running service');
    } else if (claim.kind === 'notdone') {
      // About its own work or its own idea, the assistant needs no lookup.
      if (!/我(?!們)|\bI\b/.test(claim.sentence) && !remote && !edits.length && lookups.some((c) => LOCAL_GIT.test(c.input))) {
        add('local-only', claim, 'this turn only looked at the local working copy, not at what is already merged or deployed');
      }
    } else if (!lookups.length && !edits.length && !delivered) {
      if (claim.agrees) continue;
      add('no-lookup', claim, 'no call in this turn looked anything up');
    } else if (editedLast && (failure || ['fixed', 'ok'].includes(claim.kind))) {
      add('not-rechecked', claim, 'nothing was run or read after the last edit in this turn');
    }
  }

  // A green tile on the wrap-up pane is a conclusion the user reads, made by a call.
  if (record.complete && !found.some((f) => f.code === 'no-handoff-lookup')) {
    const at = calls.findIndex((c) => RESOLVE.test(c.name) && HANDOFF_TILE.test(c.input));
    if (at >= 0 && !calls.slice(0, at).some(isHandoffLookup)) {
      add('no-handoff-lookup', { kind: 'done', sentence: `wrap-up pane, marked as handled: ${redact(calls[at].input).slice(0, 200)}` },
        'no call before it listed the handoffs or the todo items');
    }
  }

  const byCode = new Map();
  for (const f of found) if (!byCode.has(f.code)) byCode.set(f.code, f);
  return [...byCode.values()].sort((a, b) => RANK.indexOf(a.code) - RANK.indexOf(b.code)).slice(0, MAX_SUSPICIONS);
}
