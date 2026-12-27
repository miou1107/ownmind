/**
 * What may not go into the public repository, told by comparison and by shape (v1.33.26).
 *
 * This repository is public. Two things decide whether a line may go there without asking a person:
 *
 *   - a LIST only the server knows: the keys of all accounts, the passwords of whoever is pushing, the
 *     names, computers and domains of the team. The server hands it out as salted digests; the
 *     computer cuts the text into words and compares digests. The text does not leave the computer
 *     and the list cannot be read there.
 *   - the SHAPE of a thing: a published key format, a phone number, an address.
 *
 * Both sides cut words with the functions in here, which is why they are in one file. Everything is
 * pure: no files, no network. Findings carry the value that was found, for whoever has to remember
 * it; nobody may print it.
 */

import { createHash, randomBytes } from 'node:crypto';
import { detectPrivacyLeak } from './privacy-detect.js';
import { SECRET_REGEXES } from './secret-detect.js';
import { PLACEHOLDER_MAIL_DOMAINS, PLACEHOLDER_USERS, SAMPLE_VALUES } from './public-check-samples.js';

export const LIST_VERSION = 1;

/** The order findings on one line are told in: the worst first. */
export const KINDS = [
  'account_key', 'stored_secret', 'key_format', 'person', 'machine', 'host', 'email', 'mobile',
  'national_id', 'public_ip', 'home_dir', 'google_file', 'private_term',
];

export const newSalt = () => randomBytes(16).toString('hex');

export const digest = (salt, word) => createHash('sha256').update(`${salt}\0${word}`, 'utf8').digest('hex').slice(0, 32);

// --- words ---

/** Ends a word whatever stands around it: white space, quotes, brackets, commas, and their Chinese forms. */
const PIECE = /[^\s'"`()[\]{}<>,;|\u2018-\u201f\u2026\u3000-\u303f\uff01-\uff0c\uff0e\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]+/g;

const LETTER = /[\p{L}\p{M}\p{N}]/u;
/** 0: a sign, 1: a letter or a digit, 2: Chinese, Japanese and the like, written without spaces. */
function sort(code) {
  if (code >= 0x2e80) return 2;
  if (code >= 0x80) return LETTER.test(String.fromCharCode(code)) ? 1 : 0;
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) ? 1 : 0;
}

/** How many steps a word may span, a step being a run of letters or one sign. */
const REACH = 24;
const LONGEST = 200;
/** Of a name that is compared as it is written; longer words are looked up anyway when they could be a password. */
const LONGEST_NAME = 9;

/** Where the runs of a piece begin, with its end as the last, and what sort each of them is. */
function runsOf(piece) {
  const at = [];
  const kind = [];
  let before = -1;
  for (let i = 0; i < piece.length; i += 1) {
    const k = sort(piece.charCodeAt(i));
    if (k === 0 || k !== before) { at.push(i); kind.push(k); }
    before = k;
  }
  at.push(piece.length);
  return { at, kind };
}

/**
 * Every stretch from one run to another inside a piece, so that `user:pa55!word@host` holds `pa55!word`.
 *
 * @param {string} piece
 * @param {(word: string, plain: boolean) => void} each `plain`: begins and ends with a letter or digit
 */
function eachWord(piece, each) {
  const { at, kind } = runsOf(piece);
  for (let i = 0; i < kind.length; i += 1) {
    for (let j = i; j < kind.length && j < i + REACH && kind[j] !== 2; j += 1) {
      const end = Math.min(at[j + 1], at[i] + LONGEST);
      each(piece.slice(at[i], end), kind[i] === 1 && kind[j] === 1);
      if (end < at[j + 1]) break;
    }
  }
}

/** As much of a word as eachWord finds again: one that is very long is known by its beginning. */
function findable(word) {
  const { at, kind } = runsOf(word);
  const han = kind.indexOf(2);
  return word.slice(0, Math.min(at[Math.min(REACH, han < 0 ? kind.length : han)], LONGEST));
}

const HAN = /[\u3400-\u9fff]+/g;

const kindsOfCharacters = (word) => [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9._-]/].filter((re) => re.test(word)).length;

