import { test } from 'node:test';
import assert from 'node:assert/strict';
import { anySelectorMatches } from '../hooks/lib/compliance-step.js';

// The owner's ~/.ownmind/judge.json can make checks silent; these tests assert the shipped behaviour.
process.env.OWNMIND_JUDGE_CONFIG = '/nonexistent/ownmind-judge.json';

/**
 * #237 — the local pre-filter must also reach rules tagged for an action the reply says it is
 * about to take.
 *
 * The reply check passes ['respond', 'report'] as its trigger, so a rule tagged only
 * `trigger:commit` used to be reached only when one of its keywords happened to appear in the
 * text. A user whose only relevant rules were commit rules got no check at all on a turn that
 * announced a commit: the pre-filter said nothing matched and the server was never asked. The
 * server now selects these rules too, and this filter only ever declines to ask, so it must
 * agree with the server.
 */
const REPLY = { userPrompts: [], repoRemote: null, trigger: ['respond', 'report'] };

test('a commit-tagged rule matches a reply that announces a commit', () => {
  assert.equal(
    anySelectorMatches([{ tags: ['trigger:commit'] }], { ...REPLY, assistantText: '我來 commit' }),
    true,
  );
});

test('a commit-tagged rule does not match a reply that announces no action', () => {
  assert.equal(
    anySelectorMatches([{ tags: ['trigger:commit'] }], { ...REPLY, assistantText: '我讀完了' }),
    false,
  );
});

test('action tags go through the alias table: trigger:release answers to a deploy', () => {
  assert.equal(
    anySelectorMatches([{ tags: ['trigger:release'] }], { ...REPLY, assistantText: '準備部署' }),
    true,
  );
});

test('an action named only in the user prompt does not count as the reply taking it', () => {
  assert.equal(
    anySelectorMatches([{ tags: ['trigger:commit'] }], {
      ...REPLY, assistantText: '我讀完了', userPrompts: ['之後再 commit'],
    }),
    false,
  );
});

test('existing ways to match are unchanged', () => {
  const ctx = { ...REPLY, assistantText: '我讀完了' };
  assert.equal(anySelectorMatches([{ always_check: true }], ctx), true);
  assert.equal(anySelectorMatches([{ keywords: ['讀完'] }], ctx), true);
  assert.equal(anySelectorMatches([{ keywords: ['changelog'] }], ctx), false);
  assert.equal(anySelectorMatches([{ tags: ['trigger:always'] }], ctx), true);
  assert.equal(anySelectorMatches([{ tags: ['trigger:reply'] }], ctx), true);
  assert.equal(anySelectorMatches([{ tags: ['trigger:deploy'] }], ctx), false);
  assert.equal(anySelectorMatches([], ctx), false);
});
