import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { startRealDb } from './helpers/real-db.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Issue #242, part 2 (first half), against a real Postgres.
 *
 * The backfill, the 10-minute window, "written once" and the unseen lookup are all decided by
 * SQL; a scripted query agrees with whatever the statement says, so none of that is proved in
 * tests/task-origin.test.js. Skipped, loudly, when docker is not available.
 */
test('a card remembers its conversation and its result comes back, against a real database', async (t) => {
  const db = await startRealDb();
  if (!db) {
    t.skip('docker is not available on this machine, so the origin / result_seen SQL was NOT exercised');
    return;
  }

  let pool;
  let server;
  try {
    const skipped = db.applyMigrations(path.join(repoRoot, 'db'));
    assert.equal(skipped.some((s) => /^0(01|30|34|37|38)_/.test(s)), false, `migrations failed to apply: ${skipped.join('; ')}`);
    const migration = readFileSync(path.join(repoRoot, 'db', '038_task_origin_result_seen.sql'), 'utf8');

    process.env.DB_HOST = '127.0.0.1';
    process.env.DB_PORT = String(db.port);
    process.env.DB_NAME = 'ownmind';
    process.env.DB_USER = 'ownmind';
    process.env.DB_PASSWORD = 'test';

    const dbModule = await import('../src/utils/db.js');
    const { query } = dbModule;
    pool = dbModule.default ?? null;
    const { createTasksRouter } = await import('../src/routes/tasks.js');

    db.psql(`INSERT INTO users (id, email, name, api_key, role) VALUES
      (1, 'member-6@example.com', 'member-6', 'key-1', 'user'), (2, 'admin-1@example.com', 'admin-1', 'key-2', 'admin');`);
    const MEMBER6 = { id: 1, name: 'member-6', role: 'user' };
    const ADMIN = { id: 2, name: 'admin-1', role: 'admin' };

    // ── the backfill: the closed cards of before are seen, and only in the run that adds it.
    db.psql(`ALTER TABLE tasks DROP COLUMN result_seen_at;
      INSERT INTO tasks (id, user_id, project, title, status, result, done_at) VALUES
        (901, 1, 'daas', 'old done', 'done', 'r', '2026-11-01T00:00:00Z'),
        (902, 1, 'daas', 'old reviewed', 'reviewed', 'r', NULL);
      INSERT INTO tasks (id, user_id, project, title, status) VALUES
        (903, 1, 'daas', 'old open', 'open'), (904, 1, 'daas', 'old dropped', 'dropped');`);
    db.psql(migration);
    const seen = async (id) => (await query('SELECT result_seen_at FROM tasks WHERE id = $1', [id])).rows[0].result_seen_at;
    assert.equal(new Date(await seen(901)).toISOString(), '2026-11-01T00:00:00.000Z');
    assert.notEqual(await seen(902), null, 'no done_at: updated_at stands in');
    assert.equal(await seen(903), null);
    assert.equal(await seen(904), null);
    await query("UPDATE tasks SET status = 'done', result_seen_at = NULL WHERE id = 903");
    db.psql(migration);
    assert.equal(await seen(903), null, 'a second run of the file marked a new result seen');
    await query('DELETE FROM tasks WHERE id >= 900');

    let actor = MEMBER6;
    const app = express();
    app.use(express.json());
    app.use('/api/tasks', createTasksRouter({ query, auth: (req, _res, next) => { req.user = actor; next(); }, logger: { error() {} } }));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const port = server.address().port;
    const call = (method, p, body) => new Promise((resolve, reject) => {
      const payload = body === undefined ? null : JSON.stringify(body);
      const req = http.request({ host: '127.0.0.1', port, method, path: p,
        headers: payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {} }, (r) => {
        let d = '';
        r.on('data', (c) => { d += c; });
        r.on('end', () => resolve({ status: r.statusCode, body: JSON.parse(d) }));
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
    const ORIGIN = { session_id: 'conv-1', cwd: '/Users/example/work/daas', machine: 'example-laptop' };
    const finish = async (id, session = 'run') => {
      assert.equal((await call('PUT', `/api/tasks/${id}/claim`, { session_id: session })).status, 200);
      return call('PUT', `/api/tasks/${id}/done`, { result: `result of #${id}`, evidence: 'npm test: 12 passed, 0 failed' });
    };
    const unseen = async (project = 'daas') => (await call('GET', `/api/tasks?results=unseen&project=${project}`)).body;

    // ── origin: once, by the owner, while new.
    const A = (await call('POST', '/api/tasks', { project: 'daas', title: 'check IG', auto: true })).body.id;
    let r = await call('PUT', `/api/tasks/${A}/origin`, ORIGIN);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.origin, ORIGIN);
    r = await call('PUT', `/api/tasks/${A}/origin`, { ...ORIGIN, session_id: 'conv-2' });
    assert.equal(r.status, 409);
    assert.equal((await query('SELECT origin FROM tasks WHERE id = $1', [A])).rows[0].origin.session_id, 'conv-1');
    actor = ADMIN;
    const B = (await call('POST', '/api/tasks', { project: 'daas', title: 'admin card' })).body.id;
    actor = MEMBER6;
    assert.equal((await call('PUT', `/api/tasks/${B}/origin`, ORIGIN)).status, 403);
    const C = (await call('POST', '/api/tasks', { project: 'daas', title: 'written long ago', auto: true })).body.id;
    await query("UPDATE tasks SET created_at = NOW() - INTERVAL '11 minutes' WHERE id = $1", [C]);
    r = await call('PUT', `/api/tasks/${C}/origin`, ORIGIN);
    assert.equal(r.status, 409);
    assert.match(r.body.error, /more than 10 minutes ago/);
    assert.equal((await call('PUT', `/api/tasks/${A}/origin`, { ...ORIGIN, machine: '' })).status, 400);

    // ── origin is the owner's: the admin's team page and lists do not carry member-6's.
    actor = ADMIN;
    for (const url of ['/api/tasks?all=true&full=true', '/api/tasks?project=daas&full=true']) {
      const rowA = (await call('GET', url)).body.find((x) => x.id === A);
      assert.ok(rowA, url);
      assert.equal('origin' in rowA, false, url);
    }
    actor = MEMBER6;
    assert.deepEqual((await call('GET', '/api/tasks?project=daas&full=true')).body.find((x) => x.id === A).origin, ORIGIN);

    // ── results: an auto card a run finished is listed; the owner finishing a card that is not
    // auto has seen it; another project, someone else's, the consolidation card are not.
    assert.equal((await finish(A)).status, 200);
    const D = (await call('POST', '/api/tasks', { project: 'daas', title: 'mine, by hand' })).body.id;
    assert.equal((await finish(D, 'conversation')).status, 200);
    assert.notEqual((await query('SELECT result_seen_at FROM tasks WHERE id = $1', [D])).rows[0].result_seen_at, null);
    const E = (await call('POST', '/api/tasks', { project: 'fapa', title: 'elsewhere', auto: true })).body.id;
    await finish(E);
    actor = ADMIN;
    await finish(B);
    actor = MEMBER6;
    await query(`INSERT INTO tasks (user_id, project, title, auto, is_private, status, result, done_at)
      VALUES (1, 'ownmind', '整理記憶 2026-12', TRUE, TRUE, 'done', 'merged 3', NOW())`);
    let u = await unseen();
    assert.deepEqual(u.results.map((x) => x.id), [A]);
    assert.equal(u.total, 1);
    assert.equal(u.results[0].result, `result of #${A}`);
    assert.deepEqual(u.results[0].origin, ORIGIN);
    assert.deepEqual((await unseen('ownmind')).results, [], 'the consolidation card has its own report');

    // A card handed back is not a result.
    const F = (await call('POST', '/api/tasks', { project: 'daas', title: 'handed back', auto: true })).body.id;
    await call('PUT', `/api/tasks/${F}/claim`, {});
    await call('PUT', `/api/tasks/${F}/drop`, { reason: 'cannot yet' });
    assert.deepEqual((await unseen()).results.map((x) => x.id), [A]);

    // Newest first, at most three, the total counts them all.
    for (const title of ['g', 'h', 'i']) {
      const id = (await call('POST', '/api/tasks', { project: 'daas', title, auto: true })).body.id;
      await finish(id);
      await query("UPDATE tasks SET done_at = NOW() + (id || ' seconds')::interval WHERE id = $1", [id]);
    }
    u = await unseen();
    assert.equal(u.results.length, 3);
    assert.equal(u.total, 4);
    assert.ok(new Date(u.results[0].done_at) >= new Date(u.results[1].done_at));

    // Marked seen: once, the same time answered again; someone else refused; an open card 409.
    const first = await call('PUT', `/api/tasks/${A}/result-seen`, {});
    assert.equal(first.status, 200);
    const again = await call('PUT', `/api/tasks/${A}/result-seen`, {});
    assert.equal(again.body.result_seen_at, first.body.result_seen_at);
    assert.equal((await unseen()).results.some((x) => x.id === A), false);
    actor = ADMIN;
    assert.equal((await call('PUT', `/api/tasks/${D}/result-seen`, {})).status, 403);
    actor = MEMBER6;
    assert.equal((await call('PUT', `/api/tasks/${F}/result-seen`, {})).status, 409);

    // Reopened, then finished again by a run: a new result, listed again.
    assert.equal((await call('PUT', `/api/tasks/${A}/reopen`, { note: 'wrong' })).status, 200);
    assert.equal((await query('SELECT result_seen_at FROM tasks WHERE id = $1', [A])).rows[0].result_seen_at, null);
    await finish(A);
    assert.equal((await unseen()).total, 4);

    // The lookup uses the partial index's columns; it exists.
    const idx = await query("SELECT indexdef FROM pg_indexes WHERE indexname = 'tasks_unseen_result_idx'");
    assert.match(idx.rows[0].indexdef, /WHERE \(\(result_seen_at IS NULL\)/);
  } finally {
    if (server) server.close();
    if (pool) await pool.end().catch(() => {});
    db.stop();
  }
});
