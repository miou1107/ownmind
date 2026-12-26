#!/usr/bin/env node
/**
 * scripts/privacy-scan.js — stop a commit that would publish someone's private data.
 *
 * This repository is public. Tests, examples, fixtures, CHANGELOG entries and commit messages
 * must use invented names (member-N, example-*). The script reads the lines a commit adds and
 * fails on:
 *   - any term listed in ~/.ownmind/privacy-terms.txt (one per line, `#` starts a comment).
 *     The list lives outside the repository on purpose: it is the private data.
 *   - any e-mail address outside the placeholder domains below.
 *
 * It prints the file and line of each hit and which rule matched, never the matched text, so
 * running it in a shared terminal or a CI log does not leak what it found.
 *
 * Usage:
 *   node scripts/privacy-scan.js                    # lines added in the staged diff
 *   node scripts/privacy-scan.js --since <ref>      # lines added by the commits after <ref>
 *   node scripts/privacy-scan.js --message <file>   # a commit message file
 * Exit code 0 when what was asked for was read and nothing matched. 1 when anything matched, and
 * when nothing was read: "0 lines checked, nothing found" used to be a pass, which is what a
 * run after the commit, or before the `git add`, always got. 2 for a wrong call.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ALLOWED_EMAIL_DOMAINS = [
  /(^|\.)example\.(com|org|net)$/i,
  /\.example$/i,
  /(^|\.)users\.noreply\.github\.com$/i,
  /^anthropic\.com$/i,
  /^localhost$/i,
];
const EMAIL = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/g;

export function readTerms(file = path.join(os.homedir(), '.ownmind', 'privacy-terms.txt')) {
  try {
    return fs.readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.replace(/#.*/, '').trim())
      .filter((l) => l.length >= 2);
  } catch {
    return [];
  }
}

/**
 * @param {Array<{ file: string, line: number, text: string }>} lines
 * @param {string[]} terms
 * @returns {Array<{ file: string, line: number, rule: string }>}
 */
export function scanLines(lines, terms) {
  // Latin terms match as whole words, so a short name like "Al" does not fire inside "also";
  // terms with any other script (names in Chinese or Japanese) match anywhere. The n of a \n
  // written in a string is not part of the word after it.
  const escape = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matchers = terms.map((term) => (/^[\x20-\x7e]+$/.test(term)
    ? new RegExp(`(^|[^A-Za-z0-9_]|\\\\[nrtbfv])${escape(term)}($|[^A-Za-z0-9_])`, 'i')
    : { test: (text) => text.toLowerCase().includes(term.toLowerCase()) }));
  const hits = [];
  for (const l of lines) {
    matchers.forEach((m, i) => {
      if (m.test(l.text)) hits.push({ file: l.file, line: l.line, rule: `privacy-terms.txt entry ${i + 1}` });
    });
    for (const m of l.text.matchAll(EMAIL)) {
      const domain = m[1];
      if (!ALLOWED_EMAIL_DOMAINS.some((re) => re.test(domain))) {
        hits.push({ file: l.file, line: l.line, rule: 'e-mail address outside the placeholder domains' });
      }
    }
  }
  return hits;
}

/** Added lines of a unified diff produced with -U0, with the new file's line numbers. */
export function addedLines(diff) {
  const out = [];
  let file = null;
  let next = 0;
  let prev = '';
  for (const raw of diff.split('\n')) {
    // A file header is "--- a/x" followed by "+++ b/x". An added line whose text starts with
    // "++ " also begins with "+++ ", so only the line right after a "--- " counts as a header.
    const isHeader = raw.startsWith('+++ ') && prev.startsWith('--- ');
    prev = raw;
    if (isHeader) {
      file = raw.slice(4).replace(/^b\//, '');
      continue;
    }
    const hunk = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) { next = Number(hunk[1]); continue; }
    if (raw.startsWith('+') && file && file !== '/dev/null') {
      out.push({ file, line: next, text: raw.slice(1) });
      next += 1;
    }
  }
  return out;
}

/**
 * What git itself says a change adds: how many lines of text, and which files are not text.
 * Read apart from the diff, so the scan can tell "nothing to read" from "could not read it".
 * @param {string} numstat - `git diff --numstat -z`
 */
