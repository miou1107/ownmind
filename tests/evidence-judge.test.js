import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeClaude } from './helpers/fake-claude.js';
import { buildEvidencePrompt, judgeEvidence } from '../hooks/lib/evidence-judge.js';

const SUSPICION = { code: 'no-remote', kind: 'notlive', sentence: '折價券功能還沒上線', suspicion: 'nothing remote was looked at' };
const RECORD = {
  complete: true,
  current: { prompt: '折價券上線了嗎', calls: [{ name: 'Bash', input: '{"command":"git status"}', result: ' M src/coupon.js', isError: false }] },
  earlier: [{ prompt: '合併了嗎', calls: [{ name: 'Bash', input: '{"command":"gh pr view 31"}', result: 'state MERGED', isError: false }] }],
};
const ask = (fake, extra = {}) => judgeEvidence({ suspicion: SUSPICION, record: RECORD, text: '折價券功能還沒上線。', claudeBin: fake.bin, ...extra });

test('stated as true and covered by nothing: unsupported', async () => {
  const fake = fakeClaude({ stdout: '{"why":"only local files","own":"yes","covered":"no"}' });
  const out = await ask(fake);
  assert.equal(out.outcome, 'unsupported');
  assert.equal(out.why, 'only local files');
  const { stdin, argv } = fake.invocation();
  for (const s of ['折價券功能還沒上線', 'nothing remote was looked at', 'git status', 'gh pr view 31', '折價券上線了嗎']) assert.ok(stdin.includes(s), s);
  assert.ok(argv.includes('--safe-mode'), 'or the judge runs this hook again');
});

test('a quotation, or something the record covers, is supported', async () => {
  for (const [own, covered] of [['no', 'no'], ['yes', 'yes'], ['no', 'yes']]) {
    const out = await ask(fakeClaude({ stdout: JSON.stringify({ why: 'x', own, covered }) }));
    assert.equal(out.outcome, 'supported', `${own}/${covered}`);
  }
});

test('every way of not answering is failed, never a verdict', async () => {
  for (const fake of [
    fakeClaude({ stdout: 'I think it is fine' }), fakeClaude({ stdout: '{"own":"maybe","covered":"no"}' }), fakeClaude({ stdout: '{"own":"yes"}' }),
    fakeClaude({ stdout: 'Not logged in', exitCode: 1 }),
  ]) assert.equal((await ask(fake)).outcome, 'failed');
  assert.equal((await ask(fakeClaude({ stdout: '{"own":"yes","covered":"no"}', delayMs: 5000 }), { timeoutMs: 300 })).failure, 'timeout');
});

test('secrets in calls and results are masked before the model sees them', () => {
  const p = buildEvidencePrompt({
    suspicion: SUSPICION,
    text: 'reply',
    secrets: ['own-key-0000-1111'],
    record: { complete: true, earlier: [], current: { prompt: 'q', calls: [{ name: 'Bash', input: 'curl -H "Authorization: Bearer abcdefghijklmnop"', result: 'password=hunter2 own-key-0000-1111', isError: false }] } },
  });
  for (const s of ['abcdefghijklmnop', 'hunter2', 'own-key-0000-1111']) assert.ok(!p.includes(s), s);
});

test('a long record stays bounded and keeps the calls that could answer the suspicion', () => {
  const calls = [{ name: 'Bash', input: '{"command":"curl https://shop.example.com/version"}', result: '2.3.1', isError: false },
    ...Array.from({ length: 300 }, (_, i) => ({ name: 'Read', input: `{"file_path":"f${i}"}`, result: 'x'.repeat(5000), isError: false }))];
  const p = buildEvidencePrompt({ suspicion: SUSPICION, text: 'y'.repeat(50_000), record: { complete: true, current: { prompt: 'q', calls }, earlier: [] } });
  assert.ok(p.length < 24_000, `${p.length}`);
  assert.ok(p.includes('shop.example.com/version'));
  assert.match(p, /not shown/, 'an omission is said, not hidden');
});
