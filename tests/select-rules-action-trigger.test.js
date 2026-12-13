import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectRules } from '../src/lib/enforcement/select-rules.js';
import { inferActionTriggers } from '../shared/helpers.js';

/**
 * #237: a reply that announces an action must bring in the rules tagged for that action.
 *
 * The reply check is always sent ['respond', 'report']. A rule tagged only `trigger:commit`
 * was reached only when its own text happened to share a keyword with the reply, so "I'll
 * commit this now" judged none of the rules about what has to happen before a commit.
 */

const REPLY_TRIGGER = ['respond', 'report'];

function reply(assistantText) {
  return { assistantText, userPrompts: [], repoRemote: null, trigger: REPLY_TRIGGER };
}

function standing(i) {
  return {
    id: 100 + i, type: 'iron_rule', title: `standing ${i}`,
    content: `Standing instruction ${i}. `.padEnd(60, 'x'),
    tags: ['trigger:always'], metadata: {}, tier: 'default',
  };
}

function onReplyTag(i) {
  return {
    id: 300 + i, type: 'iron_rule', title: `reply rule ${i}`,
    content: `Answer in plain words (${i}). `.padEnd(60, 'r'),
    tags: ['trigger:respond'], metadata: {}, tier: 'default',
  };
}

// The rule text deliberately shares no word with the replies below: only the tag can reach it.
function onCommitTag(i, { tier = 'default', tag = 'trigger:commit' } = {}) {
  return {
    id: 500 + i, type: 'iron_rule', title: `changelog rule ${i}`,
    content: `Update CHANGELOG, README and FILELIST together (${i}). `.padEnd(60, 'c'),
    tags: [tag], metadata: {}, tier,
  };
}

test('a reply that says it will commit selects a rule tagged only trigger:commit', () => {
  const { selected } = selectRules([onCommitTag(1)], reply('我來 commit'));
  assert.deepEqual(selected.map((r) => r.id), [501]);
});

test('the same rule stays out when the reply announces no action', () => {
  const { selected, dropped } = selectRules([onCommitTag(1)], reply('我讀完了'));
  assert.deepEqual(selected, []);
  assert.deepEqual(dropped, []);
});

test('action matches do not compete with generic reply-tag matches for the six slots', () => {
  const rules = [
    ...Array.from({ length: 17 }, (_, i) => standing(i)),
    ...Array.from({ length: 6 }, (_, i) => onReplyTag(i)),
    onCommitTag(1), onCommitTag(2),
  ];
  const { selected, dropped } = selectRules(rules, reply('Tests pass, I will commit this now.'));
  const ids = selected.map((r) => r.id);
  assert.ok(ids.includes(501) && ids.includes(502), `both commit rules must be judged, got ${ids}`);
  assert.equal(ids.filter((id) => id >= 300 && id < 400).length, 6, 'all six reply rules kept');
  assert.equal(ids.filter((id) => id < 300).length, 17, 'every standing rule is still judged');
  assert.deepEqual(dropped, []);
});

test('action matches have their own cap, and the ones past it are recorded as dropped', () => {
  const rules = Array.from({ length: 8 }, (_, i) => onCommitTag(i));
  const { selected, dropped, budgetExceeded } = selectRules(rules, reply('git commit 之後推上去'));
  assert.equal(selected.length, 6);
  assert.deepEqual(dropped, [506, 507], 'the newest two go, oldest kept');
  assert.equal(budgetExceeded, true);
});

test('within the action cap, a critical rule is picked before an older default one', () => {
  const rules = [
    onCommitTag(1), onCommitTag(2), onCommitTag(3, { tier: 'critical' }),
  ];
  const { selected, dropped } = selectRules(rules, reply('commit now'), { maxActionRules: 2 });
  assert.deepEqual(selected.map((r) => r.id).sort((a, b) => a - b), [501, 503]);
  assert.deepEqual(dropped, [502]);
});

test('the action cap is overridable', () => {
  const rules = Array.from({ length: 3 }, (_, i) => onCommitTag(i));
  const { selected, dropped } = selectRules(rules, reply('commit now'), { maxActionRules: 1 });
  assert.deepEqual(selected.map((r) => r.id), [500]);
  assert.deepEqual(dropped, [501, 502]);
});

test('the character budget still applies to action matches', () => {
  const rules = Array.from({ length: 3 }, (_, i) => onCommitTag(i));
  const { selected, dropped } = selectRules(rules, reply('commit now'), { maxChars: 130 });
  assert.equal(selected.length, 2);
  assert.deepEqual(dropped, [502]);
});

test('a caller that sends trigger commit keeps the six contextual slots, not the action cap', () => {
  const rules = Array.from({ length: 7 }, (_, i) => onCommitTag(i));
  const { selected, dropped } = selectRules(rules,
    { assistantText: 'commit now', userPrompts: [], repoRemote: null, trigger: 'commit' },
    { maxRules: 6, maxActionRules: 1 });
  assert.equal(selected.length, 6);
  assert.deepEqual(dropped, [506]);
});

test('a deploy announced in Chinese reaches a rule tagged with the alias trigger:release', () => {
  const rule = onCommitTag(1, { tag: 'trigger:release' });
  const { selected } = selectRules([rule], reply('準備部署'));
  assert.deepEqual(selected.map((r) => r.id), [501]);
});

test('a standing rule of the same tier is kept ahead of an action match when characters run out', () => {
  const action = { ...onCommitTag(1), content: 'c'.repeat(800) };
  const always = { ...standing(1), content: 's'.repeat(800) };
  const { selected, dropped } = selectRules([always, action], reply('commit now'), { maxChars: 1000 });
  assert.deepEqual(selected.map((r) => r.id), [101]);
  assert.deepEqual(dropped, [501]);
});

test('inferActionTriggers reads the action a reply announces', () => {
  assert.deepEqual(inferActionTriggers('我來 commit'), ['commit']);
  assert.deepEqual(inferActionTriggers('I committed the fix'), ['commit']);
  assert.deepEqual(inferActionTriggers('準備部署到正式機'), ['deploy']);
  assert.deepEqual(inferActionTriggers('Deploying to staging next'), ['deploy']);
  assert.deepEqual(inferActionTriggers('commit, then deploy'), ['commit', 'deploy']);
  assert.deepEqual(inferActionTriggers('releasing v1.34.0 now'), ['deploy']);
  assert.deepEqual(inferActionTriggers('我現在推正式機'), ['deploy']);
  assert.deepEqual(inferActionTriggers('先上測試機'), ['deploy']);
});

test('inferActionTriggers does not read a commit hash, a hook name or "comes online" as an action', () => {
  assert.deepEqual(inferActionTriggers('git log shows commit a7c45a17'), []);
  assert.deepEqual(inferActionTriggers('the pre-commit hook failed'), []);
  assert.deepEqual(inferActionTriggers('使用者上線後會看到'), []);
});

test('inferActionTriggers does not read a release branch name or release notes as a deploy', () => {
  assert.deepEqual(inferActionTriggers('the fix is on release/v1.33.19'), []);
  assert.deepEqual(inferActionTriggers('see the release notes'), []);
});

test('inferActionTriggers returns nothing for a reply that announces no action', () => {
  assert.deepEqual(inferActionTriggers('我讀完了'), []);
  assert.deepEqual(inferActionTriggers('our commitment to the schedule'), []);
  assert.deepEqual(inferActionTriggers(''), []);
  assert.deepEqual(inferActionTriggers(undefined), []);
});