/**
 * Could this word be somebody's password or key? A plain word (`postgres`), a number and a version
 * could not: comparing those would stop every push at the word `localhost` some day.
 */
export const looksStored = (word) => word.length >= 6 && word.length <= LONGEST
  && (word.length >= 8 || (/[A-Za-z]/.test(word) && /[^A-Za-z]/.test(word)))
  && (word.length >= 20 || kindsOfCharacters(word) >= 2);

/** In a longer note the words around the password are ordinary ones, so more is asked of a word. */
const standsOut = (word) => (word.length >= 10 && kindsOfCharacters(word) >= 3)
  || (word.length >= 16 && kindsOfCharacters(word) >= 2);

// --- the server's half ---

const MAIL_PROVIDERS = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com',
  'yahoo.com', 'yahoo.com.tw', 'icloud.com', 'me.com', 'mac.com', 'proton.me', 'protonmail.com', 'qq.com', '163.com', 'hey.com']);
const PLACEHOLDER_DOMAINS = new Set(['example.com', 'example.org', 'example.net', 'test.com', 'localhost']);

const COMMON_MACHINES = new Set(['macbook', 'macbook-pro', 'macbookpro', 'macbook-air', 'macbookair', 'macmini', 'mac-mini',
  'imac', 'mac', 'mac-studio', 'mac-pro', 'pc', 'notebook', 'home', 'server', 'localhost', 'ubuntu', 'debian', 'raspberrypi', 'desktop', 'laptop', 'computer', 'workstation',
  'homeserver', 'devcontainer', 'codespace', 'windows', 'development', 'production', 'staging']);
const COMMON_MAILBOXES = new Set(['admin', 'administrator', 'support', 'service', 'contact', 'hello', 'office', 'sales',
  'noreply', 'postmaster', 'webmaster', 'ownmind', 'tester', 'example', 'accounting', 'billing', 'data', 'design', 'finance', 'help',
  'info', 'mail', 'marketing', 'news', 'orders', 'product', 'project', 'travel']);
/** Accounts are called this too, and it is nobody's name. */
const NOT_A_NAME = new Set(['account', 'admin', 'administrator', 'bot', 'claude', 'codex', 'default', 'demo', 'desktop', 'dev', 'example',
  'guest', 'home', 'imac', 'iphone', 'laptop', 'linux', 'mac', 'macbook', 'machine', 'office', 'ownmind', 'phone', 'server', 'service',
  'staging', 'super', 'system', 'team', 'test', 'tester', 'testing', 'user', 'windows', 'work']);
/** Names that code and prose are full of as ordinary words. They count when written like the name. */
const EVERYDAY = new Set(['amber', 'april', 'august', 'autumn', 'baker', 'banks', 'bill', 'bishop', 'black', 'brook', 'brown',
  'carol', 'carter', 'case', 'cash', 'chance', 'chase', 'cherry', 'christian', 'clay', 'cliff', 'cook', 'crystal', 'dale', 'dawn',
  'dean', 'destiny', 'drew', 'earl', 'eden', 'faith', 'field', 'fisher', 'foster', 'gene', 'ginger', 'grace', 'grant',
  'gray', 'green', 'hall', 'harmony', 'hazel', 'heather', 'hill', 'holly', 'honor', 'hope', 'hunter', 'iris', 'jack', 'jade',
  'jasmine', 'jean', 'jewel', 'josh', 'june', 'junior', 'king', 'lane', 'lily', 'link', 'long', 'love', 'major', 'marsh', 'mark',
  'marks', 'mason', 'melody', 'mercy', 'miles', 'mills', 'nick', 'noble', 'olive', 'page', 'paige', 'park', 'parker', 'patience',
  'pearl', 'penny', 'piper', 'poppy', 'porter', 'price', 'prince', 'queen', 'reed', 'rich', 'river', 'robin', 'rock', 'rose',
  'ruby', 'sage', 'sandy', 'scout', 'serenity', 'shell', 'short', 'sierra', 'star', 'stone', 'storm', 'summer', 'sunny', 'swift',
  'tanner', 'trinity', 'tucker', 'victor', 'victory', 'violet', 'virginia', 'wade', 'walker', 'wall', 'ward', 'warren', 'wells',
  'west', 'white', 'will', 'willow', 'winter', 'wise', 'wood', 'woods', 'woody', 'young']);

