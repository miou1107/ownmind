#!/usr/bin/env node
/**
 * scripts/privacy-scan.js — stop a commit that would publish someone's private data.
 *
 * This repository is public. Tests, examples, fixtures, CHANGELOG entries and commit messages
 * must use invented names (member-N, example-*). The script reads the lines a commit adds and
 * fails on:
 *   - any term listed in ~/.ownmind/privacy-terms.txt (one per line, `#` starts a comment).
 *     The list lives outside the repository on purpose: it is the private data.
 *   - what can be told by its shape: an e-mail address, a phone number, a key (shared/public-check.js).
 *
 * This is the quick half, before a commit and without a server. A push to the public repository is
 * checked against the names, keys and passwords OwnMind knows, whether this was run or not
 * (hooks/ownmind-public-check.js).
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
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { changedFiles, countAdded, readPatch } from '../hooks/lib/public-check-git.js';
import { readTerms } from '../hooks/lib/public-check.js';
import { checkLines } from '../shared/public-check.js';

const RULES = {
  email: 'e-mail address outside the placeholder domains',
  key_format: 'a password or key',
  mobile: 'a mobile phone number',
  national_id: 'a national ID number',
  public_ip: "a server's IP address",
  home_dir: 'the user name of a computer',
  google_file: 'a link to a Google file',
};

/**
 * @param {Array<{ file: string, line: number, text: string }>} lines
 * @param {string[]} terms
 * @returns {Array<{ file: string, line: number, rule: string }>}
 */
export function scanLines(lines, terms) {
  return checkLines(lines, { terms }).map(({ file, line, kind, value }) => ({
    file, line, rule: kind === 'private_term' ? `privacy-terms.txt entry ${terms.indexOf(value) + 1}` : RULES[kind],
  }));
}

/** The lines a change adds, or why there are none to check. */
function readChange(since) {
  const range = since ? [`${since}...HEAD`] : ['--cached'];
  // The flags keep the user's own git settings from printing something else: a diff tool, a
  // converter, or a renamed file as one that is new from top to bottom.
  const git = (...args) => execFileSync('git', ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--find-renames', '--inter-hunk-context=0', ...args, ...range],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  if (git('--name-only') === '') {
    return { problem: since
      ? `HEAD changes nothing since ${since}, so nothing was checked.`
      : 'nothing is staged, so nothing was checked. Run it after `git add` and before `git commit`; for commits made already, --since <ref>.' };
  }
  const added = countAdded(git('--numstat', '-z', '--diff-filter=d'));
  const expected = added.lines;
  // Only the name or the mode of these is new.
  const same = changedFiles(git('--raw', '-z', '--no-abbrev', '--diff-filter=d')).filter((f) => f.sameContent).map((f) => f.file);
  const notText = added.notText.filter((name) => !same.includes(name));
  const lines = readPatch(git('-U0', '--src-prefix=a/', '--dst-prefix=b/', '--diff-filter=d')).added;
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
    console.error('privacy-scan: ~/.ownmind/privacy-terms.txt is missing or empty, so names were not checked.');
  }
  for (const h of hits) console.error(`privacy-scan: ${h.file}:${h.line} — ${h.rule}`);
  if (hits.length) {
    console.error(`privacy-scan: ${hits.length} hit(s). Replace them with invented values (member-N, example-*) before committing.`);
    return 1;
  }
  if (lines.length === 0) console.log('privacy-scan: no line is added; there is nothing new to check.');
  else console.log(`privacy-scan: ${lines.length} added line(s) checked, nothing found${terms.length ? '' : ' (names were not checked)'}.`);
  return 0;
}

const invoked = (() => {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
})();
if (invoked) process.exit(main(process.argv.slice(2)));
