import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { startRealDb } from './helpers/real-db.js';
import { MAX_DEFERS, OVERDUE_AFTER_HOURS } from '../shared/task-body.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Issue #242, part 1, against a real Postgres.
 *
 * What a card that waits for its time does is decided by SQL: the claim's own UPDATE refuses an
 * early card, `too_early` and `needs_owner` are computed by the database clock, and the cap is
 * decided on the count as it stood before this deferral (old values on the right of SET) while
 * RETURNING reads the new row. A scripted query agrees with whatever the statement says, so
 * none of that is proved anywhere else. Skipped, loudly, when docker is not available.
 */
test('task cards that wait for their time, against a real database', async (t) => {
  const db = await startRealDb();
  if (!db) {
    t.skip('docker is not available on this machine, so the not_before / defer SQL was NOT exercised');
    return;
  }

  let pool;
  let server;
  try {
    const skipped = db.applyMigrations(path.join(repoRoot, 'db'));
    assert.equal(skipped.some((s) => /^0(01|30|34|37)_/.test(s)), false, `migrations failed to apply: ${skipped.join('; ')}`);
    // The server records 037 once it runs and skips it after that; should it ever run twice
    // all the same (a hand-run script, a lost record), the second run must be a no-op.
    db.psql(readFileSync(path.join(repoRoot, 'db', '037_task_not_before.sql'), 'utf8'));

    process.env.DB_HOST = '127.0.0.1';
    process.env.DB_PORT = String(db.port);
    process.env.DB_NAME = 'ownmind';
    process.env.DB_USER = 'ownmind';
    process.env.DB_PASSWORD = 'test';

    const dbModule = await import('../src/utils/db.js');
    const { query } = dbModule;
    pool = dbModule.default ?? null;
    const { createTasksRouter, tooEarly, needsOwner, overdue } = await import('../src/routes/tasks.js');

    db.psql(`INSERT INTO users (id, email, name, api_key, role) VALUES
      (1, 'member-6@example.com', 'member-6', 'key-1', 'user'), (2, 'vin@example.com', 'Vin', 'key-2', 'admin');`);

    const MEMBER6 = { id: 1, name: 'member-6', role: 'user' };
    const VIN = { id: 2, name: 'Vin', role: 'admin' };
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
    // A time `ms` from now, written the way a person in Taipei would give it.
    const taipei = (ms) => new Date(Date.now() + ms + 8 * 3600e3).toISOString().replace(/\.\d+Z$/, '+08:00');
    const timeCome = () => query("UPDATE tasks SET not_before = NOW() - INTERVAL '1 minute' WHERE not_before IS NOT NULL");
    const row = async (id) => (await query('SELECT * FROM tasks WHERE id = $1', [id])).rows[0];
    const listed = async (id) => (await call('GET', '/api/tasks?project=daas')).body.find((r) => r.id === id);

    // Create: the instant is stored, and a time without an offset is refused.
    const nb = taipei(3600e3);
    const created = await call('POST', '/api/tasks', { project: 'daas', title: 'check IG', auto: true, not_before: nb });
    assert.equal(created.status, 201);
    assert.equal(new Date(created.body.not_before).getTime(), new Date(nb).getTime());
    const A = created.body.id;
    const ready = await call('POST', '/api/tasks', { project: 'daas', title: 'ready card' });
    assert.equal((await call('POST', '/api/tasks', { project: 'daas', title: 'x', not_before: '2026-12-18T11:00' })).status, 400);

    // List: marked, and after the card that can be taken although created first.
    let list = (await call('GET', '/api/tasks?project=daas')).body;
    assert.deepEqual(list.map((r) => r.id), [ready.body.id, A]);
    assert.equal(list[1].too_early, true);
    assert.equal(list[1].needs_owner, false);
    assert.equal(list[1].defer_count, 0);

    // Claim before its time: 409 naming the time, and the card is still open.
    const early = await call('PUT', `/api/tasks/${A}/claim`, {});
    assert.equal(early.status, 409);
    assert.match(early.body.error, /^Card #\d+ waits until \d{4}-\d{2}-\d{2}T[\d:.]+Z; nobody can take it before then$/);
    assert.equal((await row(A)).status, 'open');

    // Time comes: claimed, and the answer says the card is auto. Deferred MAX_DEFERS times.
    for (let i = 1; i <= MAX_DEFERS; i += 1) {
      await timeCome();
      const c = await call('PUT', `/api/tasks/${A}/claim`, { session_id: `s${i}` });
      assert.equal(c.status, 200, `claim ${i}`);
      assert.equal(c.body.auto, true);
      const retry = taipei(2 * 3600e3);
      const d = await call('PUT', `/api/tasks/${A}/drop`, { reason: `not in yet ${i}`, retry_at: retry });
      assert.equal(d.status, 200);
      assert.equal(d.body.status, 'open');
      assert.equal(new Date(d.body.not_before).getTime(), new Date(retry).getTime());
      assert.equal(d.body.defer_count, i);
      assert.equal(d.body.needs_owner, false);
      assert.equal(d.body.auto, true);
    }
    assert.equal((await listed(A)).too_early, true);

    // One more: an auto card already deferred MAX_DEFERS times goes to its owner, uncounted.
    await timeCome();
    await call('PUT', `/api/tasks/${A}/claim`, {});
    const capped = await call('PUT', `/api/tasks/${A}/drop`, { reason: 'still late', retry_at: taipei(2 * 3600e3) });
    assert.equal(capped.status, 200);
    assert.equal(capped.body.not_before, null);
    assert.equal(capped.body.auto, false);
    assert.equal(capped.body.defer_count, MAX_DEFERS);
    assert.equal(capped.body.needs_owner, true);
    const body = (await row(A)).body;
    assert.equal((body.match(/\[deferred [^\]]* until [^\]]*\]/g) || []).length, MAX_DEFERS);
    assert.match(body, new RegExp(`deferred ${MAX_DEFERS} times already; no scheduled run takes it now`));
    assert.equal((await listed(A)).needs_owner, true);
    assert.equal((await listed(A)).too_early, false);

    // PR #243 review: a scheduled run is refused this card by name. A claim that does take it
    // (a person, or a run that left scheduled_run out) leaves the count alone, so handing it
    // straight back keeps the mark: its owner still sees that the card waits for them.
    const byRun = await call('PUT', `/api/tasks/${A}/claim`, { session_id: 'run', scheduled_run: true });
    assert.equal(byRun.status, 409);
    assert.equal(byRun.body.error, `Card #${A} is not marked auto; a scheduled run never takes it`);
    assert.equal((await row(A)).status, 'open');
    const taken = await call('PUT', `/api/tasks/${A}/claim`, {});
    assert.equal(taken.status, 200);
    assert.equal(taken.body.auto, false);
    assert.equal(taken.body.defer_count, MAX_DEFERS);
    assert.equal((await call('PUT', `/api/tasks/${A}/drop`, { reason: 'not marked for unattended work' })).status, 200);
    assert.equal((await listed(A)).needs_owner, true);

    // The card is not auto, so a person's deferral is not capped, and choosing a time is that
    // person's decision: the mark goes, and a plain drop afterwards does not bring it back.
    assert.equal((await call('PUT', `/api/tasks/${A}/claim`, {})).status, 200);
    const personal = await call('PUT', `/api/tasks/${A}/drop`, { reason: 'I will look tomorrow', retry_at: taipei(24 * 3600e3) });
    assert.notEqual(personal.body.not_before, null);
    assert.equal(personal.body.defer_count, MAX_DEFERS + 1);
    assert.equal(personal.body.needs_owner, false);
    await timeCome();
    await call('PUT', `/api/tasks/${A}/claim`, {});
    const before = await row(A);
    const plain = await call('PUT', `/api/tasks/${A}/drop`, { reason: 'out of time' });
    assert.equal(plain.status, 200);
    const after = await row(A);
    assert.equal(after.status, 'open');
    assert.equal(after.defer_count, before.defer_count);
    assert.equal(String(after.not_before), String(before.not_before));
    assert.equal((await listed(A)).needs_owner, false);

    // A retry_at in the past is refused and the card stays with its holder.
    await call('PUT', `/api/tasks/${A}/claim`, {});
    assert.equal((await call('PUT', `/api/tasks/${A}/drop`, { reason: 'x', retry_at: '2000-01-01T00:00:00Z' })).status, 400);
    // So is one past the limit: year 10000 once read in UTC, which Postgres answered with a 500.
    assert.equal((await call('PUT', `/api/tasks/${A}/drop`, { reason: 'x', retry_at: '9999-12-31T23:59:59-08:00' })).status, 400);
    assert.equal((await row(A)).status, 'claimed');

    // An auto card deferred to the cap, then closed, then reopened by its owner: the next
    // deferral is the first of a new round, not a fourth.
    await query(`UPDATE tasks SET status = 'done', auto = TRUE, defer_count = ${MAX_DEFERS},
                   not_before = NOW() - INTERVAL '1 hour', claimed_by = NULL, done_at = NOW() WHERE id = $1`, [A]);
    assert.equal((await call('PUT', `/api/tasks/${A}/reopen`, { note: 'the check was wrong' })).status, 200);
    const reopened = await row(A);
    assert.equal(reopened.defer_count, 0);
    assert.equal(reopened.not_before, null);
    assert.equal((await call('PUT', `/api/tasks/${A}/claim`, {})).status, 200);
    const again = await call('PUT', `/api/tasks/${A}/drop`, { reason: 'still running', retry_at: taipei(3600e3) });
    assert.equal(again.body.defer_count, 1);
    assert.equal(again.body.needs_owner, false);
    assert.equal(again.body.auto, true);

    // PR #243 review: a time past the limit is a 400 naming it. It used to reach the INSERT,
    // written as year +010000, and come back as a 500.
    const tooLate = await call('POST', '/api/tasks', { project: 'daas', title: 'x', not_before: '9999-12-31T23:59:59-08:00' });
    assert.equal(tooLate.status, 400);
    assert.equal(tooLate.body.error, 'not_before is past the end of year 9999 in UTC, the latest time OwnMind accepts');

    // PR #243 review: a card written with the wrong year. Nobody can take it, its owner
    // included; only its owner can change that time — an admin who did not open it cannot.
    const wrongYear = await call('POST', '/api/tasks', { project: 'daas', title: 'wrong year', not_before: taipei(366 * 24 * 3600e3) });
    const B = wrongYear.body.id;
    const wrongAt = new Date(wrongYear.body.not_before).getTime();
    assert.equal((await call('PUT', `/api/tasks/${B}/claim`, {})).status, 409);
    actor = VIN;
    const notTheirs = await call('PUT', `/api/tasks/${B}/reschedule`, { not_before: null });
    assert.equal(notTheirs.status, 403);
    assert.equal(notTheirs.body.error, `Only the person who opened card #${B} can change its time`);
    assert.equal(new Date((await row(B)).not_before).getTime(), wrongAt);
    actor = MEMBER6;
    const soon = taipei(3600e3);
    const moved = await call('PUT', `/api/tasks/${B}/reschedule`, { not_before: soon });
    assert.equal(moved.status, 200);
    assert.equal(new Date(moved.body.not_before).getTime(), new Date(soon).getTime());
    assert.equal(moved.body.too_early, true);
    assert.equal((await listed(B)).too_early, true);
    const cleared = await call('PUT', `/api/tasks/${B}/reschedule`, { not_before: null });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.not_before, null);
    assert.equal(cleared.body.too_early, false);
    assert.equal((await row(B)).body.match(/\[time changed [^\]]* by member-6\]/g).length, 2);
    // Free now: claimed at once. A claimed card's time is not the owner's to change.
    assert.equal((await call('PUT', `/api/tasks/${B}/claim`, {})).status, 200);
    const held = await call('PUT', `/api/tasks/${B}/reschedule`, { not_before: soon });
    assert.equal(held.status, 409);
    assert.equal((await row(B)).not_before, null);
    // An auto card keeps its count when its time changes: a scheduled run works under its
    // owner's account, and a reset here would let it defer the card forever.
    await query(`UPDATE tasks SET status = 'open', claimed_by = NULL, auto = TRUE, defer_count = 2 WHERE id = $1`, [B]);
    const kept = await call('PUT', `/api/tasks/${B}/reschedule`, { not_before: soon });
    assert.equal(kept.status, 200);
    assert.equal(kept.body.defer_count, 2);
    assert.equal(kept.body.auto, true);
    // A card the cap handed back: the owner changing its time takes it back, so the count
    // starts over and the marker goes. `auto` stays off.
    await query(`UPDATE tasks SET status = 'open', claimed_by = NULL, auto = FALSE, not_before = NULL,
                   defer_count = ${MAX_DEFERS} WHERE id = $1`, [B]);
    assert.equal((await listed(B)).needs_owner, true);
    const decided = await call('PUT', `/api/tasks/${B}/reschedule`, { not_before: soon });
    assert.equal(decided.body.defer_count, 0);
    assert.equal(decided.body.needs_owner, false);
    assert.equal(decided.body.auto, false);
    await query("UPDATE tasks SET status = 'done', done_at = NOW() WHERE id = $1", [B]);

    // PR #243 review: an ordinary card (not auto) has no cap, so it can be deferred any number
    // of times. Deferred 3 times and then cleared by its owner, it used to be marked as waiting
    // for its owner; its owner changing its time now starts its count over.
    const D = (await call('POST', '/api/tasks', { project: 'daas', title: 'ordinary card' })).body.id;
    for (let i = 1; i <= MAX_DEFERS; i += 1) {
      await timeCome();
      assert.equal((await call('PUT', `/api/tasks/${D}/claim`, {})).status, 200, `claim ${i}`);
      const d = await call('PUT', `/api/tasks/${D}/drop`, { reason: `later ${i}`, retry_at: taipei(3600e3) });
      assert.equal(d.body.defer_count, i);
      assert.equal(d.body.auto, false);
    }
    const freed = await call('PUT', `/api/tasks/${D}/reschedule`, { not_before: null });
    assert.equal(freed.status, 200);
    assert.equal(freed.body.not_before, null);
    assert.equal(freed.body.defer_count, 0);
    assert.equal(freed.body.needs_owner, false);
    assert.equal((await listed(D)).needs_owner, false);
    await query("UPDATE tasks SET status = 'done', done_at = NOW() WHERE id = $1", [D]);

    // PR #243 review: two scheduled runs under one account. The first takes the card; the
    // second is refused naming the holder, where it used to move the claim to itself and work
    // the card as well. A person in a conversation still moves their own claim, as before.
    const C = (await call('POST', '/api/tasks', { project: 'daas', title: 'two runs', auto: true, not_before: taipei(3600e3) })).body.id;
    const tooSoon = await call('PUT', `/api/tasks/${C}/claim`, { session_id: 'r1', scheduled_run: true });
    assert.equal(tooSoon.status, 409);
    assert.match(tooSoon.body.error, new RegExp(`^Card #${C} waits until `));
    await timeCome();
    const r1 = await call('PUT', `/api/tasks/${C}/claim`, { session_id: 'r1', scheduled_run: true });
    assert.equal(r1.status, 200);
    assert.equal(r1.body.claimed_session, 'r1');
    const r2 = await call('PUT', `/api/tasks/${C}/claim`, { session_id: 'r2', scheduled_run: true });
    assert.equal(r2.status, 409);
    assert.match(r2.body.error, /^Task already claimed by member-6 since /);
    assert.equal((await row(C)).claimed_session, 'r1');
    const person = await call('PUT', `/api/tasks/${C}/claim`, { session_id: 'conversation' });
    assert.equal(person.status, 200);
    assert.equal((await row(C)).claimed_session, 'conversation');
    // A card not marked auto is refused to a run the same way, while it is free to anyone else.
    const notAuto = await call('PUT', `/api/tasks/${ready.body.id}/claim`, { scheduled_run: true });
    assert.equal(notAuto.status, 409);
    assert.equal(notAuto.body.error, `Card #${ready.body.id} is not marked auto; a scheduled run never takes it`);
    assert.equal((await row(ready.body.id)).status, 'open');
    await query("UPDATE tasks SET status = 'done', done_at = NOW() WHERE id = $1", [C]);

    // Someone else's auto card: refused to a run of this account, and still there for the run of
    // the person who opened it, and for this person when they ask for it in a conversation.
    actor = VIN;
    const E = (await call('POST', '/api/tasks', { project: 'daas', title: 'opened by Vin', auto: true })).body.id;
    actor = MEMBER6;
    const notMine = await call('PUT', `/api/tasks/${E}/claim`, { session_id: 'r3', scheduled_run: true });
    assert.equal(notMine.status, 409);
    assert.equal(notMine.body.error, `Card #${E} was opened by someone else; a scheduled run takes only cards its own account opened (ownmind_task_list with mine=true lists them)`);
    assert.equal((await row(E)).status, 'open');
    assert.equal((await call('PUT', `/api/tasks/${E}/claim`, { session_id: 'conversation' })).status, 200);
    assert.equal((await call('PUT', `/api/tasks/${E}/drop`, { reason: 'handing it back' })).status, 200);
    actor = VIN;
    assert.equal((await call('PUT', `/api/tasks/${E}/claim`, { session_id: 'r4', scheduled_run: true })).status, 200);
    actor = MEMBER6;
    await query("UPDATE tasks SET status = 'done', done_at = NOW() WHERE id = $1", [E]);

    // The init lookup, as written in src/routes/memory.js, runs and puts the waiting card last.
    const src = readFileSync(path.join(repoRoot, 'src', 'routes', 'memory.js'), 'utf8');
    const start = src.indexOf('`', src.indexOf('const tr = await query(', src.indexOf('let tasksForProject')));
    const tpl = src.slice(start + 1, src.indexOf('`', start + 1));
    // eslint-disable-next-line no-new-func
    const initSql = new Function('taskTooEarly', 'taskNeedsOwner', 'taskOverdue', `return \`${tpl}\`;`)(tooEarly, needsOwner, overdue);
    await query("UPDATE tasks SET status = 'open', claimed_by = NULL, not_before = NOW() + INTERVAL '1 hour' WHERE id = $1", [A]);
    const init = (await query(initSql, ['daas', 1])).rows;
    assert.equal(init.at(-1).id, A);
    assert.equal(init.at(-1).too_early, true);

    // Issue #242: overdue, by the database clock. An auto card still open OVERDUE_AFTER_HOURS
    // after its time is marked; one not yet that far past, one not marked auto, and one held
    // are not.
    const O = (await call('POST', '/api/tasks', { project: 'daas', title: 'overdue IG', auto: true, not_before: taipei(3600e3) })).body.id;
    const P = (await call('POST', '/api/tasks', { project: 'daas', title: 'by hand', not_before: taipei(3600e3) })).body.id;
    const ago = (id, hours) => query(`UPDATE tasks SET not_before = NOW() - INTERVAL '${hours} hours' WHERE id = $1`, [id]);
    await ago(O, OVERDUE_AFTER_HOURS - 0.5);
    assert.equal((await listed(O)).overdue, false);
    assert.equal((await listed(O)).too_early, false);
    await ago(O, OVERDUE_AFTER_HOURS + 0.5);
    await ago(P, OVERDUE_AFTER_HOURS + 0.5);
    assert.equal((await listed(O)).overdue, true);
    assert.equal((await listed(P)).overdue, false);
    const mine = (await call('GET', '/api/tasks?mine=true&project=daas')).body.find((r) => r.id === O);
    assert.equal(mine.overdue, true);
    assert.equal(mine.opened_by_me, true);
    // A colleague's overdue card: every list says it is overdue, and that this person did not
    // open it; init does not mark it for this person, nor put it first.
    actor = VIN;
    const V = (await call('POST', '/api/tasks', { project: 'daas', title: 'Vin overdue', auto: true, not_before: taipei(3600e3) })).body.id;
    actor = MEMBER6;
    await ago(V, OVERDUE_AFTER_HOURS + 1);
    assert.equal((await listed(V)).overdue, true);
    assert.equal((await listed(V)).opened_by_me, false);
    // Init lists this person's overdue card first, ahead of the card they hold and of the
    // colleague's older overdue card, so the cut to five keeps it.
    await query("UPDATE tasks SET status = 'claimed', claimed_by = 1, claimed_at = NOW() WHERE id = $1", [ready.body.id]);
    await query("UPDATE tasks SET created_at = NOW() - INTERVAL '1 day' WHERE id = $1", [V]);
    const initRows = (await query(initSql, ['daas', 1])).rows;
    assert.equal(initRows[0].id, O);
    assert.equal(initRows[0].overdue, true);
    assert.equal(initRows.find((r) => r.id === V).overdue, false);
    // Taken, it is no longer overdue; a deferral moves its time, so it is not overdue again
    // until that new time is as far past.
    assert.equal((await call('PUT', `/api/tasks/${O}/claim`, { session_id: 'late run', scheduled_run: true })).status, 200);
    assert.equal((await query(`SELECT ${overdue('t')} AS o FROM tasks t WHERE id = $1`, [O])).rows[0].o, false);
    const deferred = await call('PUT', `/api/tasks/${O}/drop`, { reason: 'not yet', retry_at: taipei(3600e3) });
    assert.equal(deferred.status, 200);
    assert.equal((await listed(O)).overdue, false);
    assert.equal((await listed(O)).too_early, true);
  } finally {
    if (server) server.close();
    if (pool) await pool.end().catch(() => {});
    db.stop();
  }
});
