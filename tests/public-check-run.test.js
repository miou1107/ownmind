/**
 * The check as a whole: compare, read, ask, remember (v1.33.26).
 *
 * The server and the AI are functions here; tests/public-check-push.test.js runs the real processes.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { checkPublic, fetchList, publicWords, readTerms } from '../hooks/lib/public-check.js';
import { buildList } from '../shared/public-check.js';
import { tempDir } from './helpers/temp-dir.js';

const KEY = '5b1f0c2e-7a94-4d36-9e08-c3a1f27b6d58';
const answer = () => buildList({
  accounts: [{ name: 'Amelia Stone', email: 'amelia.s@acme-tours.example', api_key: KEY }], storedValues: ['Tr0mbone-91!kettle', 'postgres'], machines: [],
});
const responds = (status, body) => async () => ({ ok: status < 300, status, json: async () => body });
const lines = (file, ...texts) => texts.map((text, i) => ({ file, line: i + 1, text }));

/** One run in a state folder of its own, unless it is handed one. */
function run({ pieces, status = 200, body = answer(), ai = '{"findings":[]}', stateDir = tempDir('ownmind-public-run-'), ...more }) {
  const asked = [];
  const askAi = async (prompt) => { asked.push(prompt); return typeof ai === 'string' ? { answer: ai, failure: null } : ai; };
  return checkPublic({
    pieces, stateDir, askAi, credentials: { apiUrl: 'https://mind.example/ownmind', apiKey: 'k' }, fetchImpl: responds(status, body), terms: [], ...more,
  }).then((result) => ({ ...result, asked, stateDir, kinds: result.stopped.map((f) => f.kind) }));
}

describe('getting the list', () => {
  it('from the server the computer is signed in to, with its key', async () => {
    let seen;
    await fetchList({ apiUrl: 'https://mind.example/ownmind/', apiKey: 'k-1', fetchImpl: async (url, opts) => { seen = [url, opts.headers.Authorization]; return { ok: true, status: 200, json: async () => answer() }; } });
    assert.deepEqual(seen, ['https://mind.example/ownmind/api/public-check/list', 'Bearer k-1']);
  });

  it('tells "this account gets none" from "it could not be had"', async () => {
    const ask = (fetchImpl, credentials = { apiUrl: 'https://mind.example', apiKey: 'k' }) => fetchList({ ...credentials, fetchImpl });
    for (const status of [403, 404]) assert.ok((await ask(responds(status, {}))).none, String(status));
    assert.ok((await ask(responds(200, answer()), { apiUrl: '', apiKey: '' })).unavailable, 'OwnMind is here and its account is not: something is wrong');
    for (const status of [401, 429, 500]) assert.ok((await ask(responds(status, {}))).unavailable, String(status));
    assert.match((await ask(async () => { throw new Error('getaddrinfo ENOTFOUND'); })).unavailable, /ENOTFOUND/);
    assert.ok((await ask(responds(200, '<html>sign in</html>'))).unavailable, 'a page is no list');
    assert.ok((await ask(responds(200, { ...answer(), version: 99 }))).unavailable, 'nor is one from the future');
  });
});

describe('what is public on purpose', () => {
  it('the names on the list, and the GitHub accounts that answer for this repository', () => {
    const folder = tempDir('ownmind-public-run-');
    fs.writeFileSync(path.join(folder, 'CODEOWNERS'), '# who reviews what\n* @octo-cat @hubot\nsrc/ @some-team/backend\n');
    fs.writeFileSync(path.join(folder, 'public-names.txt'), '# the owner\nRobin\nRobin.local\n');
    const words = publicWords(pathToFileURL(`${folder}/`));
    for (const w of ['Robin', 'Robin.local', 'octo-cat', 'octo', 'hubot']) assert.ok(words.includes(w), w);
    assert.ok(!words.includes('the owner'));
    assert.deepEqual(publicWords(pathToFileURL('/nowhere/')), []);
  });

  it('here: the author of the package among them', () => {
    const { author } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const [, name, account] = author.match(/^(\S+) \((\S+)\)$/);
    for (const w of [name, account]) assert.ok(publicWords().includes(w), w);
  });

  it('the private words of this computer: one a line, # starts a comment', () => {
    const file = path.join(tempDir('ownmind-public-run-'), 'terms.txt');
    fs.writeFileSync(file, '# people\r\nJordan Q\r\n\r\nx\nBluebird # a project\n');
    assert.deepEqual(readTerms(file), ['Jordan Q', 'Bluebird']);
    assert.deepEqual(readTerms('/nowhere/terms.txt'), []);
  });
});

