import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startRealDb } from './helpers/real-db.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Issue #221 — a replayed report must not become a machine's current state, against a
 * real Postgres.
 *
 * Which row counts as "the newest report" is decided entirely by LATEST_REPORTS_SQL
 * (DISTINCT ON, ORDER BY id DESC, JSONB filters). The job's own unit tests hand it rows
 * through a fake query, which would agree with whatever the statement said, so the only
 * honest check is to insert the rows and let Postgres pick.
 *
 * Cases: the issue's own sequence (a fresh passing report, then an older replayed failure)
 * announces nothing; a replay dated in the future does not take over; a replay newer than
 * every direct report (a machine whose background checks only get out through the spool)
 * and a machine known only through replays are still announced; an unmarked failure from
 * an older client is read as before.
 *
 * Skipped, loudly, when docker is not available.
 */
test('a replayed report does not announce failures; an unmarked one still does', async (t) => {
  const db = await startRealDb();
  if (!db) {
    t.skip('docker is not available on this machine, so the latest-report SQL was NOT exercised');
    return;
  }

  let pool;
  try {
    const skipped = db.applyMigrations(path.join(repoRoot, 'db'));
    assert.equal(skipped.some((s) => /^0(0[135]|11)_/.test(s)), false,
      `core migrations failed to apply: ${skipped.join('; ')}`);

    process.env.DB_HOST = '127.0.0.1';
    process.env.DB_PORT = String(db.port);
    process.env.DB_NAME = 'ownmind';
    process.env.DB_USER = 'ownmind';
    process.env.DB_PASSWORD = 'test';

    const dbModule = await import('../src/utils/db.js');
    pool = dbModule.default ?? null;
    const { runInstallCheckAlerts } = await import('../src/jobs/install-check-alerts.js');

    const pass = JSON.stringify({ checks: [{ name: 'api_credentials', status: 'pass', detail: 'authenticated' }] });
    const fail = JSON.stringify({ checks: [{ name: 'api_credentials', status: 'fail', detail: 'apiUrl or apiKey is empty' }] });
    const replayedFail = JSON.stringify({ replayed: true, checks: [{ name: 'scheduler', status: 'fail', detail: 'timer state=inactive' }] });

    db.psql(`
      INSERT INTO users (id, email, name, api_key, role) VALUES
        (1, 'admin@example.com',   'Admin',   'key-1', 'super_admin'),
        (2, 'member@example.com',  'Member',  'key-2', 'user'),
        (3, 'control@example.com', 'Control', 'key-3', 'user'),
        (4, 'bg@example.com',      'Bg',      'key-4', 'user'),
        (5, 'only@example.com',    'Only',    'key-5', 'user'),
        (6, 'future@example.com',  'Future',  'key-6', 'user');
    `);
    // ts is an SQL expression relative to NOW(), so each case states its own clock.
    const insert = (userId, machine, trigger, ts, fullLog) => db.psql(`
      INSERT INTO install_check_logs (user_id, ts, trigger_kind, machine, summary, full_log)
      VALUES (${userId}, ${ts}, '${trigger}', '${machine}', '{}', '${fullLog}'::jsonb);
    `);
    const sweep = async () => (await runInstallCheckAlerts()).announced;

    // Every machine with a direct report starts healthy.
    insert(2, 'M-MEMBER', 'manual', "NOW() - INTERVAL '1 day'", pass);
    insert(3, 'M-CONTROL', 'manual', "NOW() - INTERVAL '1 day'", pass);
    insert(4, 'M-BG', 'manual', "NOW() - INTERVAL '2 days'", pass);
    insert(6, 'M-FUTURE', 'manual', 'NOW()', pass);
    assert.equal(await sweep(), 0);

    // The issue's case, in the order the fixed client sends it: the run's own passing
    // report (01:54) first, then the report that waited in the spool (01:52, failing).
    insert(2, 'M-MEMBER', 'manual', 'NOW()', pass);
    assert.equal(await sweep(), 0);
    insert(2, 'M-MEMBER', 'post_upgrade', "NOW() - INTERVAL '2 minutes'", replayedFail);
    assert.equal(await sweep(), 0, 'a replay older than a direct report must not be the machine\'s state');

    // A replay with a clock set ahead must not outrank the direct reports that follow it.
    insert(6, 'M-FUTURE', 'scheduled', "NOW() + INTERVAL '1 year'", replayedFail);
    assert.equal(await sweep(), 0, 'a replay dated in the future must not be the machine\'s state');

    // A machine whose background checks only get out through the replay: the replay is
    // newer than its last direct report, so its failure is still announced.
    insert(4, 'M-BG', 'scheduled', "NOW() - INTERVAL '1 hour'", replayedFail);
    assert.equal(await sweep(), 1, 'a replay newer than every direct report is the machine\'s state');

    // A machine known only through replays is not invisible.
    insert(5, 'M-ONLY', 'scheduled', "NOW() - INTERVAL '1 hour'", replayedFail);
    assert.equal(await sweep(), 1, 'a machine with nothing but replays still has a state');

    // An older client sends a failure with no marker: read exactly as before.
    insert(3, 'M-CONTROL', 'post_upgrade', 'NOW()', fail);
    assert.equal(await sweep(), 1, 'an unmarked failing report is still the current state');

    // Every replayed row is kept for the record; only the alert decision weighs it.
    const kept = db.psql(`SELECT count(*) FROM install_check_logs WHERE full_log->>'replayed' = 'true';`);
    assert.match(String(kept), /\b4\b/);
  } finally {
    if (pool) await pool.end().catch(() => {});
    db.stop();
  }
});
