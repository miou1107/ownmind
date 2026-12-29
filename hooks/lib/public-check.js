/**
 * The check in front of the public repository, as one function (v1.33.26).
 *
 * Text comes in as pieces, from a push or from a post with `gh`. It is compared with what may not be
 * public (shared/public-check.js), then what is left is read by the AI on this computer
 * (public-check-reader.js), and what a person has let through before is taken out
 * (public-check-approval.js). Whatever could not be done is told like a finding: a check that did not
 * happen may not look like one that found nothing.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KINDS, checkLines, prepareList } from '../../shared/public-check.js';
import { askLocalAi } from './ask-local-ai.js';
import { readJudgeConfig } from './judge-config.js';
import { approvalsIn } from './public-check-approval.js';
import { WAIT_MS, memoryIn, promptFor, readAll, sectionsOf } from './public-check-reader.js';

const LIST_WAIT_MS = 15_000;
/** The files that let something through, and what a line looks like that does. The rest are remarks. */
const LETS_THROUGH = new Map([
  ['shared/public-check-samples.js', /^(?!\s*(?:\/\/|\/?\*)).*['"`]/],
  ['.github/public-names.txt', /^\s*[^#\s]/],
  ['.github/CODEOWNERS', /^\s*[^#\s]/],
]);

// --- what is known ---

/** The lines of a list somebody keeps by hand, one word or name each. `#` starts a remark. */
function linesOf(file) {
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.replace(/#.*/, '').trim()).filter((l) => l.length >= 2);
  } catch {
    return [];
  }
}

/** Words this computer's owner keeps to themselves. */
export const readTerms = (file = path.join(os.homedir(), '.ownmind', 'privacy-terms.txt')) => linesOf(file);

const GITHUB = new URL('../../.github/', import.meta.url);

/** Names that are in this repository on purpose: the owner's, and the GitHub accounts that answer for it. */
export function publicWords(folder = GITHUB) {
  const accounts = linesOf(new URL('CODEOWNERS', folder)).flatMap((l) => [...l.matchAll(/@([A-Za-z0-9-]+)/g)].map(([, name]) => name));
  return [...linesOf(new URL('public-names.txt', folder)), ...accounts, ...accounts.flatMap((a) => a.split('-')).filter((w) => w.length >= 3)];
}

/**
 * @returns {Promise<{ list?: object, none?: string, unavailable?: string }>} `none`: this account has no
 *   list to get. `unavailable`: there is one, and it could not be had. Both with the reason.
 */
export async function fetchList({ apiUrl, apiKey, fetchImpl = fetch }) {
  // Without an account OwnMind does nothing on a computer, so this is a file that could not be read just now.
  if (!apiUrl || !apiKey) return { unavailable: 'this computer is not signed in to OwnMind' };
  try {
    const res = await fetchImpl(`${apiUrl.replace(/\/+$/, '')}/api/public-check/list`, {
      headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(LIST_WAIT_MS),
    });
    if (res.status === 403) return { none: 'only admins get the list of what may not be public' };
    if (res.status === 404) return { none: 'the OwnMind server has no list of what may not be public; it may need an update' };
    if (!res.ok) return { unavailable: `the OwnMind server answered ${res.status}` };
    const answer = await res.json();
    prepareList(answer);
    return { list: answer };
  } catch (err) {
    return { unavailable: `the list of what may not be public could not be had: ${err?.cause?.code || err?.message || err}` };
  }
}

// --- the check ---

/** The kinds a person has to answer for, because nobody else could look. */
export const NOT_CHECKED = ['not_text', 'samples_changed', 'unreadable', 'unread', 'list_unavailable'];
const ORDER = [...KINDS, 'reading', ...NOT_CHECKED];

function askTheAiHere(names) {
  const { cli, model } = readJudgeConfig();
  const system = promptFor(names);
  const ask = (prompt) => askLocalAi({ system, prompt, cli, ...(model && { model }), timeoutMs: WAIT_MS, who: 'the AI' });
  return { ask, reader: [cli, model, system].join('\n') };
}

/**
 * @typedef {{ lines: Array<{ file: string, line: number, text: string, commit?: string }>, problems?: Array<object>,
 *   gone?: Set<string>, compare?: boolean, read?: boolean }} Piece
 *
 * @param {object} opts
 * @param {Piece[]} opts.pieces
 * @param {string} opts.stateDir
 * @param {{ apiUrl: string, apiKey: string }} opts.credentials
 * @param {boolean} [opts.listRequired] false: an account that gets no list is somebody from outside, who
 *   reports a problem here. Their text is looked at for shapes, and no AI of theirs is spent on it
 * @param {(done: number, all: number) => void} [opts.onPart]
 * @returns {Promise<{ stopped: Array<object>, id: string|null, lines: number, notCompared: number }>}
 */
export async function checkPublic({
  pieces, stateDir, credentials, listRequired = true, fetchImpl, askAi, terms = readTerms(), onPart,
}) {
  const compared = pieces.filter((p) => p.compare !== false).flatMap((p) => p.lines);
  const wholeText = () => pieces.flatMap((p) => p.lines.map((l) => l.text)).join('\n');
  const answer = await fetchList({ ...credentials, ...(fetchImpl && { fetchImpl }) });
  const names = publicWords();
  const list = answer.list ? prepareList(answer.list, { publicWords: names }) : null;

  const fromOutside = Boolean(answer.none) && !listRequired;

  const findings = pieces.flatMap((p) => p.problems ?? []);
  if (!list && !fromOutside) {
    findings.push({ kind: 'list_unavailable', value: wholeText(), file: '', line: 0, reason: answer.unavailable ?? answer.none });
  }
  findings.push(...checkLines(compared, { list, terms }));
  // Not the whole version: what is in the list already has been asked about.
  for (const l of pieces.filter((p) => p.compare !== false && p.read !== false).flatMap((p) => p.lines)) {
    const { text, ...place } = l;
    if (LETS_THROUGH.get(l.file)?.test(text)) findings.push({ kind: 'samples_changed', value: text.trim(), ...place });
  }

  const approvals = approvalsIn(stateDir);
  if (!fromOutside) {
    // What was just found stays on this computer, until a person has said that it may be public.
    const place = (l) => `${l.commit ?? ''}\0${l.file}\0${l.line}`;
    const found = new Set(findings.filter((f) => !approvals.allowed(f)).map(place));
    const sections = pieces.filter((p) => p.read !== false)
      .flatMap((p) => sectionsOf(p.lines.filter((l) => !found.has(place(l))), { gone: p.gone }));
    const here = askAi ? { ask: askAi, reader: 'given' } : askTheAiHere(names);
    const read = await readAll({ sections, ask: here.ask, memory: memoryIn(path.join(stateDir, 'public-check'), here.reader), onPart });
    // Commits that are read again for a version are public already, and cannot be changed any more.
    const published = new Set(pieces.filter((p) => p.compare === false).flatMap((p) => p.lines.map((l) => l.commit)));
    findings.push(...read.findings.map((f) => (published.has(f.commit) ? { ...f, published: true } : f)), ...read.unread.map(({ text, name, line, reason }) => ({ kind: 'unread', value: text, file: name, line, reason })));
  }

  // Every place, because each of them has to be changed. The whole version does not repeat what its commits told.
  const thing = (f) => `${f.kind}\0${f.value}\0${f.file}`;
  const inCommits = new Set(findings.filter((f) => f.commit).map(thing));
  const told = new Set();
  const stopped = findings.filter((f) => {
    const place = `${thing(f)}\0${f.commit ?? ''}\0${f.line}`;
    if (told.has(place) || (!f.commit && inCommits.has(thing(f))) || approvals.allowed(f)) return false;
    told.add(place);
    return true;
  }).sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
  return {
    stopped,
    id: stopped.length ? approvals.ask(stopped) : null,
    lines: pieces.reduce((n, p) => n + p.lines.length, 0),
    notCompared: answer.list?.not_compared ?? 0,
  };
}
