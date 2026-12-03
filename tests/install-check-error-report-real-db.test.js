import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startRealDb } from './helpers/real-db.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Issue #222 — an error report is an event, not the machine's state, against a real Postgres.
 *
 * The client wraps every spooled error (install, upgrade, background job) as a report whose
 * trigger_kind is `error_<kind>` and whose only check is that kind, failing. It is sent after
 * the run's own report. Read as a state, it (1) hid the failures of the report it followed
 * and (2) could never be resolved, because no ordinary report carries a check of that name,
 * so the same error happening again was never announced.
 *
 * Cases: an error that follows a failing report does not hide that failure; each error row is
 * announced once, and the same error happening again is announced again; the announcement
 * says when the error happened; error rows from before the migration are not replayed.
 *
 * Skipped, loudly, when docker is not available.
 */
test('an error report is announced once as an event and never becomes the machine state', async (t) => {
  const db = await startRealDb();
  if (!db) {
    t.skip('docker is not available on this machine, so the error-event SQL was NOT exercised');
    return;
  }

  let pool;
  try {
    const skipped = db.applyMigrations(path.join(repoRoot, 'db'));
    assert.equal(skipped.some((s) => /^0(0[135]|11|21|35)_/.test(s)), false,
      `core migrations failed to apply: ${skipped.join('; ')}`);

    process.env.DB_HOST = '127.0.0.1';
    process.env.DB_PORT = String(db.port);
    process.env.DB_NAME = 'ownmind';
    process.env.DB_USER = 'ownmind';
    process.env.DB_PASSWORD = 'test';

    const dbModule = await import('../src/utils/db.js');
    pool = dbModule.default ?? null;
    const { runInstallCheckAlerts } = await import('../src/jobs/install-check-alerts.js');

    const pass = JSON.stringify({ checks: [{ name: 'scheduler', status: 'pass', detail: 'ok' }] });
    const schedulerFail = JSON.stringify({ checks: [{ name: 'scheduler', status: 'fail', detail: 'timer state=inactive' }] });
    const dirtyTree = JSON.stringify({
      checks: [{ name: 'upgrade_dirty_tree', status: 'fail', detail: 'tracked files modified' }],
    });

    db.psql(`
      INSERT INTO users (id, email, name, api_key, role) VALUES
        (1, 'admin@example.com', 'Admin', 'key-1', 'super_admin'),
        (2, 'alpha@example.com', 'Alpha', 'key-2', 'user'),
        (3, 'beta@example.com',  'Beta',  'key-3', 'user'),
        (4, 'gamma@example.com', 'Gamma', 'key-4', 'user');
    `);
    const insert = (userId, machine, trigger, ts, fullLog) => db.psql(`
      INSERT INTO install_check_logs (user_id, ts, trigger_kind, machine, summary, full_log)
      VALUES (${userId}, ${ts}, '${trigger}', '${machine}', '{}', '${fullLog}'::jsonb);
    `);
    const sweep = async () => (await runInstallCheckAlerts()).announced;
    const lastBroadcast = () => String(db.psql(
      'SELECT body FROM broadcast_messages ORDER BY id DESC LIMIT 1;',
    ));

    insert(2, 'M-ALPHA', 'manual', "NOW() - INTERVAL '1 day'", pass);
    insert(3, 'M-BETA', 'manual', "NOW() - INTERVAL '1 day'", pass);
    insert(4, 'M-GAMMA', 'manual', "NOW() - INTERVAL '1 day'", pass);
    assert.equal(await sweep(), 0);

    // An error sent right after a failing report must not hide that failure.
    insert(2, 'M-ALPHA', 'manual', 'NOW()', schedulerFail);
    insert(2, 'M-ALPHA', 'error_upgrade_dirty_tree', "'2026-12-03T01:52:00Z'", dirtyTree);
    assert.equal(await sweep(), 2, 'both the failing check and the error are announced');
    const body = lastBroadcast();
    assert.match(body, /scheduler 失敗/);
    assert.match(body, /upgrade_dirty_tree 出錯/);
    assert.match(body, /發生時間 12\/03 09:52/, 'the announcement says when the error happened (Taipei time)');

    // Announced once: the next sweep has nothing new.
    assert.equal(await sweep(), 0, 'an error row is announced only once');

    // The same error happening again is news again.
    insert(3, 'M-BETA', 'error_upgrade_dirty_tree', 'NOW()', dirtyTree);
    assert.equal(await sweep(), 1);
    insert(3, 'M-BETA', 'error_upgrade_dirty_tree', 'NOW()', dirtyTree);
    assert.equal(await sweep(), 1, 'a second occurrence of the same error is announced again');

    // The error never becomes M-BETA's state: nothing is recorded under its name, so
    // there is nothing that would have to be resolved before it can be announced again.
    assert.equal(String(db.psql(
      "SELECT count(*) FROM install_check_alert_state WHERE check_name = 'upgrade_dirty_tree';",
    )).trim(), '0', 'an error must not be stored as a failing check');

    // Error rows stored before the migration count as handled, so a deploy replays nothing.
    insert(4, 'M-GAMMA', 'error_upgrade_dirty_tree', "NOW() - INTERVAL '3 days'", dirtyTree);
    db.psql('UPDATE install_check_logs SET error_alerted_at = NULL WHERE machine = \'M-GAMMA\';');
    db.psql(fs.readFileSync(path.join(repoRoot, 'db', '035_install_check_error_alerts.sql'), 'utf8'));
    assert.equal(await sweep(), 0, 'errors from before the migration are not announced on deploy');
  } finally {
    if (pool) await pool.end().catch(() => {});
    db.stop();
  }
});
