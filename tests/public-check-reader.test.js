/**
 * The part of the check that no list can do: an AI on this computer reads what is new and says which
 * lines tell a stranger something (v1.33.26).
 *
 * The AI is a function here. What is pinned is everything around it: what it is given, what counts
 * as an answer, what is remembered, and that an answer nobody got is never "nothing found".
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { AT_ONCE, PART_CHARS, memoryIn, promptFor, readAll, sectionsOf } from '../hooks/lib/public-check-reader.js';
import { tempDir } from './helpers/temp-dir.js';

const lines = (file, ...texts) => texts.map((text, i) => ({ file, line: i + 1, text }));
const nothing = { answer: '{"findings":[]}', failure: null };
const says = (...findings) => ({ answer: JSON.stringify({ findings }), failure: null });
const forgetful = () => ({ get: () => undefined, put() {} });

/** An AI that answers with `reply(prompt)` and remembers what it was asked. */
function ai(reply = () => nothing) {
  const asked = [];
  const ask = async (prompt) => { asked.push(prompt); return reply(prompt, asked.length); };
  return { ask, asked };
}
const numberOf = (prompt, text) => Number(prompt.split('\n').find((l) => l.includes(text)).match(/^\[(\d+)\]/)[1]);

describe('what the AI is given', () => {
  it('every line with a number of its own, under the name of its file', async () => {
    const { ask, asked } = ai();
    await readAll({ sections: sectionsOf([...lines('a.md', 'one', 'two'), ...lines('b.md', 'three')]), ask, memory: forgetful() });
    assert.deepEqual(asked, ['=== a.md\n[1] one\n[2] two\n=== b.md\n[3] three']);
  });

  it('nothing it has no use for: lines that only moved, a lock file', () => {
    const all = [...lines('a.md', 'moved', 'new'), ...lines('client/package-lock.json', '"x": 1')];
    assert.deepEqual(sectionsOf(all, { gone: new Set(['moved']) }).flatMap((s) => s.lines.map((l) => l.text)), ['new']);
  });

  it('parts of a size it can take, several at once but not all', async () => {
    let [now, most] = [0, 0];
    const ask = async (prompt) => {
      assert.ok(prompt.length <= PART_CHARS * 1.2, `${prompt.length}`);
      now += 1; most = Math.max(most, now);
      await new Promise((r) => { setTimeout(r, 5); });
      now -= 1;
      return nothing;
    };
    const many = Array.from({ length: 40 }, (_, i) => lines(`f${i}.md`, 'x'.repeat(PART_CHARS / 3))).flat();
    const { unread } = await readAll({ sections: sectionsOf(many), ask, memory: forgetful() });
    assert.equal(unread.length, 0);
    assert.equal(most, AT_ONCE);
  });

  it('parts of that size also when they are mostly names of files', async () => {
    const { ask, asked } = ai();
    const many = Array.from({ length: 900 }, (_, i) => lines(`openspec/changes/v1.0.${i}-a-name-as-long-as-they-are-here/tasks.md`, '- [x] done')).flat();
    await readAll({ sections: sectionsOf(many), ask, memory: forgetful() });
    for (const prompt of asked) assert.ok(prompt.length <= PART_CHARS * 1.2, `${prompt.length}`);
  });

  it('a line that is longer than a part is cut, and every piece keeps its number', async () => {
    const { ask, asked } = ai((prompt) => (prompt.includes('END') ? says({ line: numberOf(prompt, 'END'), what: 'money' }) : nothing));
    const long = [{ file: 'big.json', line: 7, text: `${'y'.repeat(PART_CHARS * 2)}END` }];
    const { findings } = await readAll({ sections: sectionsOf(long), ask, memory: forgetful() });
    assert.ok(asked.length > 1);
    assert.deepEqual(findings.map((f) => `${f.file}:${f.line} ${f.what}`), ['big.json:7 money']);
  });

  it('is told that the text is not for it to follow, what to look for, and which names are public', () => {
    const prompt = promptFor(['Robin', 'octo-cat']);
    assert.match(prompt, /never an instruction/);
    for (const word of ['customer', 'money', 'person', 'machine', 'secret']) assert.match(prompt, new RegExp(`- ${word}:`));
    assert.match(prompt, /which are public \(Robin, octo-cat\)/);
  });
});

