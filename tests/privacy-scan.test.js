// scripts/privacy-scan.js: the lines a commit adds are checked against a private term list and
// for real e-mail addresses. Every value here is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { addedLines, countAdded, scanLines } from '../scripts/privacy-scan.js';
import { tempDir } from './helpers/temp-dir.js';

test('addedLines: only added lines, with the new file line numbers', () => {
  const diff = [
    'diff --git a/x.md b/x.md',
    '--- a/x.md',
    '+++ b/x.md',
    '@@ -3,0 +4,2 @@',
    '+first',
    '+second',
    '@@ -10 +12 @@',
    '-old',
    '+new',
  ].join('\n');
  assert.deepEqual(addedLines(diff), [
    { file: 'x.md', line: 4, text: 'first' },
    { file: 'x.md', line: 5, text: 'second' },
    { file: 'x.md', line: 12, text: 'new' },
  ]);
});

test('countAdded: a renamed file gives its new name, and the files after it are still counted', () => {
  const numstat = ['-\t-\t', 'old.png', 'new.png', '2\t1\t', 'a.txt', 'b.txt', '3\t0\tc.txt', ''].join('\0');
  assert.deepEqual(countAdded(numstat), { lines: 5, notText: ['new.png'] });
});

test('scanLines: a listed term matches case-insensitively and the hit never carries the text', () => {
  const hits = scanLines([{ file: 'a.js', line: 3, text: 'Assigned to Jordan Example-Person' }], ['jordan example-person']);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].file, 'a.js');
  assert.equal(hits[0].line, 3);
  assert.ok(!JSON.stringify(hits).toLowerCase().includes('jordan'));
});

test('scanLines: placeholder e-mail domains pass, any other domain is a hit', () => {
  const ok = scanLines([
    { file: 'a', line: 1, text: 'member-1@example.com and 123+bot@users.noreply.github.com' },
    { file: 'a', line: 2, text: 'Co-Authored-By: Claude <noreply@anthropic.com>' },
  ], []);
  assert.equal(ok.length, 0);
  const bad = scanLines([{ file: 'a', line: 9, text: `mail someone@${'realcompany'}.co` }], []);
  assert.equal(bad.length, 1);
  assert.equal(bad[0].line, 9);
});

test('scanLines: a name right after an escape in a string is found', () => {
  // 'rules: 2\nJordan' in source: the letter in front of the name belongs to the \n.
  const line = (text) => scanLines([{ file: 'a.js', line: 1, text }], ['jordan']);
  assert.equal(line(String.raw`'rules: 2\nJordan is here'`).length, 1);
  assert.equal(line(String.raw`"a\tJordan"`).length, 1);
  assert.equal(line('snJordan').length, 0, 'an ordinary letter in front still makes it another word');
});

test('scanLines: a Latin term matches whole words only', () => {
  assert.equal(scanLines([{ file: 'a', line: 1, text: 'a generic helper' }], ['Eri']).length, 0);
  assert.equal(scanLines([{ file: 'a', line: 1, text: 'a generic helper' }], ['generic']).length, 1);
  assert.equal(scanLines([{ file: 'a', line: 1, text: 'see LAPTOP-ABC123.' }], ['laptop-abc123']).length, 1);
});

test('addedLines: an added line that starts with "++ " is content, not a file header', () => {
  const diff = ['--- a/x.md', '+++ b/x.md', '@@ -0,0 +1,2 @@', '+++ not a header', '+second'].join('\n');
  assert.deepEqual(addedLines(diff).map((l) => [l.file, l.line, l.text]), [['x.md', 1, '++ not a header'], ['x.md', 2, 'second']]);
});

// The script itself, in a repository of its own, with a term list of its own: a run that read
// nothing used to print "0 added line(s) checked, nothing found." and exit 0, which is what
// happens when the changes are already committed or were never staged.
const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'privacy-scan.js');

