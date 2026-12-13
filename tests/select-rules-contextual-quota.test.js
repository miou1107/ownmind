import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectRules } from '../src/lib/enforcement/select-rules.js';

/**
 * #231: standing rules must not crowd out the rules that match what is happening now.
 *
 * Measured on the account that has the judge on: 17 rules are marked to be judged every turn,
 * and together they run to about 27,000 characters. The count cap of 6 used to count those 17
 * as well, so every contextual match - the rule about commits when the assistant commits - was
 * dropped on every turn, silently. The character budget was saturated by the same 17, so
 * lifting the count cap alone would not have been enough either.
 */

function standing(i, { tier = 'default', size = 60 } = {}) {
  return {
    id: 100 + i, type: 'iron_rule', code: `IR-${100 + i}`, title: `standing ${i}`,
    content: `Standing instruction ${i}. `.padEnd(size, 'x'),
    tags: ['trigger:always'], metadata: {}, tier,
  };
}

function onCommit(i, { tier = 'default', size = 60 } = {}) {
  return {
    id: 500 + i, type: 'iron_rule', code: `IR-${500 + i}`, title: `commit rule ${i}`,
    content: `Update the docs before every commit (${i}). `.padEnd(size, 'y'),
    tags: ['trigger:commit'], metadata: {}, tier,
  };
}

const COMMIT_TURN = {
  assistantText: 'Committing the fix now.', userPrompts: [], repoRemote: null, trigger: 'commit',
};

test('17 standing rules no longer evict the two rules about commits', () => {
  const rules = [
    ...Array.from({ length: 17 }, (_, i) => standing(i)),
    onCommit(1), onCommit(2),
  ];
  const { selected, dropped } = selectRules(rules, COMMIT_TURN);
  const ids = selected.map((r) => r.id);
  assert.ok(ids.includes(501) && ids.includes(502),
    `both commit rules must be judged, got ${ids}`);
  assert.equal(ids.filter((id) => id < 500).length, 17, 'every standing rule is still judged');
  assert.deepEqual(dropped, []);
});

test('the count cap applies to contextual matches only', () => {
  const rules = [
    ...Array.from({ length: 17 }, (_, i) => standing(i)),
    ...Array.from({ length: 8 }, (_, i) => onCommit(i)),
  ];
  const { selected, dropped, budgetExceeded } = selectRules(rules, COMMIT_TURN, { maxRules: 6 });
  assert.equal(selected.filter((r) => r.id >= 500).length, 6);
  assert.equal(selected.filter((r) => r.id < 500).length, 17);
  assert.equal(dropped.length, 2, 'the two contextual matches past the cap are recorded');
  assert.equal(budgetExceeded, true);
});

// What the reply check actually sends: the hook always labels a reply ['respond', 'report'],
// so a rule about commits reaches the judge through its keywords, not through trigger:commit.
const REPLY_TURN = {
  assistantText: 'Done. I ran git commit and pushed the branch.',
  userPrompts: [], repoRemote: null, trigger: ['respond', 'report'],
};

function onKeyword(i, { tier = 'default', size = 60 } = {}) {
  return {
    id: 600 + i, type: 'iron_rule', code: `IR-${600 + i}`, title: `commit keyword rule ${i}`,
    content: `Update the docs before every commit (${i}). `.padEnd(size, 'k'),
    tags: [], metadata: { enforcement: { keywords: ['git commit'] } }, tier,
  };
}

function onReplyTag(i, { tier = 'default', size = 60 } = {}) {
  return {
    id: 700 + i, type: 'iron_rule', code: `IR-${700 + i}`, title: `reply rule ${i}`,
    content: `Reply in plain words (${i}). `.padEnd(size, 'r'),
    tags: ['trigger:reply'], metadata: {}, tier,
  };
}

test('on a real reply turn, a keyword match survives a saturated character budget', () => {
  // The production shape: 17 standing rules of about 1,600 characters each already exceed the
  // 20,000-character budget on their own.
  const rules = [
    ...Array.from({ length: 17 }, (_, i) => standing(i, { size: 1600 })),
    onKeyword(1, { size: 1500 }),
  ];
  const { selected, dropped } = selectRules(rules, REPLY_TURN);
  assert.ok(selected.some((r) => r.id === 601),
    `the commit keyword rule must be judged, got ${selected.map((r) => r.id)}`);
  assert.ok(dropped.length > 0, 'standing rules that did not fit are recorded');
  assert.ok(dropped.every((id) => id < 500));
});

test('a reply-tag match waits behind standing rules of the same tier', () => {
  // ['respond', 'report'] matches a large share of all rules on every reply, so a tag match
  // there is not a signal about this turn. The rules the user marked "every turn" come first.
  const rules = [
    standing(1, { size: 800 }), standing(2, { size: 800 }),
    onReplyTag(1, { size: 800 }),
  ];
  const { selected, dropped } = selectRules(rules, REPLY_TURN, { maxChars: 1700 });
  assert.deepEqual(selected.map((r) => r.id), [101, 102]);
  assert.deepEqual(dropped, [701]);
});

test('a slot the character budget frees goes to the next contextual match that fits', () => {
  const huge = onKeyword(1, { size: 5000 });
  const small = onKeyword(2, { size: 100 });
  const { selected, dropped } = selectRules([huge, small], REPLY_TURN, { maxRules: 1, maxChars: 1000 });
  assert.deepEqual(selected.map((r) => r.id), [602]);
  assert.deepEqual(dropped, [601]);
});

test('when the characters run out, a critical rule is kept ahead of an older default one', () => {
  // Rule ids grow with age, so ordering by id alone dropped the newest rules first - including
  // a critical one the user had just added.
  const old = standing(1, { tier: 'default', size: 800 });
  const newer = { ...standing(90, { tier: 'critical', size: 800 }) };
  const { selected, dropped } = selectRules([old, newer], COMMIT_TURN, { maxChars: 1000 });
  assert.deepEqual(selected.map((r) => r.id), [190]);
  assert.deepEqual(dropped, [101]);
});

test('a critical standing rule is kept ahead of a default contextual match', () => {
  const critical = standing(1, { tier: 'critical', size: 800 });
  const commit = onCommit(1, { tier: 'default', size: 800 });
  const { selected, dropped } = selectRules([commit, critical], COMMIT_TURN, { maxChars: 1000 });
  assert.deepEqual(selected.map((r) => r.id), [101]);
  assert.deepEqual(dropped, [501]);
});

test('within the count cap, critical contextual matches are picked before default ones', () => {
  const rules = [
    onCommit(1, { tier: 'default' }), onCommit(2, { tier: 'default' }),
    onCommit(3, { tier: 'critical' }),
  ];
  const { selected, dropped } = selectRules(rules, COMMIT_TURN, { maxRules: 2 });
  assert.deepEqual(selected.map((r) => r.id).sort((a, b) => a - b), [501, 503]);
  assert.deepEqual(dropped, [502]);
});

test('a missing or unknown tier is treated as default, not as critical', () => {
  const unknown = { ...standing(1, { size: 800 }), tier: undefined };
  const critical = standing(2, { tier: 'critical', size: 800 });
  const { selected } = selectRules([unknown, critical], COMMIT_TURN, { maxChars: 1000 });
  assert.deepEqual(selected.map((r) => r.id), [102]);
});
