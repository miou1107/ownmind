#!/usr/bin/env node
/**
 * ownmind-public-check.js — before anything goes to the public repository of OwnMind (v1.33.26).
 *
 * git runs it on every push there (hooks/ownmind-git-passthrough); posts with `gh` go through the same
 * check in ownmind-iron-rule-check.js. By hand:
 *
 *   --text <file>      a text that is going to be posted
 *   --since <ref>      the commits after <ref>, as a push would send them
 *   --tree <commit>    every file of a commit, by comparison
 *   --allow <id>       let through what was stopped. For a person; see public-check-approval.js
 *
 * Exit code 0: nothing found, or a push to somewhere else. 1: stopped, also when the check itself could
 * not finish. 2: a wrong call, or nothing in it to check, which is not the same as nothing found.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import process from 'node:process';
import { readCredentials } from '../shared/helpers.js';
import { t } from './lib/i18n.js';
import { checkPublic } from './lib/public-check.js';
import { approvalsIn } from './lib/public-check-approval.js';
import { addressedTo, gitIn, pushPieces, pushedRefs, readCommit, readTree, repositoryName } from './lib/public-check-git.js';
import { forTheAi, forThePerson } from './lib/public-check-report.js';

const STATE_DIR = path.join(os.homedir(), '.ownmind', 'state');
/** git shows what a hook writes here, also while it runs. */
const say = (text) => process.stderr.write(`${text}\n`);

async function check(pieces, { how, byHand = false }) {
  if (byHand && !pieces.some((p) => p.lines.length || p.problems?.length)) {
    say('There is nothing in it to check.');
    return 2;
  }
  const result = await checkPublic({
    pieces, stateDir: STATE_DIR, credentials: readCredentials(),
    onPart: (done, all) => { if (all > 1) say(t('public.reading', { done, all })); },
  });
  if (byHand && result.notCompared) say(`${result.notCompared} of your stored passwords are not compared: too short, too plain, or not readable.`);
  if (!result.stopped.length) {
    say(t('public.passed', { lines: result.lines }));
    return 0;
  }
  const atTerminal = process.stderr.isTTY === true;
  say(forThePerson(result.stopped, { id: result.id, atTerminal }));
  if (!atTerminal) say(`\n${forTheAi(result.stopped, { id: result.id, how })}`);
  return 1;
}

/** @param {string[]} args what git gives the hook: the name of the remote and its address */
async function prePush([, address], stdin) {
  if (!addressedTo(address, repositoryName())) return 0;
  const refs = pushedRefs(stdin);
  if (!refs.length) return 0;
  return check(pushPieces(gitIn(process.cwd()), refs, repositoryName()), { how: 'push' });
}

async function allow(id) {
  const approvals = approvalsIn(STATE_DIR);
  const atTerminal = process.stdin.isTTY === true && process.stdout.isTTY === true;
  const asked = approvals.question(id);
  if (atTerminal && asked) {
    say(forThePerson(asked.places, { id, atTerminal }));
    const terminal = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await terminal.question(`${t('public.allow.ask')} `);
    terminal.close();
    if (answer.trim().toLowerCase() !== 'yes') return 1;
  }
  const { count, refused } = approvals.allow(id, { atTerminal });
  if (count) {
    say(t('public.allow.done', { count }));
    return 0;
  }
  say(t(refused === 'unknown' ? 'public.allow.unknown' : 'public.allow.notYet'));
  if (refused !== 'unknown') {
    say('\n[OwnMind] For the AI: only a person can let this through. In Claude Code ask them, and run this command by itself after they have said yes. Anywhere else they run it in a terminal.');
  }
  return 1;
}

async function main([mode, ...rest]) {
  if (mode === 'pre-push') return prePush(rest, fs.readFileSync(0, 'utf8'));
  if (rest.length !== 1 || !['--text', '--since', '--tree', '--allow'].includes(mode)) {
    say('usage: ownmind-public-check.js --text <file> | --since <ref> | --tree <commit> | --allow <id>');
    return 2;
  }
  const [what] = rest;
  const git = gitIn(process.cwd());
  if (mode === '--allow') return allow(what);
  if (mode === '--text') {
    const lines = fs.readFileSync(what, 'utf8').split(/\r?\n/).map((text, i) => ({ file: path.basename(what), line: i + 1, text })).filter((l) => l.text.trim());
    return check([{ lines }], { how: 'post', byHand: true });
  }
  if (mode === '--since') {
    const shas = git(['rev-list', '--reverse', 'HEAD', '--not', what]).split('\n').filter(Boolean);
    return check(shas.map((sha) => readCommit(git, sha)), { how: 'push', byHand: true });
  }
  return check([{ ...readTree(git, what), read: false }], { how: 'push', byHand: true });
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (err) {
  // Loud and stopped: a check that fell over has not looked.
  say(t('public.broken', { reason: String(err?.stderr || err?.message || err).trim().split('\n')[0] }));
  process.exitCode = 1;
}