/** `mind.acme.example` belongs to `acme.example`; `www.acme.com.tw` to `acme.com.tw`. */
function domainOf(host) {
  const labels = String(host || '').toLowerCase().replace(/\.$/, '').split('.');
  if (labels.length < 2 || labels.some((l) => !/^[a-z0-9-]+$/.test(l)) || /^\d+$/.test(labels.at(-1))) return null;
  const underCountry = labels.length > 2 && labels.at(-1).length === 2 && /^(?:com|co|org|net|gov|edu|idv|ac|or|ne)$/.test(labels.at(-2));
  const domain = labels.slice(underCountry ? -3 : -2).join('.');
  return MAIL_PROVIDERS.has(domain) || PLACEHOLDER_DOMAINS.has(domain) ? null : domain;
}

/** What one computer is called: as it gives its name, and as a prompt shows it, without what the network puts behind it. */
function computerNames(name) {
  const given = String(name || '').toLowerCase();
  const [short] = given.split('.');
  if (given.length < 8 || COMMON_MACHINES.has(short.replace(/[-_ ]?\(?\d{1,2}\)?$/, ''))) return [];
  // `Notebook.local` without its ending is an ordinary word.
  return short.length >= 8 && /[^a-z]/.test(short) ? [given, short] : [given];
}

/** What of a stored value is compared. */
export function storedWords(value) {
  const text = String(value ?? '').trim();
  const pieces = text.match(PIECE) || [];
  // Chinese stands right in front of a password, without a space.
  const parts = pieces.flatMap((p) => p.split(/[:=@/&?\u2e80-\uffff]+/));
  const words = /\s/.test(text)
    ? [...pieces.filter((p) => !p.includes('://')), ...parts].map((w) => w.replace(/[.!?:]+$/, '')).filter(standsOut)
    : [...pieces, ...parts.filter((p) => p.length >= 8)];
  return [...new Set(words.map(findable).filter(looksStored))];
}

/** The words of a name and their parts: `Zora-Quill` is also Zora and Quill, and a name in two scripts is two. */
function nameWords({ name, email }) {
  const wordsOf = (text) => (text.match(PIECE) || []).flatMap((piece) => {
    const { at, kind } = runsOf(piece);
    return [piece, ...kind.flatMap((k, i) => (k === 0 ? [] : [piece.slice(at[i], at[i + 1])]))];
  });
  // Written in lower case, so a short or everyday word cannot be told from the ordinary one.
  const mailbox = wordsOf(String(email || '').split('@')[0].toLowerCase())
    .filter((w) => w.length >= 4 && !COMMON_MAILBOXES.has(w) && !EVERYDAY.has(w));
  return [...wordsOf(String(name || '')), ...mailbox].filter((w) => /\p{L}/u.test(w) && !NOT_A_NAME.has(w.toLowerCase()));
}

/**
 * The answer of `GET /api/public-check/list`.
 *
 * @param {{ accounts: Array<{ name: string, email: string, api_key: string }>, storedValues: Array<string|null>,
 *   machines: string[], ownHost?: string|null, salt?: string }} known `storedValues` are the caller's own;
 *   null is one that could not be read
 */
