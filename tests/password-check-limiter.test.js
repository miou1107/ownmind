/**
 * Changing a password asks for the current one, and a wrong answer cost nothing: the only
 * limit was the 200 requests a minute every API call shares. Someone holding a copied key could
 * go on guessing the password behind it. Logging in has allowed ten tries in fifteen minutes
 * all along; the two routes that check the current password now do too, counting wrong answers
 * only, per account, and sharing one count, so trying the second route does not start over.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import express from 'express';
import { startServer } from './helpers/app-server.js';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const read = (rel) => readFileSync(join(repoRoot, rel), 'utf8');

let server;
before(async () => {
  // Read when the module is loaded, so it is set before the import. Three keeps the test short.
  process.env.AUTH_RATE_LIMIT_MAX = '3';
  const { passwordCheckLimiter, wrongCurrentPassword } = await import('../src/middleware/password-check-limiter.js');
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { id: Number(req.headers['x-user']) }; next(); });
  const answer = (req, res) => {
    if (req.body.kind === 'wrong') return wrongCurrentPassword(res);
    if (req.body.kind === 'invalid') return res.status(400).json({ error: 'the new password is too short' });
    return res.json({ ok: true });
  };
  app.post('/self', passwordCheckLimiter, answer);
  app.post('/console', passwordCheckLimiter, answer);
  server = await startServer(app);
});
after(async () => { await server?.close(); });

async function post(path, user, kind) {
  const r = await fetch(`${server.url}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-user': String(user) }, body: JSON.stringify({ kind }),
  });
  return { status: r.status, body: await r.json() };
}

describe('passwordCheckLimiter', () => {
  it('a wrong password is a 400 naming it, and the one after the limit is refused, the right one included', async () => {
    for (let i = 0; i < 3; i += 1) {
      const r = await post('/self', 1, 'wrong');
      assert.equal(r.status, 400, `try ${i + 1}`);
      assert.equal(r.body.error, '舊密碼錯誤');
    }
    const refused = await post('/self', 1, 'right');
    assert.equal(refused.status, 429);
    assert.equal(refused.body.error, '密碼輸入錯誤太多次，請 15 分鐘後再試');
  });

  it('both routes share one count, so the other one does not start over', async () => {
    assert.equal((await post('/console', 1, 'right')).status, 429, 'account 1 used up its tries above');
    await post('/self', 2, 'wrong');
    await post('/console', 2, 'wrong');
    await post('/self', 2, 'wrong');
    assert.equal((await post('/console', 2, 'right')).status, 429);
  });

  it('another account on the same address is not held up', async () => {
    assert.equal((await post('/self', 3, 'right')).status, 200);
  });

  it('a change that went through, and a new password that was refused, are not wrong tries', async () => {
    for (let i = 0; i < 5; i += 1) {
      assert.equal((await post('/self', 4, 'right')).status, 200);
      assert.equal((await post('/self', 4, 'invalid')).status, 400);
    }
    assert.equal((await post('/self', 4, 'right')).status, 200);
  });
});

describe('as shipped, with no setting', () => {
  it('ten tries, and then fifteen minutes', async () => {
    const set = process.env.AUTH_RATE_LIMIT_MAX;
    delete process.env.AUTH_RATE_LIMIT_MAX;
    // The number is read when the module loads; the query makes this a second copy of it.
    const shipped = await import('../src/middleware/password-check-limiter.js?as-shipped');
    process.env.AUTH_RATE_LIMIT_MAX = set;
    const app = express();
    app.post('/', (req, res, next) => { req.user = { id: 1 }; next(); }, shipped.passwordCheckLimiter,
      (req, res) => shipped.wrongCurrentPassword(res));
    const own = await startServer(app);
    try {
      const statuses = [];
      let last;
      for (let i = 0; i < 11; i += 1) {
        last = await fetch(own.url, { method: 'POST' });
        statuses.push(last.status);
        await last.arrayBuffer();
      }
      assert.deepEqual(statuses, [...Array(10).fill(400), 429]);
      const wait = Number(last.headers.get('retry-after'));
      assert.ok(wait > 14 * 60 && wait <= 15 * 60, `told to come back after ${wait} seconds`);
    } finally {
      await own.close();
    }
  });
});

describe('every route that checks a current password is behind it', () => {
  it('POST /api/me/change-password, after the caller is known', () => {
    const src = read('src/routes/me.js');
    const at = src.indexOf("router.post('/change-password', passwordCheckLimiter, ");
    assert.ok(at > 0, 'the limiter runs before the handler');
    assert.ok(src.indexOf('router.use(auth);') < at, 'the count is per account, so auth runs first');
  });

  it('POST /api/admin/users/:id/password, after the caller is known', () => {
    const src = read('src/routes/admin.js');
    const at = src.indexOf("router.post('/users/:id/password', passwordCheckLimiter, ");
    assert.ok(at > 0, 'the limiter runs before the handler');
    assert.ok(src.indexOf('router.use(adminAuth);') > 0 && src.indexOf('router.use(adminAuth);') < at);
  });

  it('no route answers a wrong current password without counting it', () => {
    for (const f of ['src/routes/me.js', 'src/routes/admin.js']) {
      assert.doesNotMatch(read(f), /json\(\{ error: '舊密碼錯誤' \}\)/, `${f} answers through wrongCurrentPassword(res)`);
      assert.match(read(f), /wrongCurrentPassword\(res\)/);
    }
  });
});
