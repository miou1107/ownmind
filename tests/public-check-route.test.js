/**
 * GET /api/public-check/list: who gets the list, and what is in it (v1.33.26).
 *
 * The answer is compared through shared/public-check.js, the same functions a contributor's
 * computer uses, so a change to one side alone fails here.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import { createPublicCheckRouter } from '../src/routes/public-check.js';
import { checkLines, prepareList } from '../shared/public-check.js';
import { startServer } from './helpers/app-server.js';

const KEYS = ['5b1f0c2e-7a94-4d36-9e08-c3a1f27b6d58', '0f6d3a9c-21be-47c5-8d70-e94b5a1c6f32'];
const people = {
  boss: { id: 1, role: 'super_admin' }, second: { id: 2, role: 'admin' }, member: { id: 3, role: 'user' },
};
const db = {
  users: [
    { name: 'Amelia Stone', email: 'amelia.s@acme-tours.example', api_key: KEYS[0] },
    { name: 'Bruno', email: 'bruno@acme-tours.example', api_key: KEYS[1] },
  ],
  secrets: { 1: ['enc:Tr0mbone-91!kettle', 'enc:postgres', 'broken'], 2: ['enc:Clar1net-77?lamp'] },
  machines: ['AMELIA-NB01', 'MacBook-Pro.local'],
};

let failing = null;
const asked = [];
async function query(sql, params = []) {
  asked.push({ sql, params });
  if (failing && sql.includes(failing)) throw new Error('no database');
  if (/FROM users/.test(sql)) return { rows: db.users };
  if (/FROM secrets/.test(sql)) return { rows: (db.secrets[params[0]] || []).map((v) => ({ encrypted_value: v })) };
  if (/FROM collector_heartbeat/.test(sql)) return { rows: db.machines.map((machine) => ({ machine })) };
  throw new Error(`nobody expected this statement: ${sql}`);
}
const auth = (req, res, next) => {
  req.user = people[req.headers.authorization];
  return req.user ? next() : res.status(401).json({ error: 'no key' });
};
const decrypt = (v) => { if (!v.startsWith('enc:')) throw new Error('bad data'); return v.slice(4); };
const logged = [];
const logger = { error: (...a) => logged.push(a), warn: (...a) => logged.push(a), info() {} };

let server;
before(async () => {
  const app = express();
  app.use('/api/public-check', createPublicCheckRouter({
    query, auth, decrypt, logger, canonicalUrl: () => 'https://mind.acme-tours.example/ownmind',
  }));
  server = await startServer(app);
});
after(() => server.close());

const get = (who) => fetch(`${server.url}/api/public-check/list`, { headers: { authorization: who } });
const kinds = (answer, text) => checkLines([{ file: 'a', line: 1, text }], { list: prepareList(answer) }).map((f) => f.kind);

describe('who gets the list', () => {
  it('an admin, who sees the names of all accounts anyway', async () => {
    for (const who of ['boss', 'second']) assert.equal((await get(who)).status, 200);
  });

  it('not a member, and nobody without a key', async () => {
    const refused = await get('member');
    assert.equal(refused.status, 403);
    assert.doesNotMatch(await refused.text(), /salt|exact/);
    assert.equal((await get('')).status, 401);
  });
});

describe('what is in it', () => {
  it('finds a key of any account, a name, a computer and the domain', async () => {
    const answer = await (await get('boss')).json();
    assert.deepEqual(kinds(answer, `key ${KEYS[1]}`), ['account_key']);
    assert.deepEqual(kinds(answer, 'ask Bruno'), ['person']);
    assert.deepEqual(kinds(answer, 'on amelia-nb01').includes('machine'), true);
    assert.deepEqual(kinds(answer, 'https://git.acme-tours.example/x'), ['host']);
    assert.deepEqual(kinds(answer, 'MacBook-Pro.local'), []);
  });

  it('holds what the caller stored and nobody else\'s', async () => {
    const [mine, theirs] = await Promise.all(['boss', 'second'].map(async (who) => (await get(who)).json()));
    assert.deepEqual(kinds(mine, 'pw Tr0mbone-91!kettle'), ['stored_secret']);
    assert.deepEqual(kinds(theirs, 'pw Tr0mbone-91!kettle'), []);
    assert.deepEqual(kinds(theirs, 'pw Clar1net-77?lamp'), ['stored_secret']);
    const ids = asked.filter(({ sql }) => /FROM secrets/.test(sql)).map(({ params }) => params);
    assert.ok(ids.every((p) => p.length === 1 && [1, 2].includes(p[0])), 'the statement is bound to the caller');
  });

  it('says how many stored values are not compared: too plain, or not readable', async () => {
    const answer = await (await get('boss')).json();
    assert.equal(answer.not_compared, 2);
    assert.equal(answer.exact.stored_secret.length, 1);
  });

  it('is not kept anywhere on the way', async () => {
    assert.match((await get('boss')).headers.get('cache-control'), /no-store/);
  });
});

describe('when it cannot be put together', () => {
  for (const table of ['users', 'secrets', 'collector_heartbeat']) {
    it(`an error reading ${table} is an error, not a shorter list`, async () => {
      failing = `FROM ${table}`;
      try {
        const answer = await get('boss');
        assert.equal(answer.status, 500);
        assert.doesNotMatch(await answer.text(), /salt|exact/);
      } finally { failing = null; }
    });
  }

  it('is there in the real server, behind a key', async () => {
    process.env.ENCRYPTION_KEY ||= 'test-only-encryption-key-32-chars-x';
    const real = await startServer((await import('../src/app.js')).default);
    try {
      assert.equal((await fetch(`${real.url}/api/public-check/list`)).status, 401);
    } finally { await real.close(); }
  });

  it('nothing secret is written to the log', () => {
    const said = JSON.stringify(logged);
    for (const plain of [...KEYS, 'Tr0mbone', 'Clar1net', 'Amelia']) assert.equal(said.includes(plain), false);
  });
});