export function countAdded(numstat) {
  const parts = numstat.split('\0');
  let lines = 0;
  const notText = [];
  for (let i = 0; i < parts.length; i += 1) {
    const m = parts[i].match(/^(\d+|-)\t(\d+|-)\t([\s\S]*)$/);
    if (!m) continue;
    // A renamed file leaves its name empty here and gives the old and the new one after it.
    const name = m[3] === '' ? parts[i += 2] : m[3];
    if (m[1] === '-') notText.push(name);
    else lines += Number(m[1]);
  }
  return { lines, notText };
}

/**
 * The files whose content a change leaves alone: only the name or the mode is new.
 * @param {string} raw - `git diff --raw -z --no-abbrev`
 */
function sameContent(raw) {
  const names = new Set();
  const parts = raw.split('\0');
  for (let i = 0; i < parts.length; i += 1) {
    const m = parts[i].match(/^:\d+ \d+ ([0-9a-f]+) ([0-9a-f]+) ([A-Z])/);
    if (!m) continue;
    // One name follows, or for a rename the old and the new one.
    i += m[3] === 'R' ? 2 : 1;
    if (m[1] === m[2]) names.add(parts[i]);
  }
  return names;
}

/** The lines a change adds, or why there are none to check. */
function readChange(since) {
  const range = since ? [`${since}...HEAD`] : ['--cached'];
  // The flags keep the user's own git settings from printing something else: a diff tool, a
  // converter, or a renamed file as one that is new from top to bottom.
  const git = (...args) => execFileSync('git', ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--find-renames', ...args, ...range],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  if (git('--name-only') === '') {
    return { problem: since
      ? `HEAD changes nothing since ${since}, so nothing was checked.`
      : 'nothing is staged, so nothing was checked. Run it after `git add` and before `git commit`; for commits made already, --since <ref>.' };
  }
  const added = countAdded(git('--numstat', '-z', '--diff-filter=d'));
  const expected = added.lines;
  const same = sameContent(git('--raw', '-z', '--no-abbrev', '--diff-filter=d'));
  const notText = added.notText.filter((name) => !same.has(name));
  const lines = addedLines(git('-U0', '--src-prefix=a/', '--dst-prefix=b/', '--diff-filter=d'));
  for (const name of notText) console.error(`privacy-scan: not text, so not checked: ${name}`);
  if (lines.length !== expected) {
    return { problem: `git counts ${expected} added line(s) and ${lines.length} could be read, so this is not a pass. Read the change yourself.` };
  }
  if (expected === 0 && notText.length > 0) return { problem: 'no text was added, so nothing was checked. Look at the file(s) above yourself.' };
  return { lines };
}

function readMessage(file) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/)
    .map((text, i) => ({ file: 'commit message', line: i + 1, text })).filter((l) => l.text.trim() !== '');
  return lines.length ? { lines } : { problem: 'the message is empty, so nothing was checked.' };
}

function main(argv) {
  const [option, value] = argv;
  if (argv.length > 0 && (!['--message', '--since'].includes(option) || !value || argv.length > 2)) {
    console.error('usage: privacy-scan.js [--since <ref> | --message <file>]');
    return 2;
  }
  let read;
  try {
    read = option === '--message' ? readMessage(value) : readChange(option === '--since' ? value : null);
  } catch (err) {
    console.error(`privacy-scan: could not read it: ${String(err.stderr || err.message).trim().split('\n')[0]}`);
    return 2;
  }
  if (read.problem) {
    console.error(`privacy-scan: ${read.problem}`);
    return 1;
  }
  const { lines } = read;
  const terms = readTerms();
  const hits = scanLines(lines, terms);
  if (terms.length === 0) {
    console.error('privacy-scan: ~/.ownmind/privacy-terms.txt is missing or empty; only e-mail addresses were checked.');
  }
  for (const h of hits) console.error(`privacy-scan: ${h.file}:${h.line} — ${h.rule}`);
  if (hits.length) {
    console.error(`privacy-scan: ${hits.length} hit(s). Replace them with invented values (member-N, example-*) before committing.`);
    return 1;
  }
  if (lines.length === 0) console.log('privacy-scan: no line is added; there is nothing new to check.');
  else console.log(`privacy-scan: ${lines.length} added line(s) checked, ${terms.length ? 'nothing found' : 'no e-mail address found'}.`);
  return 0;
}

const invoked = (() => {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
})();
if (invoked) process.exit(main(process.argv.slice(2)));
