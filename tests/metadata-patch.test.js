// Issue #229: the pure helpers behind merged metadata updates and merges.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitMetadataPatch, previewMetadataPatch, inheritableMetadata } from '../src/utils/metadata-patch.js';

test('splitMetadataPatch: null means remove, every other value means set', () => {
  assert.deepEqual(splitMetadataPatch({ a: 1, b: null, c: false, d: [] }), { set: { a: 1, c: false, d: [] }, remove: ['b'] });
  assert.deepEqual(splitMetadataPatch({}), { set: {}, remove: [] });
});

test('previewMetadataPatch: sent keys win, removed keys go, stored non-objects count as empty', () => {
  assert.deepEqual(previewMetadataPatch({ a: 1, b: 2, c: 3 }, { set: { b: 20 }, remove: ['c'] }), { a: 1, b: 20 });
  assert.deepEqual(previewMetadataPatch(null, { set: { a: 1 }, remove: [] }), { a: 1 });
  assert.deepEqual(previewMetadataPatch('text', { set: {}, remove: ['a'] }), {});
});

test('inheritableMetadata: only keys the kept row lacks, never row history', () => {
  const dropped = { verification: { mode: 'x' }, origin_context: { event: 'dropped' }, stats: { n: 1 }, machine: 'm', gone: null };
  assert.deepEqual(inheritableMetadata(dropped, { origin_context: { event: 'kept' } }), {
    verification: { mode: 'x' },
  });
  assert.deepEqual(inheritableMetadata('text', {}), {});
});

test('inheritableMetadata: grouped keys move whole or not at all', () => {
  const tip = { user_invocable: true, invocation_hint: 'Ask', invocation_projects: ['demo'] };
  assert.deepEqual(inheritableMetadata(tip, {}), tip);
  assert.deepEqual(inheritableMetadata(tip, { invocation_hint: 'Kept' }), {});
  const skills = { required_skills: ['a'], required_skills_source: 'manual' };
  assert.deepEqual(inheritableMetadata(skills, {}), skills);
  assert.deepEqual(inheritableMetadata(skills, { required_skills: ['b'] }), {});
});
