import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { fileURLToPath } from 'node:url';
import { startRealDb } from './helpers/real-db.js';
import {
  claimCallArgs, claimBody, sessionStartText, consolidationBlock, skillRunSection,
} from './helpers/consolidation-claim-texts.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * tests/consolidation-claim-instructions.test.js against a real Postgres: whether a claim is
 * refused is decided by the claim's own UPDATE, which a scripted query cannot run. The whole
 * path: the monthly job creates the card, init reports it, the session-start line is rendered
 * from that, and the claim call taken out of the line (and out of the skill) is sent from two
 * windows of one person.
 *
 * Server code is imported only after DB_* is set: src/utils/db.js builds its pool when it is
 * first loaded, so a static import of a route would point the pool at the defaults.
 * Skipped, loudly, when docker is not available.
 */
test('two windows of one person: the second consolidation subagent is refused, against a real database', async (t) => {
  const db = await startRealDb();
  if (!db) {
    t.skip('docker is not available on this machine, so the consolidation claim was NOT exercised against the database');
    return;
  }

  let pool;
  let server;
  try {
    const skipped = db.applyMigrations(path.join(repoRoot, 'db'));
    assert.equal(skipped.some((s) => /^0(01|30|34|37)_/.test(s)), false, `migrations failed to apply: ${skipped.join('; ')}`);

    process.env.DB_HOST = '127.0.0.1';
    process.env.DB_PORT = String(db.port);
    process.env.DB_NAME = 'ownmind';
    process.env.DB_USER = 'ownmind';
    process.env.DB_PASSWORD = 'test';

    const dbModule = await import('../src/utils/db.js');
    const { query } = dbModule;
    pool = dbModule.default ?? null;
    const { createTasksRouter } = await import('../src/routes/tasks.js');
    const { runMemoryConsolidation } = await import('../src/jobs/memory-consolidation.js');
    const { buildConsolidationState } = await import('../src/routes/memory-consolidation.js');

    db.psql(`INSERT INTO users (id, email, name, api_key, role) VALUES (1, 'member-1@example.com', 'member-1', 'key-1', 'user');
             INSERT INTO memories (user_id, type, title, content) VALUES (1, 'project', 'a project', 'something to tidy');`);

    const app = express();
    app.use(express.json());
    app.use('/api/tasks', createTasksRouter({ query, auth: (req, _res, next) => { req.user = { id: 1, name: 'member-1', role: 'user' }; next(); }, logger: { error() {} } }));
    server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const port = server.address().port;
    const call = (method, p, body) => new Promise((resolve, reject) => {
      const payload = JSON.stringify(body);
      const req = http.request({ host: '127.0.0.1', port, method, path: p,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } }, (r) => {
        let d = '';
        r.on('data', (c) => { d += c; });
        r.on('end', () => resolve({ status: r.statusCode, body: JSON.parse(d) }));
      });
      req.on('error', reject);
      req.write(payload);
      req.end();
    });
    const holder = async (id) => (await query('SELECT status, claimed_by, claimed_session FROM tasks WHERE id = $1', [id])).rows[0];
    const handBack = (id) => query(`UPDATE tasks SET status = 'open', claimed_by = NULL, claimed_tool = NULL,
      claimed_session = NULL, claimed_at = NULL WHERE id = $1`, [id]);

    await runMemoryConsolidation({ query, now: new Date() });
    const { card } = await buildConsolidationState(query, 1, { logger: { warn() {} } });
    assert.ok(card, 'the monthly job created no consolidation card');

    const block = consolidationBlock(sessionStartText(card), card.id);
    const sources = [
      ['the session-start line', claimCallArgs(block, 'the session-start line')],
      ['the skill', { ...claimCallArgs(skillRunSection(), 'the skill'), id: String(card.id) }],
    ];
    for (const [where, args] of sources) {
      assert.equal(args.id, String(card.id), where);
      await handBack(card.id);
      const first = await call('PUT', `/api/tasks/${card.id}/claim`, claimBody(args, 'window-1'));
      assert.equal(first.status, 200, `${where}: the first window takes the card: ${JSON.stringify(first.body)}`);
      const second = await call('PUT', `/api/tasks/${card.id}/claim`, claimBody(args, 'window-2'));
      assert.equal(second.status, 409, `${where}: the second window must be refused, not handed the card`);
      assert.match(second.body.error, /^Task already claimed by member-1 since /, where);
      assert.deepEqual(await holder(card.id), { status: 'claimed', claimed_by: 1, claimed_session: 'window-1' }, where);
    }

    // What the texts used to prescribe: a plain claim from the second window moves the card.
    const plain = await call('PUT', `/api/tasks/${card.id}/claim`, claimBody({ id: String(card.id) }, 'window-2'));
    assert.equal(plain.status, 200);
    assert.equal((await holder(card.id)).claimed_session, 'window-2');
  } finally {
    if (server) server.close();
    if (pool) await pool.end().catch(() => {});
    db.stop();
  }
});
