import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { transcriptLines, writeTranscript } from './helpers/fake-transcript.js';
import { readTurnRecord } from '../hooks/lib/turn-record.js';

test('calls are paired with their results and split into turns', () => {
  const file = writeTranscript([
    { user: '修登入', id: 'a' }, { call: 'Bash', input: { command: 'npm test' }, result: 'pass 3' }, { say: '好了' },
    { user: '上線了嗎', id: 'b' }, { call: 'Bash', input: { command: 'git status' }, result: 'clean' }, { say: '還沒上線' },
  ]);
  const r = readTurnRecord(file, { promptId: 'b' });
  assert.equal(r.complete, true);
  assert.equal(r.promptKey, 'b');
  assert.equal(r.current.prompt, '上線了嗎');
  assert.equal(r.current.calls.length, 1);
  assert.match(r.current.calls[0].input, /git status/);
  assert.equal(r.current.calls[0].result, 'clean');
  assert.equal(r.earlier.length, 1);
  assert.equal(r.earlier[0].calls[0].result, 'pass 3');
});

test('a hook pushback, a compaction summary and a subagent do not start or join a turn', () => {
  const file = writeTranscript([
    { user: '查一下', id: 'a' }, { call: 'Bash', input: { command: 'ls' }, result: 'x' }, { say: 'x 在' },
    { meta: 'Stop hook feedback: look again' },
    { raw: { type: 'user', isCompactSummary: true, message: { role: 'user', content: 'summary of the conversation' } } },
    { raw: { type: 'assistant', isSidechain: true, message: { content: [{ type: 'tool_use', id: 's1', name: 'Bash', input: { command: 'curl https://example.com' } }] } } },
    { call: 'Read', input: { file_path: 'x' }, result: 'content' },
  ]);
  const r = readTurnRecord(file);
  assert.equal(r.current.prompt, '查一下');
  assert.deepEqual(r.current.calls.map((c) => c.name), ['Bash', 'Read']);
  assert.equal(r.earlier.length, 0);
});

test('results given as blocks, errors and images are read as text', () => {
  const file = writeTranscript([
    { user: 'q' },
    { call: 'A', result: [{ type: 'text', text: 'one' }, { type: 'image', source: {} }, { type: 'text', text: 'two' }] },
    { call: 'B', result: 'Exit code 1', error: true },
  ]);
  const { calls } = readTurnRecord(file).current;
  assert.match(calls[0].result, /one[\s\S]*two/);
  assert.equal(calls[1].isError, true);
});

test('a turn larger than the first read is still found from its start', () => {
  const file = writeTranscript([
    { user: '大量', id: 'big' }, { call: 'Bash', input: { command: 'curl https://shop.example.com' }, result: '2.3.1' },
    ...Array.from({ length: 6 }, () => ({ call: 'Read', input: { file_path: 'f' }, result: 'x'.repeat(50_000) })),
  ]);
  const r = readTurnRecord(file, { firstRead: 64 * 1024 });
  assert.equal(r.complete, true);
  assert.equal(r.current.calls.length, 7);
});

test('a turn whose start is beyond the ceiling says so', () => {
  const file = writeTranscript([{ user: 'q' }, ...Array.from({ length: 6 }, () => ({ call: 'Read', result: 'x'.repeat(50_000) }))]);
  const r = readTurnRecord(file, { firstRead: 64 * 1024, maxRead: 128 * 1024 });
  assert.equal(r.complete, false);
  assert.ok(r.current.calls.length > 0);
});

test('unreadable input is null, a broken line is skipped', () => {
  assert.equal(readTurnRecord('/nonexistent/t.jsonl'), null);
  const file = writeTranscript([{ user: 'q', id: 'a' }]);
  fs.appendFileSync(file, '{broken\n' + transcriptLines([{ call: 'Bash', result: 'ok' }]).map((l) => JSON.stringify(l)).join('\n') + '\n');
  assert.equal(readTurnRecord(file).current.calls.length, 1);
});
