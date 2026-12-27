/**
 * What is said when something was stopped (v1.33.26): to the person, in their language, what kind of
 * thing and where; to the AI, what to do about it. Never the thing itself.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { forTheAi, forThePerson } from '../hooks/lib/public-check-report.js';
import { KINDS } from '../shared/public-check.js';
import { NOT_CHECKED } from '../hooks/lib/public-check.js';

const found = (kind, more = {}) => ({ kind, value: 'Harbour-Lights-84000', file: 'docs/a.md', line: 7, commit: '1a2b3c4', ...more });
beforeEach(() => { process.env.OWNMIND_LOCALE_FORCE = 'en'; });
afterEach(() => { delete process.env.OWNMIND_LOCALE_FORCE; });

describe('to the person', () => {
  it('kind and place, one line for each kind, and that nothing has been sent', () => {
    const said = forThePerson([found('person'), found('person', { file: 'b.md', line: 2 }), found('reading', { what: 'money' })], { id: '1a2b3c4d' });
    assert.match(said, /a colleague's name: docs\/a\.md:7 \(1a2b3c4\), b\.md:2 \(1a2b3c4\)/);
    assert.match(said, /an amount or the terms of a contract: docs\/a\.md:7/);
    assert.match(said, /Nothing has been sent/);
    assert.match(said, /reply "yes"/);
  });

  it('in their language', () => {
    process.env.OWNMIND_LOCALE_FORCE = 'zh';
    const said = forThePerson([found('person'), found('person', { file: 'b{line}.md', line: 0 })], { id: '1a2b3c4d' });
    assert.match(said, /同仁的名字：docs\/a\.md 第 7 行（提交 1a2b3c4）、b\{line\}\.md（提交 1a2b3c4）/);
    assert.match(said, /你回「可以」/);
  });

  it('every kind there is has words of its own, in all three languages', () => {
    const kinds = [...KINDS, ...NOT_CHECKED].map((kind) => found(kind))
      .concat(['customer', 'money', 'person', 'machine', 'secret', 'other'].map((what) => found('reading', { what })));
    for (const locale of ['en', 'zh', 'ja']) {
      process.env.OWNMIND_LOCALE_FORCE = locale;
      for (const f of kinds) assert.doesNotMatch(forThePerson([f], { id: '1a2b3c4d' }), /public\./, `${locale} ${f.kind} ${f.what ?? ''}`);
    }
  });

  it('when only part of it could not be checked, it says that instead', () => {
    assert.match(forThePerson([found('unread')], { id: '1' }), /could not be checked/);
    assert.match(forThePerson([found('unread'), found('person')], { id: '1' }), /because it holds/);
  });

  it('a hundred places are not a hundred lines', () => {
    const many = Array.from({ length: 100 }, (_, i) => found('email', { line: i }));
    assert.ok(forThePerson(many, { id: '1' }).split('\n').length < 10);
    assert.match(forThePerson(many, { id: '1' }), /and 9\d more/);
  });

  it('first and last name on one line are one place', () => {
    assert.match(forThePerson([found('person'), found('person', { value: 'Stone' })], { id: '1' }), /a colleague's name: docs\/a\.md:7 \(1a2b3c4\)$/m);
  });

  it('what is nowhere in particular gets a line without a place', () => {
    assert.match(forThePerson([found('list_unavailable', { file: '', line: 0, commit: undefined, reason: 'HTTP 500' })], { id: '1' }), /^ {2}\u2022 names, keys and passwords that were not compared$/m);
  });

  it('at a terminal there is nobody to say yes to, so it names the command, and the reason', () => {
    const said = forThePerson([found('person'), found('unread', { reason: 'claude is not here' })], { id: '1a2b3c4d', atTerminal: true });
    assert.match(said, /--allow 1a2b3c4d/);
    assert.match(said, /docs\/a\.md:7 \(1a2b3c4\) claude is not here/);
    assert.doesNotMatch(said, /reply "yes"/);
  });
});

describe('to the AI', () => {
  it('change the commit, not a later one; ask the person; the command for after a yes', () => {
    const said = forTheAi([found('person')], { id: '1a2b3c4d', how: 'push' });
    assert.match(said, /a new commit on top does not help/i);
    assert.match(said, /1a2b3c4/);
    assert.match(said, /only after they have said yes/i);
    assert.match(said, /in a message.*not in a question box/i);
    assert.match(said, /node "\$HOME\/\.ownmind\/hooks\/ownmind-public-check\.js" --allow 1a2b3c4d/);
  });
  it('every place, also those the person is only told the number of', () => {
    const many = Array.from({ length: 40 }, (_, i) => found('email', { line: i + 1 }));
    const said = forThePerson(many, { id: '1' }) + forTheAi(many, { id: '1', how: 'push' });
    for (let line = 1; line <= 40; line += 1) assert.match(said, new RegExp(`docs/a\\.md:${line}\\b`), String(line));
    const thousands = Array.from({ length: 5000 }, (_, i) => found('email', { line: i + 1 }));
    assert.ok(forTheAi(thousands, { id: '1', how: 'push' }).length < 6000);
  });
  it('a commit that is public already cannot be changed any more', () => {
    const said = forTheAi([found('reading', { what: 'money', published: true })], { id: '1', how: 'push' });
    assert.doesNotMatch(said, /amend/);
    assert.match(said, /on GitHub already \(1a2b3c4\)/);
  });
  it('a post has no commits to change', () => {
    assert.doesNotMatch(forTheAi([found('person', { commit: undefined })], { id: '1', how: 'post' }), /commit on top/);
  });
  it('the reason why something was not checked', () => {
    assert.match(forTheAi([found('unread', { reason: 'claude is not on this machine' })], { id: '1', how: 'push' }), /claude is not on this machine/);
  });
});

it('what was found is in neither', () => {
  const all = [...KINDS, ...NOT_CHECKED, 'reading'].map((kind) => found(kind, kind === 'reading' ? { what: 'money' } : {}));
  for (const how of ['push', 'post']) assert.doesNotMatch(forTheAi(all, { id: '1', how }) + forThePerson(all, { id: '1' }), /Harbour|84000/);
});
