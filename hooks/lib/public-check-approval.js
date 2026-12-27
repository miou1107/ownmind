/**
 * Letting something through that the check stopped (v1.33.26). Only a person can.
 *
 * What was stopped becomes a question with an id. It is answered in a terminal, by whoever sits
 * there, or in Claude Code by what a person typed after the question was asked: the hook in front of
 * every command reads that in the transcript, as the gate for releases does, and puts a mark on the
 * question. The AI can run the command that lets things through, but without the mark it does nothing.
 *
 * What is let through is remembered as a keyed digest of the content, so the content itself is written
 * down nowhere, and neither the line it stands on nor the name of the file matters.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensureKey } from './gate-receipt.js';
import { lastTyped } from './typed-release.js';

// --- the words ---

/** One word after another with nothing in between: 可以推上去了, 沒關係可以公開. */
const MAY = '(?:可以|同意|放行|公開|公开|確定|确定|確認|确认|沒有?問題|没有?问题|沒關係|没关系)上?[的了啊喔哦吧啦]?';
const SEND = '[推送貼贴](?:上去|出去|上|出)?[了吧啊啦]?';
const YES = [
  new RegExp(`^(?:嗯+[\\s，,。.]*)?(?:ok(?:ay)?的?|(?:ok(?:ay)?)?(?:(?:${MAY}|${SEND})+|好[的啊喔哦吧]?|行|[對对][的啊]?|是的?))(?=$|[\\s\\p{P}~])`, 'iu'),
  /^(?:yes|yep|yeah|y|ok(?:ay)?|sure|fine|(?:that|it)(?:['’]s| is) (?:fine|ok(?:ay)?)|はい|大丈夫(?:です)?|どうぞ)(?=$|[\s\p{P}~])/iu,
  // These begin many another sentence, so they have to be the whole of this one.
  /^(?:go(?:\s*go)*(?: ahead)?|allow(?:ed)?(?: it)?|approved?|confirmed?|agreed|let it (?:through|go))(?=\s*(?:$|[\p{P}~]))/iu,
];
/** After the yes there may be a reason. There may not be a condition, a doubt or something to do first. */
const DOUBT = /[不別别勿但等先沒没嗎吗呢啥哪怎誰谁為为刪删改修遮換换除?？]|只(?!是)|拿掉|可是|如果|要是|[記记]得|什麼|什么|幫我|帮我|(?:^|\W)(?:no|not|don't|but|wait|stop|why|what|which|who|remove|change|fix|mask|hide|replace|rewrite|delete|instead|first|if|once|when|after|until|only(?! an? )|unless|except)(?:$|\W)/i;
const LONGEST = 60;

/** Is this, whole, a person saying yes? Anything unclear is not, and costs one more question. */
export function saysYes(text) {
  // A Chinese keyboard also writes letters at full width.
  const said = String(text ?? '').normalize('NFKC').trim();
  if (!said || said.length > LONGEST) return false;
  const [yes] = YES.map((re) => said.match(re)?.[0]).filter(Boolean);
  return yes !== undefined && !DOUBT.test(said.slice(yes.length));
}

/**
 * Has a person said yes in this conversation, as the last thing they typed and after the question?
 * @returns {string|null} which message it was
 */
export function personSaidYes({ transcriptPath, askedAt, now = Date.now() }) {
  if (!transcriptPath) return null;
  try {
    const typed = lastTyped(transcriptPath, now);
    return typed && typed.at > askedAt && saysYes(typed.text) ? typed.message : null;
  } catch {
    return null;
  }
}

// --- the questions, and what was let through ---

const DAY = 24 * 60 * 60 * 1000;
/** Between the hook seeing the yes and the command it lets run. */
const MARK_IS_GOOD_FOR = 10 * 60 * 1000;
const ID = /^[0-9a-f]{8}$/;

/** @param {string} stateDir `~/.ownmind/state`, where the key of the gate is kept too */
export function approvalsIn(stateDir) {
  const dir = path.join(stateDir, 'public-check');
  ensureKey(stateDir);
  const key = fs.readFileSync(path.join(stateDir, 'gate.key'), 'utf8');
  const mac = (...parts) => createHmac('sha256', key).update(['ownmind-public-check', ...parts].join('\0')).digest('hex');
  const macOf = ({ kind, value }) => mac('finding', kind, String(value));

  const read = (name) => { try { return JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { return null; } };
  /** Whole or not at all: written beside the file, then put in its place. */
  const write = (name, content) => {
    fs.mkdirSync(dir, { recursive: true });
    const draft = path.join(dir, `${name}.${process.pid}.tmp`);
    fs.writeFileSync(draft, JSON.stringify(content), { mode: 0o600 });
    fs.renameSync(draft, path.join(dir, name));
  };
  const question = (id) => (ID.test(String(id)) ? read(`question-${id}.json`) : null);

  return {
    allowed: (finding) => Object.hasOwn(read('allowed.json') ?? {}, macOf(finding)),

    /** Writes the question down and says its id. The same findings are the same question for a day. */
    ask(findings, now = Date.now()) {
      const macs = [...new Set(findings.map(macOf))].sort();
      const id = mac('question', ...macs).slice(0, 8);
      if (!(now - question(id)?.askedAt < DAY)) {
        const places = findings.map(({ kind, what, file, line, commit }) => ({ kind, what, file, line, commit }));
        write(`question-${id}.json`, { askedAt: now, macs, places });
      }
      return id;
    },

    question,

    /**
     * For the hook, once it has seen a person say yes. One yes answers one question: with two of them
     * open, the second needs an answer of its own.
     * @param {{ message?: string, at?: number }} [opts] `message`: which message said it
     * @returns {boolean} false when that message has answered another question already
     */
    confirm(id, { message, at = Date.now() } = {}) {
      const asked = question(id);
      const last = read('last-yes.json');
      if (!asked || (message && last?.message === message && last.id !== id)) return false;
      if (message) write('last-yes.json', { message, id });
      write(`question-${id}.json`, { ...asked, yes: { at, mac: mac('yes', id, String(at)) } });
      return true;
    },

    /** @returns {{ count: number }|{ refused: 'unknown'|'not-confirmed' }} */
    allow(id, { atTerminal = false, now = Date.now() } = {}) {
      const asked = question(id);
      if (!Array.isArray(asked?.macs)) return { refused: 'unknown' };
      if (!atTerminal) {
        const { at, mac: given } = asked.yes ?? {};
        const right = Buffer.from(mac('yes', id, String(at)));
        const good = Number.isFinite(at) && now - at < MARK_IS_GOOD_FOR && Buffer.byteLength(String(given)) === right.length
          && timingSafeEqual(Buffer.from(String(given)), right);
        if (!good) return { refused: 'not-confirmed' };
      }
      const today = new Date(now).toISOString().slice(0, 10);
      write('allowed.json', { ...read('allowed.json'), ...Object.fromEntries(asked.macs.map((m) => [m, today])) });
      fs.rmSync(path.join(dir, `question-${id}.json`), { force: true });
      return { count: asked.macs.length };
    },
  };
}