export function buildList({ accounts, storedValues, machines, ownHost = null, salt = newSalt() }) {
  const digests = (words) => [...new Set(words.filter(Boolean))].map((w) => digest(salt, w));
  const people = accounts.flatMap(nameWords);
  const isHan = (w) => /^[\u3400-\u9fff]{2,4}$/.test(w);
  const latin = people.filter((w) => sort(w.charCodeAt(0)) !== 2);
  const asWritten = (w) => w.length === 3 || EVERYDAY.has(w.toLowerCase());
  const han = people.filter(isHan);
  const stored = storedValues.map(storedWords);
  return {
    version: LIST_VERSION,
    salt,
    exact: {
      account_key: digests(accounts.map((a) => a.api_key).filter(looksStored)),
      stored_secret: digests(stored.flat()),
      person: digests([...latin.filter(asWritten), ...han]),
    },
    folded: {
      person: digests(latin.filter((w) => w.length > 3 && !asWritten(w)).map((w) => w.toLowerCase())),
      machine: digests(machines.flatMap(computerNames)),
      host: digests([ownHost, ...accounts.map((a) => String(a.email || '').split('@')[1])].map(domainOf)),
    },
    han: [...new Set(han.map((w) => w.length))].sort(),
    // Told to whoever runs the check by hand: what is too plain to compare is not guarded by it.
    not_compared: stored.filter((words) => words.length === 0).length,
  };
}

// --- shapes ---

const UP = '01234567890123456789';
const DOWN = '98765432109876543210';
const LETTERS = 'abcdefghijklmnopqrstuvwxyz';

/** Counts up or down, or hardly changes: nobody's number. */
const madeUpNumber = (digits) => new Set(digits).size <= 3 || UP.includes(digits) || DOWN.includes(digits);

const samples = new Set(SAMPLE_VALUES);
function madeUpToken(value) {
  if (samples.has(value) || /example|sample|dummy|fake|x{4}|\.{3}|\u2026/i.test(value)) return true;
  const plain = value.toLowerCase().replace(/\s/g, '');
  for (let i = 0; i + 8 <= plain.length; i += 1) {
    const eight = plain.slice(i, i + 8);
    if (LETTERS.includes(eight) || UP.includes(eight) || DOWN.includes(eight) || new Set(eight).size === 1) return true;
  }
  return false;
}

const RESERVED_TLD = /(?:^|\.)(?:example|test|invalid|localhost|local|internal)$/;
const EXAMPLE_DOMAIN = /(?:^|\.)example\.(?:com|org|net)$/;
const NOBODYS_MAILBOX = /^(?:(?:git|noreply|no-reply|donotreply|do-not-reply)(?:$|[-_.])|(?:user(?:name)?|you|your[-_.]?name|name)$)/i;
function madeUpAddress(address) {
  const [mailbox, host] = [address.slice(0, address.lastIndexOf('@')), address.slice(address.lastIndexOf('@') + 1).toLowerCase()];
  return samples.has(address) || NOBODYS_MAILBOX.test(mailbox) || RESERVED_TLD.test(host) || EXAMPLE_DOMAIN.test(host)
    // A letter for a name, and `logo@2x.png`.
    || /^(?:[a-z]\.[a-z]{2,3}|\d(?:\.\d)?x\.[a-z]+)$/.test(host) || PLACEHOLDER_MAIL_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
}

/** `https://user:token@github.com`: what stands in front of the @ signs in there. Whether it is a password is another rule's question. */
const signsIn = ({ input, index }) => /:\/\/[^\s/?#@]*$/.test(input.slice(Math.max(0, index - 200), index));

/** Private, local, set aside for documents, or a name server everybody knows. */
function nobodysAddress(ip) {
  const [a, b, c, d] = ip.split('.').map(Number);
  if ([a, b, c, d].some((n) => n > 255) || /(?:^|\.)0\d/.test(ip)) return true;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if ((a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)) return true;
  if ((a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19))) return true;
  if ((a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)) return true;
  // A browser's version (126.0.0.0), and 1.2.3.4.
  if ((b === 0 && c === 0 && d === 0) || (b === a + 1 && c === b + 1 && d === c + 1)) return true;
  return ['8.8.8.8', '8.8.4.4', '1.1.1.1', '1.0.0.1', '9.9.9.9', '168.95.1.1'].includes(ip);
}

/**
 * `scheme://name:THIS@host`. A plain word is a placeholder, and so are `${VAR}`, `<password>` and `***`;
 * a password for a host that cannot exist is an example.
 */