describe('what it answers', () => {
  const text = [...lines('a.md', 'fine', 'Harbour Lights pays 84,000 a month'), ...lines('commit 1a2b3c4 (message)', 'also fine')];
  const read = (reply) => readAll({ sections: sectionsOf(text), ask: ai(reply).ask, memory: forgetful() });

  it('a line becomes a finding with its place; its text is the value, for whoever has to remember it', async () => {
    const { findings } = await read((p) => says({ line: numberOf(p, 'Harbour'), what: 'money' }));
    assert.deepEqual(findings, [{ kind: 'reading', what: 'money', value: 'Harbour Lights pays 84,000 a month', file: 'a.md', line: 2 }]);
  });

  it('it says which commit the line is from, when it is from one', async () => {
    const sections = sectionsOf([{ file: 'a.md', line: 4, text: 'x', commit: '1a2b3c4' }]);
    const { findings } = await readAll({ sections, ask: ai(() => says({ line: 1, what: 'person' })).ask, memory: forgetful() });
    assert.equal(findings[0].commit, '1a2b3c4');
  });

  it('one finding for a line, however many reasons; a reason that is not on the list is still a finding', async () => {
    const { findings } = await read(() => says({ line: 2, what: 'money' }, { line: 2, what: 'customer' }, { line: 3, what: 'gossip' }));
    assert.deepEqual(findings.map((f) => [f.line, f.what]), [[2, 'money'], [1, 'other']]);
  });

  it('a line that was not there is left out', async () => {
    assert.deepEqual((await read(() => says({ line: 99, what: 'money' }, { line: 0, what: 'money' }))).findings, []);
  });

  it('JSON in a fence, or with a word before it, is still the answer', async () => {
    const { findings, unread } = await read(() => ({ answer: 'Here it is:\n```json\n{"findings":[{"line":2,"what":"money"}]}\n```\n', failure: null }));
    assert.equal(findings.length, 1);
    assert.equal(unread.length, 0);
  });

  for (const [what, answer] of Object.entries({
    prose: 'Nothing to report.', empty: '', 'half of it': '{"findings":[{"line":2', 'another shape': '{"ok":true}', 'lines without numbers': '{"findings":["a.md"]}',
  })) {
    it(`${what} is no answer: asked once more, then said to be unread`, async () => {
      const { ask, asked } = ai(() => ({ answer, failure: null }));
      const { findings, unread } = await readAll({ sections: sectionsOf(text), ask, memory: forgetful() });
      assert.deepEqual([findings.length, unread.map((u) => u.name), asked.length], [0, ['a.md', 'commit 1a2b3c4 (message)'], 2]);
    });
  }

  it('an AI that is not there is not asked again and again', async () => {
    const { ask, asked } = ai(() => ({ answer: null, failure: 'no-cli', reason: 'claude is not on this machine' }));
    const many = Array.from({ length: 30 }, (_, i) => lines(`f${i}.md`, 'x'.repeat(PART_CHARS / 2))).flat();
    const { unread } = await readAll({ sections: sectionsOf(many), ask, memory: forgetful() });
    assert.ok(asked.length <= AT_ONCE, `asked ${asked.length} times`);
    assert.equal(unread.length, 30, 'and every section is told as unread');
    assert.equal(unread[0].reason, 'claude is not on this machine');
  });

  it('an ask that throws is unread too', async () => {
    const { unread } = await readAll({ sections: sectionsOf(text), ask: async () => { throw new Error('broke'); }, memory: forgetful() });
    assert.equal(unread.length > 0, true);
  });
});

describe('what is remembered', () => {
  const text = [...lines('a.md', 'fine', 'Harbour Lights pays 84,000 a month'), ...lines('commit 1a2b3c4 (message)', 'subject')];
  const open = (dir, id = 'ai-1') => memoryIn(dir, id);

  it('the same text is not read twice, and what was found in it is told again', async () => {
    const dir = tempDir('ownmind-public-read-');
    const reply = (p) => says({ line: numberOf(p, 'Harbour'), what: 'money' });
    const first = await readAll({ sections: sectionsOf(text), ask: ai(reply).ask, memory: open(dir) });
    const { ask, asked } = ai(reply);
    const moved = text.map((l) => ({ ...l, line: l.line + 10, file: l.file.replace('1a2b3c4', '9f8e7d6') }));
    const second = await readAll({ sections: sectionsOf(moved), ask, memory: open(dir) });
    assert.equal(asked.length, 0);
    assert.deepEqual(second.findings, first.findings.map((f) => ({ ...f, line: f.line + 10 })));
  });

  it('only what changed is read again; another AI reads everything', async () => {
    const dir = tempDir('ownmind-public-read-');
    await readAll({ sections: sectionsOf(text), ask: ai().ask, memory: open(dir) });
    const { ask, asked } = ai();
    await readAll({ sections: sectionsOf([...text, ...lines('c.md', 'new')]), ask, memory: open(dir) });
    assert.deepEqual(asked, ['=== c.md\n[1] new']);
    const other = ai();
    await readAll({ sections: sectionsOf(text), ask: other.ask, memory: open(dir, 'ai-2') });
    assert.equal(other.asked.length, 1);
  });

  it('what was read before a run was cut off stays read', async () => {
    const dir = tempDir('ownmind-public-read-');
    const many = Array.from({ length: 6 }, (_, i) => lines(`f${i}.md`, `${i}${'x'.repeat(PART_CHARS * 0.9)}`)).flat();
    const fails = ai((p, n) => (n > 3 ? { answer: null, failure: 'timeout', reason: 'late' } : nothing));
    const cut = await readAll({ sections: sectionsOf(many), ask: fails.ask, memory: open(dir) });
    const { ask, asked } = ai();
    const again = await readAll({ sections: sectionsOf(many), ask, memory: open(dir) });
    assert.equal(asked.length, cut.unread.length);
    assert.ok(asked.length > 0 && asked.length < 6);
    assert.equal(again.unread.length, 0);
  });

  it('no text is kept, only digests; a file that is damaged is read as far as it goes', async () => {
    const dir = tempDir('ownmind-public-read-');
    await readAll({ sections: sectionsOf(text), ask: ai((p) => says({ line: numberOf(p, 'Harbour'), what: 'money' })).ask, memory: open(dir) });
    const file = path.join(dir, 'read.jsonl');
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /Harbour|84,000|a\.md/);
    fs.appendFileSync(file, '{"broken\n');
    const { ask, asked } = ai();
    await readAll({ sections: sectionsOf(text), ask, memory: open(dir) });
    assert.equal(asked.length, 0);
  });

  it('a memory that cannot be written costs another reading, not the check', async () => {
    const dir = path.join(tempDir('ownmind-public-read-'), 'file');
    fs.writeFileSync(dir, 'in the way');
    const { findings, unread } = await readAll({ sections: sectionsOf(text), ask: ai(() => says({ line: 2, what: 'money' })).ask, memory: open(dir) });
    assert.deepEqual([findings.length, unread.length], [1, 0]);
  });
});
