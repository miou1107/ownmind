/**
 * What is told by its shape alone, and what passes because it is plainly invented (v1.33.26).
 *
 * Nothing in here is anybody's: the numbers are out of range or made up for the test, and where a
 * test needs something that does not look invented it is put together at run time.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkLines, KINDS } from '../shared/public-check.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const kinds = (text, opts) => checkLines([{ file: 'a.txt', line: 1, text }], opts).map((f) => f.kind);
/** Written in two halves, so the tree itself holds nothing that looks real. */
const j = (...parts) => parts.join('');
/** Digits nobody chose, the same on every run. */
const digits = (n) => BigInt(`0x${createHash('sha256').update('public-check').digest('hex')}`).toString().slice(3, 3 + n);
/** The last digit of a national ID follows from the others. */
function nationalId(start) {
  const nine = `${start}${digits(8 - start.length + 1)}`;
  const letter = 'ABCDEFGHJKLMNPQRSTUVXYWZIO'.indexOf(nine[0]) + 10;
  const sum = Math.floor(letter / 10) + (letter % 10) * 9 + [...nine.slice(1)].reduce((a, d, i) => a + Number(d) * (8 - i), 0);
  return `${nine}${(10 - (sum % 10)) % 10}`;
}

describe('things with a shape of their own', () => {
  const real = {
    key_format: [j('gh', 'p_', 'Zq7Rk2Vw9Xt4Yb6Nc8Md1Pf3Gh5Jk7Ls9Qw2'), j('sk-', 'ant-', 'api03-Rk2Vw9Xt4Yb6Nc8Md1Pf3Gh'), j('-----BEGIN OPENSSH ', 'PRIVATE KEY-----'),
      j('np', 'm_', 'Zq7Rk2Vw9Xt4Yb6Nc8Md1Pf3Gh5Jk7Ls9Qw2'), j('AS', 'IA', 'Q7RK2VW9XT4YB6NC'),
      j('https://hooks.slack', '.com/services/', 'T02RK4VW9/B06XT4YB6/Nc8Md1Pf3Gh5Jk7Ls9Qw2'), j('postgres://app', ':Str0ngP@ss99', '@db.internal/app')],
    mobile: [`09${digits(8)}`, `09${digits(2)}-${digits(5).slice(2)}-${digits(8).slice(5)}`, `+886 9${digits(2)} ${digits(5).slice(2)} ${digits(8).slice(5)}`],
    national_id: [nationalId('F1')],
    email: [j('mei.tanaka', '@', 'harborline-travel.com'), j('orders', '@', 'gmail.com')],
    // The address of a.root-servers.net, which is in every name server.
    public_ip: [j('ssh root@', '198.', '41.0.4'), j('http://', '198.', '41.0.4:8080/x')],
    google_file: [j('https://docs.google.com/', 'spreadsheets/d/', '1Rk2Vw9Xt4Yb6Nc8Md1Pf3Gh5Jk7Ls9Qw2Zq/edit#gid=0'),
      j('https://drive.google.com/', 'drive/folders/', '1Rk2Vw9Xt4Yb6Nc8Md1Pf3Gh5Jk')],
    home_dir: [j('/Us', 'ers/mtanaka/.ownmind'), j('C:\\Us', 'ers\\mei.tanaka\\AppData'), j('C:\\\\Us', 'ers\\\\mtanaka'), j('/ho', 'me/mtanaka/x')],
  };
  for (const [kind, texts] of Object.entries(real)) {
    for (const text of texts) it(`${kind}: ${text.slice(0, 14)}...`, () => assert.deepEqual(kinds(`x = "${text}"`), [kind]));
  }

  it('every kind there is has a place in the order findings are told in', () => {
    for (const kind of Object.keys(real)) assert.ok(KINDS.includes(kind), kind);
  });
});