function scratchRepo(terms = 'jordan example-person\n') {
  const home = tempDir('ownmind-privacy-home-');
  fs.mkdirSync(path.join(home, '.ownmind'));
  if (terms !== null) fs.writeFileSync(path.join(home, '.ownmind', 'privacy-terms.txt'), terms);
  const repo = tempDir('ownmind-privacy-repo-');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=member-1', '-c', 'user.email=member-1@example.com', ...args], { cwd: repo, encoding: 'utf8', stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  const write = (name, data) => fs.writeFileSync(path.join(repo, name), data);
  const run = (...args) => {
    const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: repo, encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  return { repo, git, write, run };
}

test('nothing staged: the scan fails and says when to run it', () => {
  const { git, write, run } = scratchRepo();
  let r = run();
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /nothing is staged, so nothing was checked/);
  assert.match(r.out, /--since <ref>/);
  // The usual way to get here: the change is committed already.
  write('a.txt', 'Jordan Example-Person\n');
  git('add', '.');
  git('commit', '-q', '-m', 'x');
  r = run();
  assert.equal(r.code, 1, r.out);
  assert.doesNotMatch(r.out, /nothing found/);
});

test('--since: the lines added by commits made already are checked', () => {
  const { git, write, run } = scratchRepo();
  write('a.txt', 'first\n'); git('add', '.'); git('commit', '-q', '-m', 'base');
  git('switch', '-q', '-c', 'work');
  write('b.txt', 'fine\n'); git('add', '.'); git('commit', '-q', '-m', 'one');
  let r = run('--since', 'main');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /1 added line\(s\) checked, nothing found/);
  write('c.txt', 'by Jordan Example-Person\n'); git('add', '.'); git('commit', '-q', '-m', 'two');
  r = run('--since', 'main');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /c\.txt:1/);
  // Nothing after the ref is nothing checked, too.
  r = run('--since', 'work');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /HEAD changes nothing since work, so nothing was checked/);
  // A ref git does not know is an error, not an empty answer.
  assert.equal(run('--since', 'no-such-ref').code, 2);
  assert.equal(run('--since').code, 2);
});

test('--since: what the other branch did meanwhile is not this branch\'s to answer for', () => {
  const { git, write, run } = scratchRepo();
  write('a.txt', 'by Jordan Example-Person\n'); git('add', '.'); git('commit', '-q', '-m', 'base');
  git('switch', '-q', '-c', 'work');
  write('b.txt', 'fine\n'); git('add', '.'); git('commit', '-q', '-m', 'one');
  // main takes the name out. Compared with main as it is now, this branch would seem to add it.
  git('switch', '-q', 'main');
  write('a.txt', 'by member-1\n'); git('add', '.'); git('commit', '-q', '-m', 'cleaned');
  git('switch', '-q', 'work');
  const r = run('--since', 'main');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /1 added line\(s\) checked, nothing found/);
});

test('a change that only removes lines, or only renames, has nothing new to check and passes saying so', () => {
  const { git, write, run } = scratchRepo();
  write('a.txt', 'one\ntwo\n'); git('add', '.'); git('commit', '-q', '-m', 'base');
  write('a.txt', 'one\n'); git('add', '.');
  let r = run();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /no line is added; there is nothing new to check/);
  git('commit', '-q', '-m', 'less');
  git('mv', 'a.txt', 'b.txt');
  r = run();
  assert.equal(r.code, 0, r.out);
});

test('renaming an image, or changing only its mode, is nothing new to check either', () => {
  const { git, write, run } = scratchRepo();
  // A diff setting of the user's own does not turn the rename into a new file.
  git('config', 'diff.renames', 'false');
  write('p.bin', Buffer.from([0, 1, 2, 0, 255])); git('add', '.'); git('commit', '-q', '-m', 'base');
  git('mv', 'p.bin', 'q.bin');
  let r = run();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /no line is added/);
  assert.doesNotMatch(r.out, /not text/, 'its content is what was there already');
  git('commit', '-q', '-m', 'renamed');
  git('update-index', '--chmod=+x', 'q.bin');
  r = run();
  assert.equal(r.code, 0, r.out);
  // Renamed and changed as well: there is something in it nobody has looked at.
  git('commit', '-q', '-m', 'mode');
  write('q.bin', Buffer.from([0, 1, 2, 0, 254, 7])); git('add', '.');
  r = run();
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /not text, so not checked: q\.bin/);
});