describe('a check', () => {
  it('passes what is clean, having compared and read it', async () => {
    const r = await run({ pieces: [{ lines: lines('a.md', 'fine', 'also fine') }] });
    assert.deepEqual([r.stopped, r.id, r.lines, r.asked.length, r.notCompared], [[], null, 2, 1, 1]);
  });

  it('stops what is on the list, and does not show it to the AI', async () => {
    const r = await run({ pieces: [{ lines: lines('a.md', `key ${KEY}`, 'ask Amelia', 'fine') }] });
    assert.deepEqual(r.kinds, ['account_key', 'person']);
    assert.match(r.id, /^[0-9a-f]{8}$/);
    assert.deepEqual(r.asked, ['=== a.md\n[1] fine']);
  });

  it('stops what the AI marks, together with what was compared, in one go', async () => {
    const r = await run({ pieces: [{ lines: lines('a.md', 'ask Amelia', 'they pay 84,000 a month') }], ai: '{"findings":[{"line":1,"what":"money"}]}' });
    assert.deepEqual(r.stopped.map((f) => [f.kind, f.what, f.line]), [['person', undefined, 1], ['reading', 'money', 2]]);
  });

  it('lets a colleague\'s name pass that is public on purpose', async () => {
    const [owner] = publicWords();
    const body = buildList({ accounts: [{ name: owner, email: 'q@acme-tours.example', api_key: KEY }, { name: 'Amelia', email: '', api_key: KEY }], storedValues: [], machines: [] });
    assert.deepEqual((await run({ pieces: [{ lines: lines('a.md', `ask ${owner} or Amelia`) }], body })).stopped.map((f) => f.value), ['amelia']);
  });

  it('stops a private word, and what git could not read', async () => {
    const picture = { kind: 'not_text', value: 'blob', file: 'logo.png', line: 0 };
    const r = await run({ pieces: [{ lines: lines('a.md', 'about bluebird'), problems: [picture] }], terms: ['Bluebird'] });
    assert.deepEqual(r.kinds, ['private_term', 'not_text']);
  });

  it('a piece is only compared, or only read, when it says so', async () => {
    const r = await run({ pieces: [{ lines: lines('tree.md', 'ask Amelia', 'fine'), read: false }, { lines: lines('old.md', 'ask Amelia'), compare: false }] });
    assert.deepEqual(r.stopped.map((f) => f.file), ['tree.md']);
    assert.deepEqual(r.asked, ['=== old.md\n[1] ask Amelia']);
  });

  it('every place of the same thing is told, for each has to be changed; the whole version does not tell it again', async () => {
    const commit = (sha, ...numbers) => ({ lines: numbers.map((line) => ({ file: 'a.md', line, text: 'ask Amelia', commit: sha })) });
    const r = await run({ pieces: [commit('1a2b3c4', 3, 40), commit('5d6e7f8', 77), { lines: [...lines('a.md', 'x', 'ask Amelia'), ...lines('b.md', 'ask Amelia')], read: false }] });
    assert.deepEqual(r.stopped.map((f) => [f.file, f.line, f.commit]), [['a.md', 3, '1a2b3c4'], ['a.md', 40, '1a2b3c4'], ['a.md', 77, '5d6e7f8'], ['b.md', 1, undefined]]);
    assert.deepEqual((await run({ pieces: [{ lines: lines('a post', 'ask Amelia', 'ask Amelia') }] })).stopped.map((f) => f.line), [1, 2]);
  });

  it('what the AI finds in a commit that is public already says so', async () => {
    const at = (commit) => ({ lines: [{ file: 'a.md', line: 1, text: `they pay 84,000 (${commit})`, commit }] });
    const r = await run({ pieces: [at('1a2b3c4'), { ...at('5d6e7f8'), compare: false }], ai: '{"findings":[{"line":1,"what":"money"},{"line":2,"what":"money"}]}' });
    assert.deepEqual(r.stopped.map((f) => [f.commit, f.published === true]), [['1a2b3c4', false], ['5d6e7f8', true]]);
  });

  it('a new line in the list of samples is asked about, whatever it says', async () => {
    const file = 'shared/public-check-samples.js';
    const pieces = [{ lines: [{ file, line: 9, text: "  'harmless'," }, { file, line: 10, text: '// a remark' }] }];
    assert.deepEqual((await run({ pieces })).stopped.map((f) => [f.kind, f.line]), [['samples_changed', 9]]);
    assert.deepEqual((await run({ pieces: [{ ...pieces[0], read: false }] })).kinds, [], 'a whole version holds nothing new');
  });

  it('and so is a new name that is said to be public', async () => {
    for (const file of ['.github/public-names.txt', '.github/CODEOWNERS']) {
      const pieces = [{ lines: lines(file, '# a remark', '', 'Harmless') }];
      assert.deepEqual((await run({ pieces })).stopped.map((f) => [f.kind, f.line]), [['samples_changed', 3]], file);
    }
  });
});

