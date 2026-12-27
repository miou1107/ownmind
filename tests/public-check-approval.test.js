/**
 * What was stopped on its way to the public repository goes out when a person says so (v1.33.26).
 *
 * "If it is a false alarm, only I decide, not the AI." So the answer is read where a person's words
 * are written down, the transcript, and what is let through is this content and no other.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { approvalsIn, personSaidYes, saysYes } from '../hooks/lib/public-check-approval.js';
import { tempDir } from './helpers/temp-dir.js';

const finding = (value, kind = 'person', line = 3) => ({ kind, value, file: 'a.md', line });
const store = (dir = tempDir('ownmind-public-yes-')) => ({ dir, open: () => approvalsIn(dir) });
const MINUTE = 60_000;

describe('a yes', () => {
  for (const text of ['可以', '可以。', '可以的', '好', '好的', '好，放行', '放行', '可以放行', '可以公開', '同意', '沒問題', '沒關係', '是', '對', 'ok', 'OK!', 'yes', 'Yes, it is made up',
    'go', 'gogo', '\uff27\uff2f', 'sure', '可以，這是假資料', '可以 都是範例', 'はい', '没问题',
    '可以推上去', '可以推上去了', '可以上', '推吧', '放行吧', '同意放行', '同意公開', '確定', '確認', '確定可以公開', '沒關係可以公開', '公開沒關係', '嗯，可以', 'ok的', 'OK 推上去',
    'yes it is fine', 'yes go ahead', 'ok go', 'go ahead', 'yes please', "that's fine", 'confirmed',
    '可以，這只是範例', 'yes, only an example', 'ok的，可以']) {
    it(`"${text}" is one`, () => assert.equal(saysYes(text), true));
  }
  for (const text of ['', '不可以', '不行', '可以嗎', '可以嗎？', '好像不對', '好奇怪', '等等', '先不要', '可以，但是先改掉電話', '好，換成假的', '這是什麼', '為什麼擋', '拿掉', 'no', 'not yet', 'ok but remove the phone number',
    'yes?', '的', '嗯', '嗯。', '嗯嗯', '可以，只推第一個', '可以，除了電話', '可以，如果是假的', '可以，記得通知大家', 'yes once the name is gone', 'yes if it is made up', 'ok only the first one', 'ok fix it then', 'go to the next file', 'allow list is wrong', 'approve the pull request', '好像不行', '可以公開的部分先推', '確定嗎', '確認一下', '推上去之後要記得通知 Sam', '可以幫我看一下排程', '發版', `可以 ${'這是假資料 '.repeat(20)}`]) {
    it(`"${text.slice(0, 24)}" is none`, () => assert.equal(saysYes(text), false));
  }
});

describe('who said it, and when', () => {
  const now = Date.parse('2026-12-27T04:00:00Z');
  const at = (minutes) => new Date(now + minutes * MINUTE).toISOString();
  function transcript(...entries) {
    const file = path.join(tempDir('ownmind-public-talk-'), 't.jsonl');
    fs.writeFileSync(file, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`);
    return file;
  }
  const typed = (text, minutes, more = {}) => ({ type: 'user', uuid: 'a1b2c3d4-0000-4000-8000-000000000001', timestamp: at(minutes), origin: { kind: 'human' }, message: { role: 'user', content: text }, ...more });
  const tool = (minutes) => ({ type: 'user', uuid: 'a1b2c3d4-0000-4000-8000-000000000002', timestamp: at(minutes), message: { role: 'user', content: [{ type: 'tool_result', content: '可以' }] } });
  const asked = now - 10 * MINUTE;
  const said = (...entries) => personSaidYes({ transcriptPath: transcript(...entries), askedAt: asked, now });

  it('a person, after the question', () => assert.equal(said(typed('可以', -5), tool(-1)), typed('', 0).uuid));
  it('not before the question', () => assert.equal(said(typed('可以', -20)), null));
  it('not when something else was said last', () => assert.equal(said(typed('可以', -5), typed('等一下', -2)), null));
  it('not when it is a tool, another session or a timer that says so', () => {
    assert.equal(said(typed('改好了嗎', -20), tool(-1)), null);
    assert.equal(said(typed('可以', -5, { origin: { kind: 'peer' } })), null);
    assert.equal(said(typed('可以', -5, { origin: { kind: 'task-notification' }, turnOrigin: 'scheduled' })), null);
  });
  it('not hours later', () => {
    assert.equal(personSaidYes({ transcriptPath: transcript(typed('可以', -180)), askedAt: now - 200 * MINUTE, now }), null);
  });
  it('not without a transcript, or with one that cannot be read', () => {
    assert.equal(personSaidYes({ transcriptPath: undefined, askedAt: asked, now }), null);
    assert.equal(personSaidYes({ transcriptPath: '/nowhere/t.jsonl', askedAt: asked, now }), null);
    const broken = path.join(tempDir('ownmind-public-talk-'), 't.jsonl');
    fs.writeFileSync(broken, '{"type":"user", half\n');
    assert.equal(personSaidYes({ transcriptPath: broken, askedAt: asked, now }), null);
  });
});

describe('what it lets through', () => {
  it('this content, wherever it stands, and nothing else', () => {
    const s = store();
    const id = s.open().ask([finding('Harbour Lights')]);
    s.open().confirm(id);
    assert.deepEqual(s.open().allow(id), { count: 1 });
    const later = s.open();
    assert.equal(later.allowed({ ...finding('Harbour Lights'), line: 99, file: 'b.md' }), true, 'a line that moved is not asked about again');
    assert.equal(later.allowed(finding('Harbour Lamps')), false);
    assert.equal(later.allowed(finding('Harbour Lights', 'reading')), false, 'as something else it is another question');
  });

  it('nothing without the mark the hook puts there when it has seen the yes', () => {
    const s = store();
    const id = s.open().ask([finding('x')]);
    assert.deepEqual(s.open().allow(id), { refused: 'not-confirmed' });
    assert.equal(s.open().allowed(finding('x')), false);
  });

  it('a mark somebody wrote by hand is none', () => {
    const s = store();
    const id = s.open().ask([finding('x')]);
    const file = path.join(s.dir, 'public-check', `question-${id}.json`);
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), yes: { at: Date.now(), mac: 'f'.repeat(64) } }));
    assert.deepEqual(s.open().allow(id), { refused: 'not-confirmed' });
  });

  it('a mark is good for a few minutes and for one use', () => {
    const s = store();
    const id = s.open().ask([finding('x')]);
    s.open().confirm(id, { at: Date.now() - 20 * MINUTE });
    assert.deepEqual(s.open().allow(id), { refused: 'not-confirmed' });
    s.open().confirm(id);
    assert.deepEqual(s.open().allow(id), { count: 1 });
    assert.deepEqual(s.open().allow(id), { refused: 'unknown' });
  });

  it('one yes answers one question, however often it is asked with it', () => {
    const s = store();
    const [first, second] = [s.open().ask([finding('x')]), s.open().ask([finding('y')])];
    assert.equal(s.open().confirm(first, { message: 'm-1' }), true);
    assert.equal(s.open().confirm(first, { message: 'm-1' }), true, 'the command may be run twice');
    assert.equal(s.open().confirm(second, { message: 'm-1' }), false);
    assert.deepEqual(s.open().allow(second), { refused: 'not-confirmed' });
    assert.equal(s.open().confirm(second, { message: 'm-2' }), true);
    assert.deepEqual(s.open().allow(second), { count: 1 });
  });

  it('a person at a terminal needs no mark', () => {
    const s = store();
    const id = s.open().ask([finding('x'), finding('y')]);
    assert.deepEqual(s.open().allow(id, { atTerminal: true }), { count: 2 });
  });

  it('a question nobody asked, or an id that is a path, is unknown', () => {
    const s = store();
    for (const id of ['00000000', '../../../etc', '', undefined]) assert.deepEqual(s.open().allow(id, { atTerminal: true }), { refused: 'unknown' });
  });
});

describe('the question', () => {
  it('is the same for the same findings, and keeps the time it was first asked', () => {
    const s = store();
    const first = s.open().ask([finding('x'), finding('y')], Date.now() - 5 * MINUTE);
    const { askedAt } = s.open().question(first);
    assert.equal(s.open().ask([finding('y'), finding('x')]), first);
    assert.equal(s.open().question(first).askedAt, askedAt, 'a second try must not make the answer look too early');
    assert.notEqual(s.open().ask([finding('x')]), first);
  });

  it('is asked anew the next day', () => {
    const s = store();
    const id = s.open().ask([finding('x')], Date.now() - 25 * 60 * MINUTE);
    s.open().ask([finding('x')]);
    assert.ok(Date.now() - s.open().question(id).askedAt < MINUTE);
  });

  it('is written down without what was found', () => {
    const s = store();
    const id = s.open().ask([finding('Harbour Lights')]);
    s.open().confirm(id);
    s.open().allow(id);
    s.open().ask([finding('Harbour Lights'), finding('0912')]);
    for (const f of fs.readdirSync(path.join(s.dir, 'public-check'))) assert.doesNotMatch(fs.readFileSync(path.join(s.dir, 'public-check', f), 'utf8'), /Harbour|0912/, f);
  });

  it('a damaged list of what was allowed lets nothing through', () => {
    const s = store();
    const id = s.open().ask([finding('x')]);
    s.open().allow(id, { atTerminal: true });
    fs.writeFileSync(path.join(s.dir, 'public-check', 'allowed.json'), '{"half');
    assert.equal(s.open().allowed(finding('x')), false);
  });
});
