/**
 * Issue #228: the iron-rule compliance table on the personal usage page listed every
 * user's active iron rules, not only the caller's.
 *
 * Rule codes are numbered per owner, so two people each have an IR-001 with different
 * titles. The query joined the caller's compliance counts to every rule with a matching
 * code, which leaked other people's rule titles and counted the caller's numbers twice.
 *
 * Run against a real database: the bug lives in the SQL, and a stubbed query would happily
 * return whatever rows the test hands it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startRealDb } from './helpers/real-db.js';
import { myComplianceSql } from '../src/routes/me.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('the compliance table lists only the caller\'s own iron rules', async (t) => {
  const db = await startRealDb();
  if (!db) {
    t.skip('docker is not available on this machine, so the query was NOT exercised');
    return;
  }

  try {
    db.applyMigrations(path.join(repoRoot, 'db'));
    const first = (out) => String(out).trim().split('\n')[0].trim();

    const newUser = (email) => first(db.psql(
      `INSERT INTO users (email, password_hash, api_key)
       VALUES ('${email}', 'x', 'k-${email}') RETURNING id;`,
    ));
    const alice = newUser('alice@example.com');
    const bob = newUser('bob@example.com');

    const rule = (userId, code, title, status = 'active') => db.psql(
      `INSERT INTO memories (user_id, type, title, content, code, status)
       VALUES (${userId}, 'iron_rule', '${title}', 'body', '${code}', '${status}');`,
    );
    rule(alice, 'IR-001', 'Alice rule one');
    rule(alice, 'IR-002', 'Alice rule two');
    rule(alice, 'IR-003', 'Alice disabled rule', 'disabled');
    rule(bob, 'IR-001', 'Bob private rule one');
    rule(bob, 'IR-009', 'Bob private rule nine');

    db.psql(
      `INSERT INTO activity_logs (user_id, ts, event, details) VALUES
         (${alice}, NOW(), 'iron_rule_compliance', '{"rule_code":"IR-001","action":"comply"}'),
         (${alice}, NOW(), 'iron_rule_compliance', '{"rule_code":"IR-001","action":"violate"}'),
         (${alice}, NOW(), 'iron_rule_compliance', '{"rule_code":"IR-009","action":"skip"}'),
         (${bob},   NOW(), 'iron_rule_compliance', '{"rule_code":"IR-001","action":"comply"}');`,
    );

    const sql = myComplianceSql(`>= NOW() - INTERVAL '30 days'`);
    const rowsFor = (userId) => db.psql(
      `PREPARE q(int) AS ${sql};
       \\pset format unaligned
       \\pset tuples_only on
       \\pset fieldsep '|'
       EXECUTE q(${userId});`,
    // Only result rows start with a rule code; psql also echoes its \pset settings.
    ).trim().split('\n').filter((l) => /^IR-\d+\|/.test(l)).map((l) => {
      const [code, title, comply, skip, violate] = l.split('|');
      return { code, title, comply: Number(comply), skip: Number(skip), violate: Number(violate) };
    });

    const aliceRows = rowsFor(alice);
    assert.deepEqual(
      aliceRows.map((r) => r.title).sort(),
      ['Alice rule one', 'Alice rule two'],
      'Alice sees her own active rules and nobody else\'s',
    );
    assert.equal(aliceRows.some((r) => r.code === 'IR-009'), false,
      'a code only Bob owns stays off Alice\'s table even when Alice\'s AI reported it');
    const one = aliceRows.find((r) => r.code === 'IR-001');
    assert.equal(one.comply, 1, 'Alice\'s IR-001 counts only her own compliance');
    assert.equal(one.violate, 1);

    const bobRows = rowsFor(bob);
    assert.deepEqual(
      bobRows.map((r) => r.title).sort(),
      ['Bob private rule nine', 'Bob private rule one'],
      'Bob sees his own rules, not Alice\'s',
    );
    assert.equal(bobRows.find((r) => r.code === 'IR-001').comply, 1);
    assert.equal(bobRows.find((r) => r.code === 'IR-009').skip, 0,
      'Alice\'s report on IR-009 is not counted on Bob\'s rule');
  } finally {
    await db.stop();
  }
});