describe('when it cannot do its work', () => {
  const pieces = [{ lines: lines('a.md', 'fine') }];

  it('without the list nothing goes out unasked', async () => {
    for (const status of [401, 403, 404, 500]) assert.deepEqual((await run({ pieces, status })).kinds, ['list_unavailable'], String(status));
  });

  it('an AI that does not answer is told as unread, with the reason', async () => {
    const r = await run({ pieces, ai: { answer: null, failure: 'no-cli', reason: 'claude is not on this machine' } });
    assert.deepEqual(r.stopped.map((f) => [f.kind, f.file, f.reason]), [['unread', 'a.md', 'claude is not on this machine']]);
  });

  it('a yes to that is for this text only', async () => {
    const down = { status: 500 };
    const first = await run({ pieces, ...down });
    const { approvalsIn } = await import('../hooks/lib/public-check-approval.js');
    approvalsIn(first.stateDir).allow(first.id, { atTerminal: true });
    assert.deepEqual((await run({ pieces, ...down, stateDir: first.stateDir })).kinds, []);
    assert.deepEqual((await run({ pieces: [{ lines: lines('a.md', 'other') }], ...down, stateDir: first.stateDir })).kinds, ['list_unavailable']);
  });
});

describe('somebody who only reports a problem here', () => {
  const pieces = [{ lines: lines('gh issue create', 'it crashes', `mail me: ${['jo', 'corp-mail.dev'].join('@')}`) }];

  it('has no list and no AI spent: shapes are looked at, nothing else', async () => {
    for (const status of [403, 404]) {
      const r = await run({ pieces, status, listRequired: false });
      assert.deepEqual([r.kinds, r.asked.length], [['email'], 0], String(status));
    }
  });
  it('but a server that is only down is no reason to look less closely', async () => {
    const r = await run({ pieces, status: 500, listRequired: false, ai: '{"findings":[{"line":1,"what":"money"}]}' });
    assert.deepEqual(r.kinds, ['email', 'reading', 'list_unavailable']);
  });
});

describe('what a person let through', () => {
  it('is not asked about again, and the rest still is', async () => {
    const pieces = [{ lines: lines('a.md', 'ask Amelia') }];
    const first = await run({ pieces });
    const { approvalsIn } = await import('../hooks/lib/public-check-approval.js');
    approvalsIn(first.stateDir).allow(first.id, { atTerminal: true });
    assert.deepEqual((await run({ pieces, stateDir: first.stateDir })).kinds, []);
    assert.deepEqual((await run({ pieces: [{ lines: lines('a.md', 'ask Amelia', `key ${KEY}`) }], stateDir: first.stateDir })).kinds, ['account_key']);
  });
  it('is shown to the AI from then on: something else may stand on the same line', async () => {
    const pieces = [{ lines: lines('a.md', 'Amelia says they pay 84,000 a month') }];
    const first = await run({ pieces });
    assert.deepEqual([first.kinds, first.asked], [['person'], []]);
    const { approvalsIn } = await import('../hooks/lib/public-check-approval.js');
    approvalsIn(first.stateDir).allow(first.id, { atTerminal: true });
    const second = await run({ pieces, stateDir: first.stateDir, ai: '{"findings":[{"line":1,"what":"money"}]}' });
    assert.deepEqual(second.stopped.map((f) => [f.kind, f.what]), [['reading', 'money']]);
  });
});
