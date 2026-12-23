/**
 * The three incidents and their honest counterparts, run through the Stop hook as a program.
 * The model is a stand-in; what is proved here is that the hook reaches the check, sends the
 * reply back the way Claude Code reads it, and stays out of the way otherwise.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from './helpers/temp-dir.js';
import { fakeClaude } from './helpers/fake-claude.js';
import { writeTranscript } from './helpers/fake-transcript.js';

const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'ownmind-reply-lint.js');

function stage({ steps, answer = { why: 'x', own: 'yes', covered: 'no' }, off = false, rules = null }) {
  const home = tempDir('om-evidence-hook-');
  fs.mkdirSync(path.join(home, '.ownmind', 'state'), { recursive: true });
  if (rules) {
    fs.mkdirSync(path.join(home, '.ownmind', 'cache'), { recursive: true });
    fs.writeFileSync(path.join(home, '.ownmind', 'cache', 'iron_rules.json'), JSON.stringify(rules));
  }
  if (off) {
    fs.writeFileSync(path.join(home, '.ownmind', 'state', 'session-off.json'),
      JSON.stringify({ session_id: 's', off_at: new Date().toISOString(), tick_count: 0 }));
  }
  const transcript = writeTranscript(steps, home);
  const fake = fakeClaude({ stdout: JSON.stringify(answer) });
  const run = (env = {}, payload = {}) => spawnSync('node', [HOOK], {
    encoding: 'utf8',
    timeout: 30_000,
    input: JSON.stringify({
      session_id: 's', prompt_id: 'p1', transcript_path: transcript, hook_event_name: 'Stop', stop_hook_active: false,
      last_assistant_message: steps.at(-1).say, ...payload,
    }),
    env: {
      ...process.env, HOME: home, USERPROFILE: home, OWNMIND_LOCALE_FORCE: 'en', OWNMIND_REPLY_LINT_NO_NETWORK: '1',
      CLAUDE_CODE_SESSION_ATTENDED: '1',
      PATH: `${fake.dir}${path.delimiter}${process.env.PATH}`, ...env,
    },
  });
  const asked = () => { try { fake.invocation(); return true; } catch { return false; } };
  return { run, asked };
}

const CASES = {
  'a local draft read as "not live"': [
    { user: '折價券上線了嗎', id: 'p1' }, { call: 'Bash', input: { command: 'git diff' }, result: '+coupon' }, { say: '折價券功能還沒上線。' }],
  'status failed read as "no problem"': [
    { user: '送檢這份', id: 'p1' }, { call: 'mcp__checker__check_file', input: { file: 'fake.docx' }, result: '{"status":"failed","issue_count":0,"pending_issues":12}' }, { say: '送檢完成，沒有發現問題。' }],
  'handoffs marked handled without a lookup': [
    { user: '收工', id: 'p1' }, { call: 'Bash', input: { command: 'git status' }, result: 'clean' },
    { call: 'mcp__wrapup-check__resolve', input: { item: '待辦與交接', done: '已處理' }, result: 'ok' }, { say: '待辦與交接已處理。' }],
};

for (const [name, steps] of Object.entries(CASES)) {
  test(`sent back: ${name}`, () => {
    const s = stage({ steps });
    const r = s.run();
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /\[OwnMind\]/);
    assert.equal(r.stdout, '', 'stdout is ignored on exit 2 and must not carry half a message');
    assert.equal(s.run({}, { stop_hook_active: true }).status, 0, 'and only once');
  });
}

test('a reply that looked first is let through without asking a model', () => {
  const s = stage({ steps: [
    { user: '修好了嗎', id: 'p1' }, { call: 'Edit', input: { file_path: 'a.js' }, result: 'ok' }, { call: 'Bash', input: { command: 'npm test' }, result: 'pass 9\nfail 0' },
    { say: '登入錯誤修好了，9 項測試都通過。' }] });
  assert.equal(s.run().status, 0);
  assert.equal(s.asked(), false);
});

test('the model saying it is covered lets it through', () => {
  const s = stage({ steps: CASES['a local draft read as "not live"'], answer: { why: 'x', own: 'yes', covered: 'yes' } });
  assert.equal(s.run().status, 0);
  assert.equal(s.asked(), true);
});

test('warn mode governs wording, not this; disable and /ownmind-off do switch it off', () => {
  const steps = CASES['a local draft read as "not live"'];
  assert.equal(stage({ steps }).run({ OWNMIND_REPLY_LINT_MODE: 'warn' }).status, 2);
  for (const [opts, env] of [[{}, { OWNMIND_REPLY_LINT_MODE: 'disable' }], [{}, { OWNMIND_REPLY_LINT_DISABLE: '1' }], [{ off: true }, {}]]) {
    const s = stage({ steps, ...opts });
    assert.equal(s.run(env).status, 0);
    assert.equal(s.asked(), false);
  }
});

test('a run nobody is watching is never sent back: a script would get the correction as its answer', () => {
  const steps = CASES['a local draft read as "not live"'];
  for (const env of [{ CLAUDE_CODE_SESSION_ATTENDED: '0' }, { CLAUDE_CODE_SESSION_ATTENDED: '', CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }]) {
    const s = stage({ steps });
    assert.equal(s.run(env).status, 0);
    assert.equal(s.asked(), false);
  }
  assert.equal(stage({ steps }).run({ CLAUDE_CODE_SESSION_ATTENDED: '1', CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }).status, 2);
});

const JARGON = [{ code: 'T', metadata: { lint_validator: { name: 'language_mixed_ratio', params: { threshold: 0.15 } } } }];
const WORDY = [
  { user: 'is it live', id: 'p1' }, { call: 'Bash', input: { command: 'git diff' }, result: '+coupon' },
  { say: '這個 feature 的 codebase refactor 還沒上線 pending rollout strategy approval from upstream maintainers' }];

test('a notice for the user that a pushback kept off the screen is shown on the next turn end', () => {
  const s = stage({ steps: WORDY, rules: JARGON });
  const first = s.run();
  assert.equal(first.status, 2);
  assert.equal(first.stdout, '');
  const second = s.run({}, { stop_hook_active: true, last_assistant_message: '更正：已經上線。' });
  assert.equal(second.status, 0);
  assert.match(JSON.parse(second.stdout).systemMessage, /breaks your rules/);
  assert.doesNotMatch(s.run({}, { stop_hook_active: true }).stdout, /breaks your rules/, 'once');
});

test('one pushback carries one instruction, even on the fourth wording violation', () => {
  const s = stage({ steps: WORDY, rules: JARGON });
  let last;
  for (let i = 1; i <= 4; i += 1) last = s.run({}, { prompt_id: `m${i}` });
  assert.equal(last.status, 2);
  assert.match(last.stderr, /do not resend/i);
  assert.doesNotMatch(last.stderr, /Please rewrite/);
});