const realUrlPassword = (value, [, , host]) => looksStored(value) && !madeUpToken(value)
  && !/^[$%{<*]|[$%{<]\{?\w+[}>%]|^(?:pass|password|passwd|pw|pwd|secret|token|key)[-_\d]*$/i.test(value)
  && !/(?:^|\.)(?:example|test|invalid|example\.(?:com|org|net))$|^(?:host|hostname|server)$/i.test(host);

const users = new Set(PLACEHOLDER_USERS);
const nobodysFolder = (name) => users.has(name.toLowerCase()) || /^(?:.|x+|\.+|\u2026|user[-_]?\d*|your[-_]?(?:user[-_]?)?name|member-?\d*|runner~\d|\.ownmind)$/i.test(name);

const all = (re) => new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
/** A file about task cards has `sk-` in its name too. The n of a \\n and the D of a %3D are not part of a word. */
const notInAWord = (re) => (re.source.startsWith('sk-') ? new RegExp(`(?:(?<![A-Za-z0-9])|(?<=\\\\[nrtbfv]|%[0-9A-Fa-f]{2}))${re.source}`, re.flags) : re);
const formats = SECRET_REGEXES
  // Keys were once called by names like this. They are ids now, and the phrase is in the documents.
  .filter(({ name }) => name !== 'ownmind_predefined_key')
  .map(({ pattern, confirm }) => ({ kind: 'key_format', re: all(notInAWord(pattern)), real: (v) => (!confirm || confirm(v)) && !madeUpToken(v) }));

const SHAPES = [
  ...formats,
  // Formats the memory check leaves alone, which would be somebody's key in a public file all the same.
  { kind: 'key_format', re: /\bnpm_[A-Za-z0-9]{36}\b|\bASIA[A-Z0-9]{16}(?![A-Z0-9])/g, real: (v) => !madeUpToken(v) },
  { kind: 'key_format', re: /(?:hooks\.slack\.com\/services|discord(?:app)?\.com\/api\/webhooks)\/([A-Za-z0-9_/-]{20,})/gi, real: (v) => !madeUpToken(v) },
  { kind: 'key_format', re: /(?<![A-Za-z0-9+.-])[a-z][a-z0-9+.-]{0,30}:\/\/[^\s:/@'"`<>]{0,100}:([^\s/'"`]{1,200})@([A-Za-z0-9.-]*)/gi, real: realUrlPassword },
  // No mailbox is longer than 64. Without an end to it, a long line of data is read to its end once for every character.
  { kind: 'email', re: /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, real: (v, m) => !madeUpAddress(v) && !signsIn(m) },
  {
    kind: 'mobile',
    // Not out of the middle of a hash. The n of a \n written in a string is not part of the number after it.
    re: /(?:(?<![A-Za-z0-9.])|(?<=\\[nrtbfv]))(?:\+?886[- ]?9\d{2}|09\d{2})[- ]?\d{3}[- ]?\d{3}(?![A-Za-z0-9])/g,
    real: (v) => !madeUpNumber(v.replace(/\D/g, '').slice(-8)),
  },
  { kind: 'public_ip', re: /(?<![\w.-])\d{1,3}(?:\.\d{1,3}){3}(?![\w-]|\.\d)/g, real: (v) => !samples.has(v) && !nobodysAddress(v) },
  { kind: 'home_dir', re: /(?:(?<![\w.~-])\/(?:Users|home)\/|\b[A-Za-z]:\\{1,2}Users\\{1,2})([\p{L}\p{N}._~-]*[\p{L}\p{N}~])/gu, real: (v) => !nobodysFolder(v) },
  { kind: 'google_file', re: /(?:docs|drive|script)\.google\.com\/[^\s"'`<>)]*?([A-Za-z0-9_-]{25,})/g, real: () => true },
];

function shapesIn(text) {
  const found = [];
  for (const { kind, re, real } of SHAPES) {
    for (const m of text.matchAll(re)) {
      const value = m[1] ?? m[0];
      if (real(value, m)) found.push([kind, value]);
    }
  }
  for (const [id] of text.matchAll(/\b[A-Z][12]\d{8}\b/g)) {
    if (!madeUpNumber(id.slice(1)) && detectPrivacyLeak(id).matches.some((m) => m.type === 'tw_id')) found.push(['national_id', id]);
  }
  return found;
}

/**
 * Latin words are found whole and in any case, so a short name like "Al" does not fire inside "also";
 * a word in another script is found anywhere. The n of a \n written in a string is not part of the
 * word after it.
 */
function termsIn(terms) {
  const escape = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const tests = terms.map((term) => (/^[\x20-\x7e]+$/.test(term)
    ? new RegExp(`(^|[^A-Za-z0-9_]|\\\\[nrtbfv])${escape(term)}($|[^A-Za-z0-9_])`, 'i')
    : { test: (text) => text.toLowerCase().includes(term.toLowerCase()) }));
  return (text) => terms.filter((_, i) => tests[i].test(text)).map((term) => ['private_term', term]);
}

// --- the computer's half ---

/**
 * @param {object} answer what the server sent
 * @param {{ publicWords?: string[] }} [opts] names that are in this repository on purpose
 */
export function prepareList(answer, { publicWords = [] } = {}) {
  if (!answer || typeof answer.salt !== 'string' || !answer.exact || !answer.folded || !Array.isArray(answer.han)) {
    throw new Error('this is not the list');
  }
  if (answer.version !== LIST_VERSION) throw new Error(`the list has version ${answer.version}, this reads ${LIST_VERSION}`);
  const { salt } = answer;
  const known = new Set(publicWords.flatMap((w) => [digest(salt, w), digest(salt, w.toLowerCase())]));
  const table = (group) => new Map(Object.entries(group).flatMap(([kind, all]) => all.filter((d) => !known.has(d)).map((d) => [d, kind])));
  return { salt, exact: table(answer.exact), folded: table(answer.folded), han: answer.han };
}

/** @returns {Array<[kind: string, value: string]>} */
function compare(piece, list) {
  const found = [];
  const look = (table, word, value) => {
    const kind = table.get(digest(list.salt, word));
    if (kind) found.push([kind, value]);
  };
  eachWord(piece, (word, plain) => {
    if (looksStored(word) || (plain && word.length >= 3 && word.length <= LONGEST_NAME)) look(list.exact, word, word);
    if (plain && word.length > 3) look(list.folded, word.toLowerCase(), word.toLowerCase());
  });
  for (const [run] of piece.matchAll(HAN)) {
    for (const n of list.han) for (let i = 0; i + n <= run.length; i += 1) look(list.exact, run.slice(i, i + n), run.slice(i, i + n));
  }
  return found;
}

/** Pieces repeat all the time; what was found in one is kept until there are too many. */
const KEPT = 200_000;

/**
 * @param {Array<{ file: string, line: number, text: string }>} lines
 * @param {{ list?: object|null, terms?: string[] }} [opts] `terms`: ~/.ownmind/privacy-terms.txt
 * @returns {Array<{ kind: string, value: string, file: string, line: number }>} one per kind and value on a line
 */
export function checkLines(lines, { list = null, terms = [] } = {}) {
  const findings = [];
  const privateTerms = termsIn(terms);
  const seen = new Map();
  const inPiece = (piece) => {
    let found = seen.get(piece);
    if (!found) {
      if (seen.size >= KEPT) seen.clear();
      found = compare(piece, list);
      seen.set(piece, found);
    }
    return found;
  };
  for (const at of lines) {
    const here = new Map();
    const note = ([kind, value]) => here.set(`${kind}\0${value}`, { ...at, kind, value });
    if (list) for (const [piece] of at.text.matchAll(PIECE)) inPiece(piece).forEach(note);
    shapesIn(at.text).forEach(note);
    privateTerms(at.text).forEach(note);
    if (!here.size) continue;
    const order = ({ kind }) => KINDS.indexOf(kind);
    const found = [...here.values()];
    // A password with a sign in it is on the list whole and in parts. One finding is enough.
    const isPart = (f) => found.some((o) => o.kind === f.kind && o.value.length > f.value.length && o.value.includes(f.value));
    for (const { text, ...finding } of found.filter((f) => !isPart(f)).sort((a, b) => order(a) - order(b))) findings.push(finding);
  }
  return findings;
}
