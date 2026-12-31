/**
 * Issue #242, part 2, second half: the record the Stop hook keeps of replies that say something
 * can only be checked later. Log only during the trial (the maintainer, issue #242): nothing is
 * sent back, nothing is shown, and every failure lets the reply through.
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
import { runLaterCheck } from '../hooks/lib/later-check-step.js';

const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'ownmind-reply-lint.js');
const LATER = '2/14 10:40 之後再查匯入有沒有恢復。';
const ATTENDED = { CLAUDE_CODE_SESSION_ATTENDED: '1' };
const CARD = { title: 'import', not_before: '2027-02-14T10:40:00+08:00' };

function setUp(steps) {
  const dir = tempDir('om-later-check-');
  const transcript = writeTranscript(steps, dir);
  const logFile = path.join(dir, 'later-check.jsonl');
  const stateDir = path.join(dir, 'state');
  const read = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const run = (o = {}) => runLaterCheck({
    transcriptPath: transcript, project: 'daas', env: ATTENDED, logFile, stateDir, ...o,
    payload: { session_id: 's', prompt_id: 'p1', last_assistant_message: steps.at(-1).say, ...o.payload },
  });
  return { run, read, dir, logFile };
}

test('a reply that says it can be checked later, with no card, is recorded as missed', () => {
  const s = setUp([{ user: '部署好了嗎', id: 'p1' }, { call: 'Bash', input: { command: 'git log' }, result: 'x' }, { say: `部署好了。\n${LATER}` }]);
  assert.equal(s.run().action, 'missed');
  const [entry] = s.read();
  assert.equal(entry.action, 'missed');
  assert.equal(entry.session, 's');
  assert.equal(entry.prompt, 'p1');
  assert.equal(entry.project, 'daas');
  assert.equal(entry.after_pushback, undefined);
  assert.deepEqual(entry.sentences, [LATER]);
  assert.match(entry.ts, /^\d{4}-\d{2}-\d{2}T/);
});

test('a card written in the same turn is recorded as covered', () => {
  const s = setUp([{ user: '幫我排', id: 'p1' }, { call: 'mcp__ownmind__ownmind_task_create', input: CARD, result: '{"id":17}' }, { say: LATER }]);
  assert.equal(s.run().action, 'card-this-turn');
  assert.equal(s.read()[0].action, 'card-this-turn');
});

test('a card written in the turn before is found in the transcript', () => {
  const s = setUp([
    { user: '幫我排', id: 'p0' }, { call: 'mcp__ownmind__ownmind_task_create', input: CARD, result: '{"id":17}' }, { say: '卡建好了。' },
    { user: '那之後呢', id: 'p1' }, { say: LATER }]);
  assert.equal(s.run().action, 'card-earlier');
});

test('a schedule made in the turn is found in the transcript', () => {
  const s = setUp([{ user: '幫我排', id: 'p1' },
    { call: 'mcp__scheduled-tasks__create_scheduled_task', input: { taskId: 'import-0214' }, result: 'created' }, { say: LATER }]);
  assert.equal(s.run().action, 'schedule');
});

test('a reply with no later check writes nothing', () => {
  const s = setUp([{ user: '好', id: 'p1' }, { say: '好的，做完了。' }]);
  assert.equal(s.run(), null);
  assert.deepEqual(s.read(), []);
});

test('outside the trial projects, and in a run nobody watches, nothing is recorded', () => {
  const s = setUp([{ user: 'x', id: 'p1' }, { say: LATER }]);
  assert.equal(s.run({ project: 'ownmind' }), null);
  assert.equal(s.run({ project: null }), null);
  assert.equal(s.run({ env: { CLAUDE_CODE_SESSION_ATTENDED: '0' } }), null);
  assert.equal(s.run({ env: { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' } }), null);
  assert.deepEqual(s.read(), []);
});

test('a correction after a pushback is recorded as such, and a sentence already recorded is not recorded again', () => {
  const s = setUp([{ user: 'x', id: 'p1' }, { say: LATER }]);
  assert.equal(s.run().action, 'missed');
  assert.equal(s.run({ payload: { stop_hook_active: true } }), null, 'the same sentence, rewritten after a pushback');
  const correction = '更正：要等 2/21 之後才查得到。';
  assert.equal(s.run({ payload: { stop_hook_active: true, last_assistant_message: correction } }).action, 'missed');
  const entries = s.read();
  assert.equal(entries.length, 2);
  assert.equal(entries[1].after_pushback, true);
  assert.deepEqual(entries[1].sentences, ['更正：要等 2/21 之後才查得到。']);
});

test('the reply is redacted before it is split, so a key with a full stop in it is masked whole', () => {
  const key = 'om_live_fake。fakefakefake1234';
  const s = setUp([{ user: 'x', id: 'p1' }, { say: `明天再查 ${key} 明天再查一次。` }]);
  s.run({ secrets: [key] });
  const entries = s.read();
  // Split first, the full stop inside the key would cut it in two, and neither half would be masked.
  assert.deepEqual(entries.map((e) => e.sentences), [['明天再查 [REDACTED] 明天再查一次。']]);
  const text = JSON.stringify(entries);
  assert.doesNotMatch(text, /fakefakefake1234/);
  assert.doesNotMatch(text, /om_live_fake/);
});

test('a transcript that cannot be read is recorded as unknown, not as missed', () => {
  const s = setUp([{ user: 'x', id: 'p1' }, { say: LATER }]);
  assert.equal(s.run({ transcriptPath: path.join(s.dir, 'missing.jsonl') }).action, 'unknown');
  assert.equal(s.read()[0].action, 'unknown');
});

test('a log file or a mark that cannot be written does not throw', () => {
  const s = setUp([{ user: 'x', id: 'p1' }, { say: LATER }]);
  fs.mkdirSync(s.logFile);
  fs.writeFileSync(path.join(s.dir, 'not-a-dir'), '');
  assert.equal(s.run({ stateDir: path.join(s.dir, 'not-a-dir') }).action, 'missed');
});

// --- through the Stop hook, as Claude Code runs it ------------------------------------------

function stage(steps, { folder = 'daas', off = false } = {}) {
  const home = tempDir('om-later-check-hook-');
  fs.mkdirSync(path.join(home, '.ownmind', 'state'), { recursive: true });
  if (off) {
    fs.writeFileSync(path.join(home, '.ownmind', 'state', 'session-off.json'),
      JSON.stringify({ session_id: 's', off_at: new Date().toISOString(), tick_count: 0 }));
  }
  const project = path.join(home, folder);
  fs.mkdirSync(project, { recursive: true });
  const transcript = writeTranscript(steps, home);
  const fake = fakeClaude({ stdout: JSON.stringify({ why: 'x', own: 'no', covered: 'yes' }) });
  const run = (payload = {}) => spawnSync('node', [HOOK], {
    encoding: 'utf8',
    timeout: 30_000,
    input: JSON.stringify({
      session_id: 's', prompt_id: 'p1', transcript_path: transcript, hook_event_name: 'Stop', stop_hook_active: false,
      cwd: project, last_assistant_message: steps.at(-1).say, ...payload,
    }),
    env: {
      ...process.env, HOME: home, USERPROFILE: home, OWNMIND_LOCALE_FORCE: 'en', OWNMIND_REPLY_LINT_NO_NETWORK: '1',
      CLAUDE_CODE_SESSION_ATTENDED: '1', CLAUDE_PROJECT_DIR: project,
      PATH: `${fake.dir}${path.delimiter}${process.env.PATH}`,
    },
  });
  const logFile = path.join(home, '.ownmind', 'logs', 'later-check.jsonl');
  const read = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  return { run, read };
}

const MISSED = [{ user: '上線了嗎', id: 'p1' }, { call: 'Bash', input: { command: 'git log origin/main' }, result: 'merged' }, { say: `已經合併了。\n${LATER}` }];

test('the hook records the missed card and lets the reply through untouched', () => {
  const s = stage(MISSED);
  const r = s.run();
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout + r.stderr, /later|之後再查/i, 'nothing about it reaches the screen or the AI');
  assert.equal(s.read()[0]?.action, 'missed');
});

test('after a pushback the hook keeps one line for the same sentence', () => {
  const s = stage(MISSED);
  assert.equal(s.run().status, 0);
  assert.equal(s.run({ stop_hook_active: true }).status, 0);
  assert.equal(s.read().length, 1);
});

test('the hook records nothing outside DaaS, or when OwnMind is off for the conversation', () => {
  for (const options of [{ folder: 'ownmind' }, { off: true }]) {
    const s = stage(MISSED, options);
    const r = s.run();
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(s.read(), [], JSON.stringify(options));
  }
});
