/**
 * What one account may reach of another's, end to end: the real app, its real auth, a real
 * Postgres. Each part is decided in SQL or in the order middleware runs, which a stubbed query
 * would agree with whatever it said.
 *
 *   - the team narrative quotes a member's own session notes to them, never a colleague's;
 *   - a problem report is stored without the keys and passwords that were in it;
 *   - ten wrong current passwords (three here) and the account waits, whichever route is used.
 *
 * Skipped, loudly, when docker is not available.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcrypt';
import { startRealDb } from './helpers/real-db.js';
import { startServer } from './helpers/app-server.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('one account cannot read or guess its way into another, against a real database', async (t) => {
  const db = await startRealDb();
  if (!db) {
    t.skip('docker is not available on this machine, so none of this was exercised');
    return;
  }
  let server;
  let pool;
  try {
    db.applyMigrations(path.join(repoRoot, 'db'));
    Object.assign(process.env, {
      DB_HOST: '127.0.0.1', DB_PORT: String(db.port), DB_NAME: 'ownmind', DB_USER: 'ownmind', DB_PASSWORD: 'test',
      AUTH_RATE_LIMIT_MAX: '3',
    });
    process.env.ENCRYPTION_KEY ||= 'test-encryption-key-at-least-32-chars-long';
    delete process.env.LLM_SWITCH_API_KEY;
    const dbModule = await import('../src/utils/db.js');
    const { query } = dbModule;
    pool = dbModule.default ?? null;
    const { default: app } = await import('../src/app.js');
    server = await startServer(app);

    const hash = bcrypt.hashSync('right-password', 4);
    await query(
      `INSERT INTO users (id, email, name, api_key, role, password_hash) VALUES
         (11, 'member-1@example.com', 'member-1', 'key-member-1', 'user', $1),
         (12, 'member-2@example.com', 'member-2', 'key-member-2', 'user', $1),
         (13, 'admin-1@example.com', 'admin-1', 'key-admin-1', 'admin', $1)`, [hash],
    );
    const call = async (key, method, p, body) => {
      const r = await fetch(`${server.url}${p}`, {
        method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: r.status, body: await r.json() };
    };

    // ── the team narrative ────────────────────────────────────────────────────────────────
    const note = (user, text, ago) => query(
      `INSERT INTO session_logs (user_id, tool, summary, details, created_at)
       VALUES ($1, 'claude-code', 's', $2, NOW() - $3::interval)`,
      [user, JSON.stringify({ project: 'demo', friction_points: text }), ago],
    );
    // The list is cut at 100 rows. A colleague's hundred and twenty must not push member-1's out.
    for (let i = 0; i < 120; i += 1) await note(12, `note of member-2 number ${i}`, `${i} minutes`);
    await note(11, 'note of member-1', '5 days');

    const own = await call('key-member-1', 'GET', '/api/me/narrative?range=14d');
    assert.equal(own.status, 200);
    assert.deepEqual(own.body.sections.project_friction_raw, [{ project_key: 'demo', friction: 'note of member-1' }]);
    assert.ok(!JSON.stringify(own.body).includes('note of member-2'), 'no other field carries them either');
    // The team's numbers are still a member's to see: who is there, and how many sessions each had.
    assert.deepEqual(own.body.sections.ranking.map((r) => r.name).filter((n) => /^(member|admin)-/.test(n)).sort(), ['admin-1', 'member-1', 'member-2']);
    assert.equal(own.body.sections.project_ranking.find((r) => r.name === 'member-2')?.sessions, 120);
    const team = await call('key-admin-1', 'GET', '/api/me/narrative?range=14d');
    assert.equal(team.body.sections.project_friction_raw.length, 100, 'an admin reads the team\'s');

    // ── problem reports ───────────────────────────────────────────────────────────────────
    const secret = 'gh' + 'p_' + 'aB3'.repeat(12);   // assembled, so this file holds no key
    const sent = await call('key-member-1', 'POST', '/api/bug-reports', {
      title: `cannot sign in with ${secret}`,
      description: `the setup file says OWNMIND_API_KEY=${secret}; my own key-member-1 is refused`,
      component: `setup ${secret}`,
      reproduce_input: `{"password": "${secret}"}`,
      context_blob: { conversation_snippets: [`it was ${secret}`], config: { api_key: secret }, env: { os: 'darwin' } },
      bug_fingerprint: 'clt_user_reported_other', device_fingerprint: 'device-1', client_tool: 'claude-code', confirm_string: '送出',
    });
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
    assert.deepEqual(sent.body.masked_fields, ['title', 'description', 'component', 'reproduce_input', 'context_blob'], 'the answer says what was changed');
    const stored = (await query('SELECT * FROM bug_reports WHERE id = $1', [sent.body.id])).rows[0];
    assert.ok(!JSON.stringify(stored).includes(secret), 'the stored row holds no key');
    assert.ok(!JSON.stringify(stored).includes('key-member-1'), 'nor the one the report was sent with');
    assert.equal(stored.title, 'cannot sign in with [REDACTED]');
    assert.equal(stored.component, 'setup [REDACTED]');
    assert.equal(stored.context_blob.config.api_key, '[REDACTED]');
    assert.deepEqual(stored.context_blob.env, { os: 'darwin' });
    assert.equal(stored.bug_fingerprint, 'clt_user_reported_other');
    assert.equal(stored.device_fingerprint, 'device-1');

    // ── the current password ──────────────────────────────────────────────────────────────
    const self = (key, current) => call(key, 'POST', '/api/me/change-password', { current_password: current, new_password: 'another-password' });
    const viaConsole = (key, id, old) => call(key, 'POST', `/api/admin/users/${id}/password`, { oldPassword: old, newPassword: 'another-password' });
    assert.equal((await self('key-admin-1', 'guess-1')).status, 400);
    assert.equal((await viaConsole('key-admin-1', 13, 'guess-2')).status, 400);
    assert.equal((await self('key-admin-1', 'guess-3')).status, 400);
    // The right one now is refused as well: an answer that differs would tell the guesser.
    for (const r of [await self('key-admin-1', 'right-password'), await viaConsole('key-admin-1', 13, 'right-password')]) {
      assert.equal(r.status, 429);
      assert.equal(r.body.error, '密碼輸入錯誤太多次，請 15 分鐘後再試');
    }
    const kept = (await query('SELECT password_hash FROM users WHERE id = 13')).rows[0].password_hash;
    assert.equal(bcrypt.compareSync('right-password', kept), true, 'nothing was changed');
    // member-1, at the same address, is not held up, and one slip before the right one costs nothing.
    assert.equal((await self('key-member-1', 'typo')).status, 400);
    assert.equal((await self('key-member-1', 'right-password')).status, 200);
  } finally {
    await server?.close();
    if (pool) await pool.end().catch(() => {});
    db.stop();
  }
});
