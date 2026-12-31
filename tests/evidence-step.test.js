import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from './helpers/temp-dir.js';
import { writeTranscript } from './helpers/fake-transcript.js';
import { runEvidenceCheck } from '../hooks/lib/evidence-step.js';

const UNSUPPORTED = async () => ({ outcome: 'unsupported', why: 'nothing looked', latencyMs: 1 });
const DRAFT_ONLY = [
  { user: '折價券上線了嗎', id: 'p1' }, { call: 'Bash', input: { command: 'git status' }, result: ' M src/coupon.js' }, { say: '折價券還沒上線。' },
];

function stage(steps = DRAFT_ONLY) {
  const dir = tempDir('om-evidence-');
  const transcriptPath = writeTranscript(steps, dir);
  let asked = 0;
  const run = (over = {}, payload = {}) => runEvidenceCheck({
    payload: { session_id: 's1', prompt_id: 'p1', last_assistant_message: '折價券還沒上線。', ...payload },
    transcriptPath,
    stateDir: path.join(dir, 'state'),
    logFile: path.join(dir, 'evidence-check.jsonl'),
    judgeImpl: async (o) => { asked += 1; return (over.judge || UNSUPPORTED)(o); },
    ...over,
  });
  const log = () => { try { return fs.readFileSync(path.join(dir, 'evidence-check.jsonl'), 'utf8').trim().split('\n').map(JSON.parse); } catch { return []; } };
  return { dir, run, log, asked: () => asked };
}

test('an unsupported conclusion comes back with what to do about it', async () => {
  const s = stage();
  const { reason } = await s.run();
  assert.match(reason, /折價券還沒上線/);
  assert.match(reason, /Correction/);
  assert.match(reason, /do not resend/i);
  assert.equal(s.log()[0].action, 'pushed-back');
});

test('once per user message, whatever the second reply says', async () => {
  const s = stage();
  assert.ok((await s.run()).reason);
  const second = await s.run({}, { last_assistant_message: '更正：折價券已經上線。', stop_hook_active: true });
  assert.equal(second.reason, null);
  assert.equal(s.asked(), 1, 'the second reply costs no model call');
  assert.match(s.log().at(-1).followup, /更正/, 'and what the AI answered is kept, to count false alarms');
  assert.ok((await s.run({}, { prompt_id: 'p2' })).reason, 'the next message starts over');
});

test('another hook having sent the reply back does not switch this off', async () => {
  assert.ok((await stage().run({}, { stop_hook_active: true })).reason);
});

test('without a prompt_id the transcript supplies one', async () => {
  const s = stage();
  assert.ok((await s.run({}, { prompt_id: undefined })).reason);
  assert.equal((await s.run({}, { prompt_id: undefined, stop_hook_active: true })).reason, null);
});

test('a supported conclusion, a failed judge and a throwing judge let the reply through', async () => {
  for (const judge of [async () => ({ outcome: 'supported' }), async () => ({ outcome: 'failed', failure: 'timeout' }), async () => { throw new Error('x'); }]) {
    const s = stage();
    assert.equal((await s.run({ judge })).reason, null);
    assert.ok(s.log().length > 0, 'it is on record that it was asked');
  }
});

test('nothing is sent back when the once-per-message mark cannot be written', async () => {
  const s = stage();
  fs.writeFileSync(path.join(s.dir, 'state'), 'a file where the folder should be');
  assert.equal((await s.run()).reason, null);
});

test('no conclusion, no model call', async () => {
  const s = stage();
  assert.equal((await s.run({}, { last_assistant_message: '好，我來看一下。' })).reason, null);
  assert.equal(s.asked(), 0);
});

test('an older Claude Code without last_assistant_message is read from the transcript', async () => {
  assert.ok((await stage().run({ assistantText: '折價券還沒上線。' }, { last_assistant_message: undefined })).reason);
});

test('a contradicted "no problem" asks for expected and actual', async () => {
  const s = stage([{ user: '送檢', id: 'p1' }, { call: 'mcp__checker__check', result: '{"status":"failed","issue_count":0}' }]);
  const { reason } = await s.run({}, { last_assistant_message: '沒有發現問題。' });
  assert.match(reason, /expected/);
  assert.match(reason, /actually/);
});

test('marks older than two days are swept', async () => {
  const s = stage();
  await s.run();
  const dir = path.join(s.dir, 'state');
  const [old] = fs.readdirSync(dir);
  fs.utimesSync(path.join(dir, old), new Date(0), new Date(0));
  await s.run({}, { prompt_id: 'p2' });
  assert.ok(!fs.readdirSync(dir).includes(old));
});

test('a judge that never comes back does not hold the turn', async () => {
  const started = Date.now();
  const s = stage();
  assert.equal((await s.run({ judge: () => new Promise(() => {}), timeoutMs: 50, graceMs: 50 })).reason, null);
  assert.ok(Date.now() - started < 2000);
  assert.equal(s.log()[0].failure, 'timeout');
});

test('a key beside a failure reaches neither the log nor the AI', async () => {
  const key = `sk-ant-api03-${'aB3dE6gH9k'.repeat(6)}`;
  const s = stage([{ user: '送檢', id: 'p1' }, { call: 'mcp__checker__check', result: `{"api_key":"${key}","status":"failed"}` }]);
  const { reason } = await s.run({}, { last_assistant_message: '沒有發現問題。' });
  assert.ok(reason);
  for (const text of [reason, JSON.stringify(s.log())]) assert.ok(!text.includes(key.slice(-8)));
});