describe('what is plainly invented passes', () => {
  for (const text of [
    '0912345678', '0912-345-678', '0987654321', '0900000000', '0911111111', 'A123456789',
    j('ghp_', 'abcdefghijklmnopqrstuvwxyz0123456789AB'), j('sk-proj-', '1234567890abcdefghijklmnop1234567890'), j('AKIA', 'IOSFODNN7EXAMPLE'),
    'alice@example.com', 'git@github.com:miou1107/ownmind.git', 'noreply@anthropic.com', 'root@legacy-server.example', 'a@x.com',
    '127.0.0.1', '0.0.0.0', '10.0.0.5', '192.168.1.20', '172.20.0.2', '100.64.0.1', '169.254.1.1', '203.0.113.10', '198.51.100.7', '192.0.2.1', '8.8.8.8', '1.1.1.1',
    '/Users/alice/x', '/Users/user1/x', '/home/runner/work', 'C:\\Users\\runneradmin\\x', '/Users/<name>/x', '/Users/$USER/x', '/Users/you/x', '/Users/Shared/x', '/home/node/app',
    '/home/app/data', '/home/git/repos', '/home/deploy/x', '/Users/your-name/x', '/Users/your_username/x',
    'postgres://user:password@localhost/db', 'https://user:pass@example.com', 'redis://:${REDIS_PASSWORD}@cache/0', 'https://x:***@host/',
    'https://hooks.slack.com/services/XXX/YYY/ZZZ', 'https://hooks.slack.com/services/...',
    'https://docs.google.com/document/d/FILE_ID/edit', 'https://docs.google.com/spreadsheets/d/<id>/edit',
  ]) {
    it(text, () => assert.deepEqual(kinds(`x = "${text}"`), []));
  }

  it('an ordinary word that ends in sk is no key, a key behind a line break or in an address is one', () => {
    for (const text of [j('feat/tas', 'k-cards-from-other-sessions'), j('dis', 'k-usage-alerts-for-every-host'), j('as', 'k-later-questions-in-the-inbox'), 'RISK-assessment-of-the-whole-project']) assert.deepEqual(kinds(text), [], text);
    const key = j('sk-', 'proj-', 'Rk2Vw9Xt4Yb6Nc8Md1Pf3Gh');
    for (const text of [key, `KEY=${key}`, `"use\\n${key}"`, `?key%3D${key}`, `x-${key}`]) assert.deepEqual(kinds(text), ['key_format'], text.slice(0, 9));
  });
  it('a picture for sharp screens and the sign-in of an address are not mailboxes', () => {
    assert.deepEqual(kinds('logo@2x.png icons/bell@3x.webp a@1.5x.svg'), []);
    assert.deepEqual(kinds('https://user:token@github.com/acme/app'), []);
    for (const mailbox of ['user', 'you', 'your-name', 'your.name', 'username']) assert.deepEqual(kinds(j(mailbox, '@', 'harborline-travel.com')), [], mailbox);
    assert.deepEqual(kinds(j('user.tanaka', '@', 'harborline-travel.com')), ['email']);
    assert.deepEqual(kinds(`https://acme.example/?to=${j('mei.tanaka', '@', 'harborline-travel.com')}`), ['email']);
  });
  it('a version, a drawing and a number are not addresses or phones', () => {
    assert.deepEqual(kinds('Chrome/126.0.0.0 Safari/537.36, v1.33.24.1, d="M8 0c4.42 0 8 3.58-1.23.82.72 1.92"'), []);
    assert.deepEqual(kinds('id 20260928417593001, 1609284175930'), []);
    const phone = `09${digits(8)}`;
    assert.deepEqual(kinds(`commit 7c${phone}e1 and sha512-Ab${phone}Zq/+x==`), [], 'ten digits out of a hash');
    assert.deepEqual(kinds(`"call me\\n${phone}"`), ['mobile'], 'behind a line break in a string');
  });
});

describe('the private word list', () => {
  const terms = ['Harborline', '\u6797\u5c0f\u96e8'];

  it('stops a word on it, whole and in any case; other scripts anywhere', () => {
    assert.deepEqual(kinds('asked HARBORLINE about it', { terms }), ['private_term']);
    assert.deepEqual(kinds('"one\\nHarborline"', { terms }), ['private_term']);
    assert.deepEqual(kinds('\u8acb\u6797\u5c0f\u96e8\u770b', { terms }), ['private_term']);
    assert.deepEqual(kinds('Harborlines are plural', { terms }), []);
  });
});

describe('one very long line', () => {
  // A data file or a bundle on one line. Reading on from every character takes minutes here, and nobody waits for a push that long.
  it('is read in seconds, and what stands at its end is found', () => {
    const started = Date.now();
    assert.deepEqual(kinds(`A123456789 ${'0f'.repeat(50_000)} ${j('zora', '@', 'quillfarm.dev')}`), ['email']);
    assert.ok(Date.now() - started < 10_000, `it took ${(Date.now() - started) / 1000} s`);
  });
  it('two addresses that run into each other are both found', () => {
    assert.equal(checkLines([{ file: 'x', line: 1, text: j('zora', '@', 'quillfarm.dev', '_owen', '@', 'harborline.dev') }]).length, 2);
  });
});

describe('this repository as it stands', () => {
  it('holds nothing that a shape gives away', () => {
    const files = execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 1 << 26 }).split('\0').filter(Boolean);
    const lines = [];
    for (const file of files) {
      let raw;
      try { raw = fs.readFileSync(path.join(repoRoot, file)); } catch { continue; }
      if (raw.subarray(0, 8000).includes(0)) continue;
      raw.toString('utf8').split('\n').forEach((text, i) => lines.push({ file, line: i + 1, text }));
    }
    assert.ok(lines.length > 100_000, `only ${lines.length} lines were read; this has stopped looking`);
    // Kind and place only: a run of this test must not print what it found.
    const found = checkLines(lines).map((f) => `${f.file}:${f.line} ${f.kind}`);
    assert.deepEqual(found.slice(0, 40), []);
  });
});