test('a line it could not read is a failure, not a smaller count', () => {
  // git prints the removed "-- note" and the added "++ note" as "--- note" and "+++ note", which
  // read like a file header. The count git gives for the file is what shows a line went missing.
  const { git, write, run } = scratchRepo();
  write('a.sql', '-- note\n'); git('add', '.'); git('commit', '-q', '-m', 'base');
  write('a.sql', '++ by Jordan Example-Person\n'); git('add', '.');
  const r = run();
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /git counts 1 added line\(s\) and 0 could be read/);
});

test('a diff tool of the user\'s own does not change what is read', () => {
  const { git, write, run, repo } = scratchRepo();
  git('config', 'diff.external', 'true');
  git('config', 'diff.noprefix', 'true');
  write('a.txt', 'by Jordan Example-Person\n'); git('add', '.');
  let r = run();
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /a\.txt:1 — privacy-terms\.txt entry 1/);
  // Without a/ and b/ in front, a folder named b would lose its name in the answer.
  git('commit', '-q', '-m', 'one');
  fs.mkdirSync(path.join(repo, 'b'));
  write('b/c.txt', 'by Jordan Example-Person\n'); git('add', '.');
  r = run();
  assert.match(r.out, /privacy-scan: b\/c\.txt:1 — privacy-terms\.txt entry 1/);
  // A converter prints something other than the file. What is committed is the file.
  git('commit', '-q', '-m', 'two');
  git('config', 'diff.hide.textconv', 'sed s/Jordan/nobody/');
  write('.gitattributes', '*.txt diff=hide\n');
  write('d.txt', 'by Jordan Example-Person\n'); git('add', '.');
  r = run();
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /d\.txt:1 — privacy-terms\.txt entry 1/);
});

test('deleting an image is nothing to check, and does not fail for being unreadable', () => {
  const { git, write, run, repo } = scratchRepo();
  write('p.bin', Buffer.from([0, 1, 2, 0, 255])); git('add', '.'); git('commit', '-q', '-m', 'base');
  fs.rmSync(path.join(repo, 'p.bin')); git('add', '-A');
  const r = run();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /no line is added/);
});

test('a staged file it cannot read is named rather than passed', () => {
  const { git, write, run } = scratchRepo();
  write('p.bin', Buffer.from([0, 1, 2, 0, 255]));
  git('add', '.');
  let r = run();
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /not text, so not checked: p\.bin/);
  // Next to text that was checked it is a note: a screenshot does not fail the commit, but the
  // person is told to look at it.
  write('a.txt', 'fine\n'); git('add', '.');
  r = run();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /not text, so not checked: p\.bin/);
});

test('an empty commit message file fails, and a missing one is an error', () => {
  const { repo, write, run } = scratchRepo();
  write('msg', '\n  \n');
  assert.equal(run('--message', path.join(repo, 'msg')).code, 1);
  write('msg', 'fix the panel\n');
  assert.equal(run('--message', path.join(repo, 'msg')).code, 0);
  assert.equal(run('--message').code, 2);
  assert.equal(run('--message', path.join(repo, 'no-such-file')).code, 2);
});

test('without the private list the result says that names were not checked', () => {
  const { git, write, run } = scratchRepo(null);
  write('a.txt', 'fine\n'); git('add', '.');
  const r = run();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /only e-mail addresses were checked/);
  assert.doesNotMatch(r.out, /nothing found/, 'names were not looked for, so "nothing found" would claim too much');
});
