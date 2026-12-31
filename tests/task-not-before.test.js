// Issue #242, part 1 — a card that waits for its time.
//
// A card may say "not before 12/18 11:00": it is listed, marked, and cannot be claimed until
// then, decided in the same UPDATE as every claim. A session that finds the check still
// impossible drops the card with `retry_at`, which defers it; an `auto` card deferred too many
// times stops being taken by scheduled runs and waits for its owner.
//
// See openspec/changes/v1.33.24-a-card-that-waits-for-its-time/spec.md. What only SQL decides
// (the cap on the count before this deferral, the markers, the order) is proved against a real
// Postgres in tests/task-not-before-real-db.test.js; the fake query here proves the routes.

// The person's clock, for the local times the session start and the notice print. Each test
// file runs in its own process, so this reaches no other file.
process.env.TZ = 'Asia/Taipei';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  normalizeTaskCreate, normalizeTaskDefer, normalizeTaskReschedule, parseTaskTime, deferNote, deferLimitNote,
  MAX_DEFERS, OVERDUE_AFTER_HOURS,
} from '../shared/task-body.js';
import { createTasksRouter } from '../src/routes/tasks.js';
import { renderSessionContext } from '../hooks/lib/render-session-context.js';
import { fetchProjectTasks } from '../hooks/lib/fetch-project-tasks.js';
import { taskDeferNotice, taskRescheduleNotice } from '../mcp/lib/memory-keeping.js';
import { cardMarker } from '../client/src/pages/Portal/tasks-vm.js';

const repoRoot = join(fileURLToPath(import.meta.url), '..', '..');
const read = (p) => readFileSync(join(repoRoot, p), 'utf8');

const FUTURE = '2099-12-18T11:00:00+08:00';
const FUTURE_ISO = new Date(FUTURE).toISOString();

// ── the normaliser ──────────────────────────────────────────────────────────────────────

describe('parseTaskTime — a time with its offset, or nothing', () => {
  it('reads Z and ±hh:mm, and answers the instant in ISO form', () => {
    assert.deepEqual(parseTaskTime('2026-12-18T11:00:00+08:00', 'not_before'), { ok: true, value: '2026-12-18T03:00:00.000Z' });
    assert.deepEqual(parseTaskTime('2026-12-18T03:00Z', 'not_before'), { ok: true, value: '2026-12-18T03:00:00.000Z' });
  });

  it('answers null for no value', () => {
    for (const v of [undefined, null, '']) assert.deepEqual(parseTaskTime(v, 'not_before'), { ok: true, value: null });
  });

  it('a leap day is a day', () => {
    assert.deepEqual(parseTaskTime('2028-02-29T11:00:00+08:00', 'not_before'), { ok: true, value: '2028-02-29T03:00:00.000Z' });
  });

  it('refuses a time without an offset — the server would read it as UTC — and anything else', () => {
    // 02-30 and 24:00 are refused rather than rolled into the next day or month: a typo must
    // not quietly become another date. Year 0 would reach Postgres, which refuses it with a 500.
    for (const v of ['2026-12-18T11:00', '2026-12-18', '12/18 11:00', 'tomorrow', 42, '2026-13-40T11:00:00+08:00',
      '2026-02-30T11:00:00+08:00', '2027-02-29T11:00:00Z', '2026-12-18T24:00:00Z', '2026-12-18T11:60:00Z',
      '0000-01-01T00:00:00Z', '1969-12-31T23:59:59Z']) {
      const r = parseTaskTime(v, 'not_before');
      assert.equal(r.ok, false, String(v));
      assert.match(r.error, /^not_before must be a time with its offset, e\.g\. 2026-12-18T11:00:00\+08:00$/);
    }
  });

  it('refuses a time past the end of year 9999 in UTC, and says that is the limit (PR #243 review)', () => {
    // 9999-12-31T23:59:59-08:00 is 10000-01-01 in UTC. toISOString writes that year as
    // +010000, which Postgres cannot read, so it reached the INSERT and came back as a 500.
    for (const field of ['not_before', 'retry_at']) {
      const r = parseTaskTime('9999-12-31T23:59:59-08:00', field);
      assert.equal(r.ok, false);
      assert.equal(r.error, `${field} is past the end of year 9999 in UTC, the latest time OwnMind accepts`);
    }
    // The last instants of 9999 are inside the limit, fractions of a second included.
    assert.deepEqual(parseTaskTime('9999-12-31T23:59:59Z', 'not_before'), { ok: true, value: '9999-12-31T23:59:59.000Z' });
    assert.deepEqual(parseTaskTime('9999-12-31T23:59:59.5Z', 'not_before'), { ok: true, value: '9999-12-31T23:59:59.500Z' });
  });
});

describe('normalizeTaskCreate — not_before', () => {
  it('keeps not_before as an instant, null when absent', () => {
    assert.equal(normalizeTaskCreate({ project: 'p', title: 't', not_before: FUTURE }).task.not_before, FUTURE_ISO);
    assert.equal(normalizeTaskCreate({ project: 'p', title: 't' }).task.not_before, null);
  });

  it('refuses a card whose not_before has no offset', () => {
    const r = normalizeTaskCreate({ project: 'p', title: 't', not_before: '2026-12-18T11:00' });
    assert.equal(r.ok, false);
    assert.match(r.error, /not_before must be a time with its offset/);
  });
});

describe('normalizeTaskDefer — retry_at', () => {
  const now = new Date('2026-12-18T03:00:00Z');

  it('no retry_at is a plain drop', () => {
    assert.deepEqual(normalizeTaskDefer({ reason: 'x' }, now), { ok: true, retry_at: null });
  });

  it('a future retry_at defers to that instant', () => {
    assert.deepEqual(normalizeTaskDefer({ retry_at: '2026-12-19T11:00:00+08:00' }, now), { ok: true, retry_at: '2026-12-19T03:00:00.000Z' });
  });

  it('refuses a retry_at that is not later than now, or has no offset', () => {
    const past = normalizeTaskDefer({ retry_at: '2026-12-18T11:00:00+08:00' }, now);
    assert.equal(past.ok, false);
    assert.equal(past.error, 'retry_at must be later than now');
    const bare = normalizeTaskDefer({ retry_at: '2026-12-19T11:00' }, now);
    assert.equal(bare.ok, false);
    assert.match(bare.error, /^retry_at must be a time with its offset/);
  });
});

describe('normalizeTaskReschedule — the new time, or none (PR #243 review)', () => {
  const NOW = new Date('2026-12-18T00:00:00Z');

  it('a future time is the new time; null or an empty string clears it', () => {
    assert.deepEqual(normalizeTaskReschedule({ not_before: FUTURE }, NOW), { ok: true, not_before: FUTURE_ISO });
    for (const v of [null, '']) assert.deepEqual(normalizeTaskReschedule({ not_before: v }, NOW), { ok: true, not_before: null });
  });

  it('a call that names no time at all is refused, so a forgotten argument does not free the card', () => {
    const r = normalizeTaskReschedule({}, NOW);
    assert.equal(r.ok, false);
    assert.equal(r.error, 'not_before is required: the new time with its offset, or null to clear it');
  });

  it('a time not later than now, a time without an offset, or past the limit is refused', () => {
    assert.equal(normalizeTaskReschedule({ not_before: '2026-12-17T11:00:00+08:00' }, NOW).error,
      'not_before must be later than now; pass null to clear it');
    assert.equal(normalizeTaskReschedule({ not_before: '2026-12-18T11:00' }, NOW).ok, false);
    assert.equal(normalizeTaskReschedule({ not_before: '9999-12-31T23:59:59-08:00' }, NOW).ok, false);
  });
});

describe('the notes a deferral appends to the card', () => {
  const at = new Date('2026-12-18T03:00:00Z');
  it('names who, until when and why', () => {
    assert.equal(deferNote({ name: 'member-6', reason: 'IG run not in yet', at, until: '2026-12-19T03:00:00.000Z' }),
      '\n\n[deferred 2026-12-18T03:00:00.000Z by member-6 until 2026-12-19T03:00:00.000Z] IG run not in yet');
  });
  it('the cap says it waits for its owner and no scheduled run takes it', () => {
    const n = deferLimitNote({ name: 'member-6', reason: 'still late', at });
    assert.match(n, /^\n\n\[deferred 2026-12-18T03:00:00\.000Z by member-6\] still late — /);
    assert.match(n, new RegExp(`deferred ${MAX_DEFERS} times already`));
    assert.match(n, /owner decides/);
  });
});

// ── the router ──────────────────────────────────────────────────────────────────────────

function authAs(user) { return (req, res, next) => { req.user = user; next(); }; }
const MEMBER6 = { id: 2, name: 'member-6', role: 'user' };

function scriptedQuery(answers) {
  const calls = [];
  const fn = async (text, values) => {
    calls.push({ text, values });
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return { rows: next || [] };
  };
  fn.calls = calls;
  return fn;
}

function buildApp(query, user = MEMBER6) {
  const app = express();
  app.use(express.json());
  app.use('/api/tasks', createTasksRouter({ query, auth: authAs(user), logger: { error() {} } }));
  return app;
}

function request(app, method, path, body) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const payload = body === undefined ? null : JSON.stringify(body);
      const req = http.request({ host: '127.0.0.1', port, method, path,
        headers: payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {} },
      (r) => {
        let data = '';
        r.on('data', (c) => { data += c; });
        r.on('end', () => { server.close(); try { resolve({ status: r.statusCode, body: JSON.parse(data) }); } catch { resolve({ status: r.statusCode, body: data }); } });
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  });
}

const OPEN = { id: 12, user_id: 2, project: 'daas', title: 'T', body: '', status: 'open', is_private: false, auto: true, claimed_by: null, holder_name: null };

describe('POST /api/tasks — not_before is stored', () => {
  it('inserts the instant', async () => {
    const q = scriptedQuery([[{ id: 12, status: 'open', not_before: FUTURE_ISO }]]);
    const r = await request(buildApp(q), 'POST', '/api/tasks', { project: 'daas', title: 'T', not_before: FUTURE });
    assert.equal(r.status, 201);
    assert.match(q.calls[0].text, /INSERT INTO tasks \(user_id, project, title, body, links, auto, is_private, not_before\)/);
    assert.equal(q.calls[0].values[7], FUTURE_ISO);
    assert.match(q.calls[0].text, /RETURNING[^;]*not_before/);
  });

  it('refuses a time without an offset before the database', async () => {
    const q = scriptedQuery([]);
    const r = await request(buildApp(q), 'POST', '/api/tasks', { project: 'daas', title: 'T', not_before: '2026-12-18T11:00' });
    assert.equal(r.status, 400);
    assert.equal(q.calls.length, 0);
  });

  it('a time past the limit is a 400 naming the limit, not a 500 from the database', async () => {
    const q = scriptedQuery([]);
    const r = await request(buildApp(q), 'POST', '/api/tasks', { project: 'daas', title: 'T', not_before: '9999-12-31T23:59:59-08:00' });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'not_before is past the end of year 9999 in UTC, the latest time OwnMind accepts');
    assert.equal(q.calls.length, 0);
  });
});

describe('PUT /api/tasks/:id/claim — not before its time', () => {
  it('the UPDATE that decides every claim also refuses an open card whose time has not come', async () => {
    const q = scriptedQuery([[{ id: 12, status: 'claimed' }]]);
    await request(buildApp(q), 'PUT', '/api/tasks/12/claim', { tool: 'claude-code', session_id: 's1' });
    assert.match(q.calls[0].text, /\(status = 'open' AND \(not_before IS NULL OR not_before <= NOW\(\)\)\) OR \(status = 'claimed' AND claimed_by = \$2\)/);
  });

  it('a claim leaves the count alone, so a card waiting for its owner keeps its mark once handed back (PR #243 review)', async () => {
    // A run that took such a card and handed it straight back used to clear the mark: its
    // owner was never told the card waits for them. Only the owner changing its time, or a
    // reopen, starts the count over.
    const q = scriptedQuery([[{ id: 12, status: 'claimed' }]]);
    await request(buildApp(q), 'PUT', '/api/tasks/12/claim', {});
    const { text } = q.calls[0];
    assert.doesNotMatch(text.slice(0, text.indexOf('WHERE')), /defer_count/);
    // The answer still says whether the card is auto.
    assert.match(text, /RETURNING[^;]*\bauto\b/);
  });

  it('answers 409 naming the card and the time, in `error` itself', async () => {
    const q = scriptedQuery([[], [{ ...OPEN, not_before: FUTURE_ISO, too_early: true }]]);
    const r = await request(buildApp(q), 'PUT', '/api/tasks/12/claim', {});
    assert.equal(r.status, 409);
    assert.equal(r.body.error, `Card #12 waits until ${FUTURE_ISO}; nobody can take it before then`);
    assert.equal(r.body.not_before, FUTURE_ISO);
  });

  it('a card whose time came between the refused UPDATE and the read is not called "not open"', async () => {
    // A run that fires on the dot can lose this race; told "not open" it would stop for good.
    const q = scriptedQuery([[], [{ ...OPEN, not_before: '2026-01-01T00:00:00.000Z', too_early: false }]]);
    const r = await request(buildApp(q), 'PUT', '/api/tasks/12/claim', {});
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'Card #12 became free to take just now; claim it again');
  });
});

describe('PUT /api/tasks/:id/claim with scheduled_run — a run takes only a free auto card (PR #243 review)', () => {
  it('the UPDATE takes an open auto card whose time has come, and nothing a session already holds', async () => {
    // Two runs work under one account: without this, the second "moved" the first one's claim.
    const q = scriptedQuery([[{ id: 12, status: 'claimed', auto: true }]]);
    const r = await request(buildApp(q), 'PUT', '/api/tasks/12/claim', { session_id: 'r1', scheduled_run: true });
    assert.equal(r.status, 200);
    const { text } = q.calls[0];
    assert.match(text, /\(status = 'open' AND \(not_before IS NULL OR not_before <= NOW\(\)\)\) AND auto = TRUE/);
    assert.doesNotMatch(text, /status = 'claimed' AND claimed_by/);
  });

  it('only a card this account opened: the body of a card is the run\'s whole brief', async () => {
    // Nobody is watching a scheduled run, so what it is told to do has to come from the person
    // whose account and machine it uses.
    const mine = scriptedQuery([[{ id: 12, status: 'claimed', auto: true }]]);
    await request(buildApp(mine), 'PUT', '/api/tasks/12/claim', { scheduled_run: true });
    assert.match(mine.calls[0].text, /AND auto = TRUE AND user_id = \$2/);

    const theirs = scriptedQuery([[], [{ ...OPEN, user_id: 1, not_before: null, too_early: false }]]);
    const r = await request(buildApp(theirs), 'PUT', '/api/tasks/12/claim', { scheduled_run: true });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'Card #12 was opened by someone else; a scheduled run takes only cards its own account opened (ownmind_task_list with mine=true lists them)');
    assert.equal(r.body.own, false);
  });

  it('someone else\'s card is refused as theirs before its time is looked at, so the run does not come back for it', async () => {
    const q = scriptedQuery([[], [{ ...OPEN, user_id: 1, not_before: FUTURE_ISO, too_early: true }]]);
    const r = await request(buildApp(q), 'PUT', '/api/tasks/12/claim', { scheduled_run: true });
    assert.match(r.body.error, /was opened by someone else/);
    assert.equal(r.body.not_before, undefined);
  });

  it('without it, a person in a conversation still moves their own claim here, as before', async () => {
    for (const scheduled_run of [undefined, false, 'true']) {
      const q = scriptedQuery([[{ id: 12, status: 'claimed' }]]);
      await request(buildApp(q), 'PUT', '/api/tasks/12/claim', { scheduled_run });
      assert.match(q.calls[0].text, /OR \(status = 'claimed' AND claimed_by = \$2\)/, String(scheduled_run));
      assert.doesNotMatch(q.calls[0].text, /auto = TRUE/, String(scheduled_run));
      assert.doesNotMatch(q.calls[0].text, /AND user_id = \$2\)/, 'a person takes anyone\'s card, as before');
    }
  });

  it('a card not marked auto is refused by name, before its time is looked at, so the run stops', async () => {
    for (const card of [
      { ...OPEN, auto: false, not_before: null, defer_count: MAX_DEFERS, too_early: false, needs_owner: true },
      { ...OPEN, auto: false, not_before: FUTURE_ISO, too_early: true },
      { ...OPEN, auto: false, not_before: null, too_early: false },
      { ...OPEN, auto: false, user_id: 1, not_before: null, too_early: false },
    ]) {
      const q = scriptedQuery([[], [card]]);
      const r = await request(buildApp(q), 'PUT', '/api/tasks/12/claim', { scheduled_run: true });
      assert.equal(r.status, 409);
      assert.equal(r.body.error, 'Card #12 is not marked auto; a scheduled run never takes it');
    }
  });

  it('a card held already is refused naming the holder (two runs under one account: the real-database test)', async () => {
    const q = scriptedQuery([[], [{ ...OPEN, status: 'claimed', claimed_by: 2, holder_name: 'member-6', claimed_at: '2026-12-23T01:00:00.000Z' }]]);
    const r = await request(buildApp(q), 'PUT', '/api/tasks/12/claim', { scheduled_run: true });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'Task already claimed by member-6 since 2026-12-23T01:00:00.000Z');
  });

  it('an auto card whose time has not come is refused naming the time, as without it', async () => {
    const q = scriptedQuery([[], [{ ...OPEN, not_before: FUTURE_ISO, too_early: true }]]);
    const r = await request(buildApp(q), 'PUT', '/api/tasks/12/claim', { scheduled_run: true });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, `Card #12 waits until ${FUTURE_ISO}; nobody can take it before then`);
  });
});

describe('PUT /api/tasks/:id/reopen — a reopened card starts its deferrals over', () => {
  it('the UPDATE clears not_before and the count, so the cap is not spent before the first deferral', async () => {
    const q = scriptedQuery([[{ ...OPEN, status: 'done', defer_count: MAX_DEFERS }], [{ id: 12, status: 'open' }]]);
    const r = await request(buildApp(q), 'PUT', '/api/tasks/12/reopen', { note: 'the check was wrong' });
    assert.equal(r.status, 200);
    assert.match(q.calls[1].text, /UPDATE tasks SET status = 'open'[^;]*not_before = NULL, defer_count = 0/);
  });
});

describe('PUT /api/tasks/:id/reschedule — the person who opened the card changes its time (PR #243 review)', () => {
  it('one UPDATE, by the owner, on an open card: the new time and a note', async () => {
    const q = scriptedQuery([[{ id: 12, status: 'open', not_before: FUTURE_ISO, defer_count: 0, too_early: true, needs_owner: false }]]);
    const r = await request(buildApp(q), 'PUT', '/api/tasks/12/reschedule', { not_before: FUTURE });
    assert.equal(r.status, 200);
    assert.equal(r.body.not_before, FUTURE_ISO);
    assert.equal(q.calls.length, 1);
    const { text, values } = q.calls[0];
    assert.match(text, /UPDATE tasks SET not_before = \$3::timestamptz,[^;]*body = body \|\| \$4, updated_at = NOW\(\)/);
    assert.match(text, /WHERE id = \$1 AND user_id = \$2 AND status = 'open'/);
    assert.match(text, /RETURNING[^;]*not_before[^;]*too_early[^;]*needs_owner/);
    assert.deepEqual(values.slice(0, 3), ['12', 2, FUTURE_ISO]);
    assert.ok(values[3].startsWith('\n\n[time changed '), values[3]);
    assert.ok(values[3].endsWith(` by member-6] waits until ${FUTURE_ISO}`), values[3]);
  });

  it('a card not marked auto starts its count over; an auto card keeps it, so a run cannot reset the cap', async () => {
    // A card not marked auto has no cap: its count only decides the needs_owner mark, which a
    // cleared time used to set on an ordinary card deferred 3 times (PR #243 review). An auto
    // card keeps it: a scheduled run works under its owner's account, the server cannot tell
    // the two apart, and a reset here would let a run defer it forever.
    const q = scriptedQuery([[{ id: 12, status: 'open' }]]);
    await request(buildApp(q), 'PUT', '/api/tasks/12/reschedule', { not_before: FUTURE });
    assert.match(q.calls[0].text, /defer_count = CASE WHEN auto THEN defer_count ELSE 0 END/);
  });

  it('null clears the time', async () => {
    const q = scriptedQuery([[{ id: 12, status: 'open', not_before: null, defer_count: 0, too_early: false, needs_owner: false }]]);
    const r = await request(buildApp(q), 'PUT', '/api/tasks/12/reschedule', { not_before: null });
    assert.equal(r.status, 200);
    assert.equal(q.calls[0].values[2], null);
    assert.ok(q.calls[0].values[3].endsWith(' by member-6] no longer waits; anyone can take it now'), q.calls[0].values[3]);
  });

  it('anyone else who can see the card is refused: the UPDATE names the owner, and the answer says who may', async () => {
    const q = scriptedQuery([[], [{ ...OPEN, user_id: 3, not_before: FUTURE_ISO, too_early: true }]]);
    const r = await request(buildApp(q), 'PUT', '/api/tasks/12/reschedule', { not_before: null });
    assert.equal(r.status, 403);
    assert.equal(r.body.error, 'Only the person who opened card #12 can change its time');
    assert.equal(q.calls.filter((c) => /^\s*UPDATE/.test(c.text)).length, 1);
  });

  it('an admin who did not open it is refused too', async () => {
    const q = scriptedQuery([[], [{ ...OPEN, user_id: 3 }]]);
    const r = await request(buildApp(q, { id: 2, name: 'Vin', role: 'admin' }), 'PUT', '/api/tasks/12/reschedule', { not_before: null });
    assert.equal(r.status, 403);
  });

  it('a card that was open again by the time it is read changed just now: try again, not "only an open card"', async () => {
    const q = scriptedQuery([[], [{ ...OPEN, status: 'open' }]]);
    const r = await request(buildApp(q), 'PUT', '/api/tasks/12/reschedule', { not_before: FUTURE });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'Card #12 changed just now; change its time again');
  });

  it('a card that is not open is 409 naming its state; one the caller may not see is 404', async () => {
    let q = scriptedQuery([[], [{ ...OPEN, status: 'claimed' }]]);
    let r = await request(buildApp(q), 'PUT', '/api/tasks/12/reschedule', { not_before: FUTURE });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, "Card #12 is claimed; only an open card's time can be changed");
    q = scriptedQuery([[], []]);
    r = await request(buildApp(q), 'PUT', '/api/tasks/12/reschedule', { not_before: FUTURE });
    assert.equal(r.status, 404);
  });

  it('a bad or missing time is refused before the database', async () => {
    for (const body of [{}, { not_before: '2026-12-18T11:00' }, { not_before: '2000-01-01T00:00:00Z' }]) {
      const q = scriptedQuery([]);
      const r = await request(buildApp(q), 'PUT', '/api/tasks/12/reschedule', body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(q.calls.length, 0);
    }
  });
});

describe('GET /api/tasks — every list says whether a card waits', () => {
  for (const path of ['/api/tasks?project=daas', '/api/tasks?mine=true', '/api/tasks?project=daas&full=true', '/api/tasks?mine=true&full=true&closed=month']) {
    it(`${path} carries not_before, defer_count, too_early and needs_owner`, async () => {
      const q = scriptedQuery([[]]);
      await request(buildApp(q), 'GET', path);
      const sql = q.calls[0].text;
      assert.match(sql, /t\.not_before/);
      assert.match(sql, /t\.defer_count/);
      assert.match(sql, /\(t\.status = 'open' AND t\.not_before IS NOT NULL AND t\.not_before > NOW\(\)\) AS too_early/);
      assert.match(sql, new RegExp(`\\(t\\.status = 'open' AND t\\.auto = FALSE AND t\\.not_before IS NULL AND t\\.defer_count >= ${MAX_DEFERS}\\) AS needs_owner`));
    });
  }

  for (const path of ['/api/tasks?project=daas', '/api/tasks?mine=true', '/api/tasks?project=daas&full=true']) {
    it(`${path} carries overdue: an auto card still open ${OVERDUE_AFTER_HOURS} hours after its time (#242)`, async () => {
      const q = scriptedQuery([[]]);
      await request(buildApp(q), 'GET', path);
      assert.match(q.calls[0].text, new RegExp(`\\(t\\.status = 'open' AND t\\.auto = TRUE AND t\\.not_before IS NOT NULL AND t\\.not_before <= NOW\\(\\) - INTERVAL '${OVERDUE_AFTER_HOURS} hours'\\) AS overdue`));
      // Whose it is, decided here like held_by_me, so a client never needs its own id.
      assert.match(q.calls[0].text, /\(t\.user_id = \$1\) AS opened_by_me/);
    });
  }

  it('the admin list, which names no caller, says FALSE for opened_by_me rather than reference a parameter it is not given', async () => {
    const q = scriptedQuery([[]]);
    await request(buildApp(q, { id: 9, name: 'admin', role: 'admin' }), 'GET', '/api/tasks?all=true');
    assert.match(q.calls[0].text, /FALSE AS opened_by_me/);
    assert.deepEqual(q.calls[0].values, []);
  });

  it('cards that can be taken now come before cards still waiting', async () => {
    const q = scriptedQuery([[]]);
    await request(buildApp(q), 'GET', '/api/tasks?project=daas');
    assert.match(q.calls[0].text, /WHEN t\.status = 'claimed' THEN 0\s+WHEN t\.status = 'open' AND \(t\.not_before IS NULL OR t\.not_before <= NOW\(\)\) THEN 1\s+WHEN t\.status = 'open' THEN 2/);
  });
});

describe('PUT /api/tasks/:id/drop with retry_at — defer', () => {
  // What the UPDATE computes (the new not_before, the count, the marker) is only proved by the
  // real-database test; the scripted answer here would agree with any SQL.
  it('one UPDATE: open again, not_before = retry_at, one more deferral, the note; holder only', async () => {
    const q = scriptedQuery([[{ id: 12, status: 'open' }]]);
    const r = await request(buildApp(q), 'PUT', '/api/tasks/12/drop', { reason: 'IG run not in yet', retry_at: FUTURE });
    assert.equal(r.status, 200);
    const { text, values } = q.calls[0];
    assert.match(text, /status = 'open'/);
    assert.match(text, /WHERE id = \$1 AND status = 'claimed' AND claimed_by = \$2/);
    assert.match(text, /claimed_by = NULL, claimed_tool = NULL, claimed_session = NULL, claimed_at = NULL/);
    assert.deepEqual(values.slice(0, 3), ['12', 2, FUTURE_ISO]);
    assert.match(values[3], new RegExp(`by member-6 until ${FUTURE_ISO.replace(/\./g, '\\.')}\\] IG run not in yet$`));
    assert.match(text, /RETURNING[^;]*needs_owner/);
  });

  it('an auto card already deferred MAX_DEFERS times is handed to its owner in the same UPDATE', async () => {
    const q = scriptedQuery([[{ id: 12, status: 'open' }]]);
    const r = await request(buildApp(q), 'PUT', '/api/tasks/12/drop', { reason: 'still late', retry_at: FUTURE });
    assert.equal(r.status, 200);
    const { text, values } = q.calls[0];
    // Old values on the right of SET: the cap is decided on the count before this deferral,
    // and a deferral that did not happen is not counted.
    const capped = `\\(auto AND defer_count >= ${MAX_DEFERS}\\)`;
    assert.match(text, new RegExp(`defer_count = CASE WHEN ${capped} THEN defer_count ELSE defer_count \\+ 1 END`));
    assert.match(text, new RegExp(`not_before = CASE WHEN ${capped} THEN NULL ELSE \\$3::timestamptz END`));
    assert.match(text, new RegExp(`auto = CASE WHEN ${capped} THEN FALSE ELSE auto END`));
    assert.match(text, new RegExp(`body = body \\|\\| CASE WHEN ${capped} THEN \\$5 ELSE \\$4 END`));
    assert.match(values[4], /owner decides/);
  });

  it('a bad retry_at is refused before the database', async () => {
    for (const retry_at of ['2026-12-19T11:00', '2000-01-01T00:00:00Z', '9999-12-31T23:59:59-08:00']) {
      const q = scriptedQuery([]);
      const r = await request(buildApp(q), 'PUT', '/api/tasks/12/drop', { reason: 'x', retry_at });
      assert.equal(r.status, 400, retry_at);
      assert.equal(q.calls.length, 0);
    }
  });

  it('a plain drop leaves not_before and defer_count alone', async () => {
    const q = scriptedQuery([[{ id: 12, status: 'open' }]]);
    await request(buildApp(q), 'PUT', '/api/tasks/12/drop', { reason: 'out of time' });
    assert.ok(!/not_before|defer_count/.test(q.calls[0].text.split('RETURNING')[0]), q.calls[0].text);
  });

  it('a card held by someone else is 403, as before', async () => {
    const q = scriptedQuery([[], [{ ...OPEN, status: 'claimed', claimed_by: 7, holder_name: 'Vin' }]]);
    const r = await request(buildApp(q), 'PUT', '/api/tasks/12/drop', { reason: 'x', retry_at: FUTURE });
    assert.equal(r.status, 403);
  });

  it('every statement references exactly the parameters it is given', async () => {
    const q = scriptedQuery(Array.from({ length: 6 }, () => [{ ...OPEN }]));
    const app = buildApp(q);
    await request(app, 'POST', '/api/tasks', { project: 'daas', title: 't', not_before: FUTURE });
    await request(app, 'PUT', '/api/tasks/12/drop', { reason: 'r', retry_at: FUTURE });
    await request(app, 'GET', '/api/tasks?project=daas');
    for (const { text, values } of q.calls) {
      const used = new Set((text.match(/\$(\d+)/g) || []).map((m) => Number(m.slice(1))));
      const max = used.size ? Math.max(...used) : 0;
      assert.equal(max, values.length, text);
      for (let i = 1; i <= max; i += 1) assert.ok(used.has(i), `$${i} unused:\n${text}`);
    }
  });
});

// ── the migration and init ──────────────────────────────────────────────────────────────

describe('db/037 and init', () => {
  it('adds the two columns, additively', () => {
    const sql = read('db/037_task_not_before.sql');
    assert.match(sql, /ADD COLUMN IF NOT EXISTS not_before\s+TIMESTAMPTZ/);
    assert.match(sql, /ADD COLUMN IF NOT EXISTS defer_count\s+INT NOT NULL DEFAULT 0/);
  });

  it('init\'s project cards carry the two markers too', () => {
    const src = read('src/routes/memory.js');
    const lookup = src.slice(src.indexOf('let tasksForProject'), src.indexOf('init tasks lookup failed'));
    assert.match(lookup, /AS too_early/);
    assert.match(lookup, /AS needs_owner/);
    assert.match(lookup, /not_before: t\.not_before/);
  });

  it('init\'s project cards carry overdue for this person\'s own cards, and such a card comes first, before the cut to five (#242)', () => {
    const src = read('src/routes/memory.js');
    const lookup = src.slice(src.indexOf('let tasksForProject'), src.indexOf('init tasks lookup failed'));
    assert.match(lookup, /\(\$\{taskOverdue\('t'\)\} AND t\.user_id = \$2\) AS overdue/);
    assert.match(lookup, /ORDER BY \(\$\{taskOverdue\('t'\)\} AND t\.user_id = \$2\) DESC, /);
    assert.match(lookup, /\.\.\.\(t\.overdue === true \? \{ not_before: t\.not_before, overdue: true \} : \{\}\)/);
  });
});

// ── the MCP side ────────────────────────────────────────────────────────────────────────

describe('the MCP side', () => {
  const src = read('mcp/index.js');
  const tool = (name) => src.slice(src.indexOf(`name: "${name}"`), src.indexOf('name: "', src.indexOf(`name: "${name}"`) + 10));

  it('create takes not_before with its offset; claim and list say what it does', () => {
    assert.match(tool('ownmind_task_create'), /not_before: \{ type: "string"/);
    assert.match(tool('ownmind_task_create'), /\+08:00/);
    assert.match(tool('ownmind_task_claim'), /not_before/);
    assert.match(tool('ownmind_task_list'), /too_early/);
    assert.match(tool('ownmind_task_list'), new RegExp(`overdue=true was for a scheduled run and is still open ${OVERDUE_AFTER_HOURS} or more hours after its not_before, and opened_by_me says whether this person opened it`));
  });

  it('drop takes retry_at and the handler sends it, and relays the notice', () => {
    assert.match(tool('ownmind_task_drop'), /retry_at: \{ type: "string"/);
    // The cap is written into the description as a number; it must be the one the server uses.
    assert.match(tool('ownmind_task_drop'), new RegExp(`deferred ${MAX_DEFERS} times is not deferred a ${MAX_DEFERS + 1}th time`));
    const handler = src.slice(src.indexOf('case "ownmind_task_drop"'), src.indexOf('case "ownmind_bug_report_status"'));
    assert.match(handler, /retry_at: args\.retry_at/);
    assert.match(handler, /taskDeferNotice\(/);
  });

  it('reschedule: the owner\'s tool, never a way past a card\'s time on a run (PR #243 review)', () => {
    const def = tool('ownmind_task_reschedule');
    assert.match(def, /not_before: \{ type: "string"/);
    assert.match(def, /required: \["id", "not_before"\]/);
    assert.match(def, /only the person who opened the card/i);
    assert.match(def, /never from a scheduled run/i);
    assert.match(def, /never to put off a card/i);
    assert.match(def, /move that run to the new time/i);
    // The person who opened a card asks for it now: the claim's description points the way.
    assert.match(tool('ownmind_task_claim'), /ownmind_task_reschedule/);
    const handler = src.slice(src.indexOf('case "ownmind_task_reschedule"'), src.indexOf('case "ownmind_bug_report_status"'));
    assert.match(handler, /\/reschedule`/);
    assert.match(handler, /not_before: args\.not_before === '' \? null : args\.not_before/);
    assert.match(handler, /taskRescheduleNotice\(/);
    assert.match(src, /ownmind_task_reschedule: 'Task card time changed'/);
  });

  it('claim: a scheduled run says so, and the handler sends it as a boolean (PR #243 review)', () => {
    const def = tool('ownmind_task_claim');
    assert.match(def, /scheduled_run: \{ type: "boolean"/);
    assert.match(def, /a scheduled run passes scheduled_run: true/i);
    assert.match(def, /this person opened/);
    const handler = src.slice(src.indexOf('case "ownmind_task_claim"'), src.indexOf('case "ownmind_task_done"'));
    // "true" as text counts too: read as false, a run would fall back to a conversation's claim.
    assert.match(handler, /const scheduledRun = args\.scheduled_run === true \|\| args\.scheduled_run === 'true';/);
    assert.match(handler, /scheduled_run: scheduledRun,/);
  });

  it('the text every project gets does not tell the AI to write such a card unasked — the trial is DaaS only (part 2)', () => {
    // Part 2 adds that sentence for a DaaS session only, through taskCreateDescription
    // (tests/task-origin.test.js, tests/task-origin-client.test.js).
    assert.doesNotMatch(tool('ownmind_task_create'), /without being asked|without waiting to be asked|on your own/i);
    assert.match(tool('ownmind_task_create'), /taskCreateDescription\(/);
  });
});

describe('taskDeferNotice — what the person is told', () => {
  it('a deferral: until when, on the person\'s clock, and which deferral it was', () => {
    const n = taskDeferNotice({ id: 12, not_before: FUTURE_ISO, defer_count: 2, needs_owner: false });
    assert.equal(n, 'OwnMind 已經把卡片 #12 延到 2099-12-18 11:00 以後，這之前 AI 領不到這張卡（第 2 次延後），你不用做什麼');
  });

  it('the cap: who deferred it how often, that OwnMind stopped the AI taking it, what the owner does', () => {
    const n = taskDeferNotice({ id: 12, not_before: null, defer_count: MAX_DEFERS, needs_owner: true });
    assert.equal(n, `AI 延後 ${MAX_DEFERS} 次還是做不了卡片 #12，OwnMind 已經不讓 AI 自己再接這張卡。開卡的人要繼續，就在對話裡叫 AI 接卡片 #12`);
  });

  it('a plain drop has nothing to add', () => {
    assert.equal(taskDeferNotice({ id: 12, status: 'open' }), null);
    assert.equal(taskDeferNotice(null), null);
  });
});

describe('taskRescheduleNotice — what the person is told, and what is left for them to do', () => {
  it('an auto card with a new time: OwnMind does not move its run, so the AI is to', () => {
    assert.equal(taskRescheduleNotice({ id: 12, auto: true, not_before: FUTURE_ISO }),
      'OwnMind 已經把卡片 #12 改成 2099-12-18 11:00 以後才能做，這之前 AI 領不到這張卡。OwnMind 不會幫你改這張卡的排程，有排程的話，請 AI 改到 2099-12-18 11:00');
  });

  it('a card nobody runs unattended, with a new time: no AI takes it on its own then either', () => {
    assert.equal(taskRescheduleNotice({ id: 12, auto: false, not_before: FUTURE_ISO }),
      'OwnMind 已經把卡片 #12 改成 2099-12-18 11:00 以後才能做，這之前 AI 領不到這張卡。時間到了不會有 AI 自己來做，要做就在對話裡叫 AI 接卡片 #12');
  });

  it('cleared: an AI can take it now, and how to have it done now', () => {
    assert.equal(taskRescheduleNotice({ id: 12, auto: true, not_before: null }),
      'OwnMind 已經拿掉卡片 #12 的等待時間，AI 現在就能接這張卡。要馬上做，就在對話裡叫 AI 接卡片 #12');
    assert.equal(taskRescheduleNotice({ id: 12, auto: false, not_before: null }),
      'OwnMind 已經拿掉卡片 #12 的等待時間，AI 現在就能接這張卡。不會有 AI 自己來做，要做就在對話裡叫 AI 接卡片 #12');
  });

  it('nothing to say about an answer that is not a card', () => {
    assert.equal(taskRescheduleNotice(null), null);
    assert.equal(taskRescheduleNotice({ error: 'x' }), null);
  });
});

// ── session start and the console ───────────────────────────────────────────────────────

describe('the session-start Task cards block', () => {
  const base = { server_version: '1.33.24', profile: null, iron_rules_digest: null, principles: [] };

  it('fetchProjectTasks keeps the markers, only when they apply', async () => {
    const rows = [
      { id: 1, title: 'a', status: 'open', too_early: false, needs_owner: false, not_before: '2026-01-01T00:00:00.000Z' },
      { id: 2, title: 'b', status: 'open', too_early: true, needs_owner: false, not_before: FUTURE_ISO },
      { id: 3, title: 'c', status: 'open', too_early: false, needs_owner: true, not_before: null },
    ];
    const r = await fetchProjectTasks({ apiUrl: 'http://api', apiKey: 'k', project: 'daas',
      fetchJson: async () => ({ status: 200, body: JSON.stringify(rows) }) });
    assert.deepEqual(r.cards[0], { id: 1, title: 'a', status: 'open', holder: null });
    assert.deepEqual(r.cards[1], { id: 2, title: 'b', status: 'open', holder: null, not_before: FUTURE_ISO });
    assert.deepEqual(r.cards[2], { id: 3, title: 'c', status: 'open', holder: null, needs_owner: true });
  });

  it('prints them, and says a waiting card cannot be claimed yet', () => {
    const out = renderSessionContext({ ...base, tasks: { project: 'daas', cards: [
      { id: 2, title: 'check IG', status: 'open', holder: null, not_before: FUTURE_ISO },
      { id: 3, title: 'check FB', status: 'open', holder: null, needs_owner: true },
    ] } });
    // On the person's clock with its offset, so the AI does not relay 03:00 UTC as "03:00".
    assert.match(out, /- #2 — not before 2099-12-18T11:00\+08:00 — check IG/);
    assert.match(out, /- #3 — deferred too many times, waits for its owner — check FB/);
    assert.match(out, /cannot be claimed before that time/);
  });

  it('says nothing about waiting when no card waits', () => {
    const out = renderSessionContext({ ...base, tasks: { project: 'daas', cards: [{ id: 1, title: 'x', status: 'open', holder: null }] } });
    assert.doesNotMatch(out, /cannot be claimed before that time/);
    assert.doesNotMatch(out, /overdue/);
  });

  const PAST_ISO = '2026-12-18T03:00:00.000Z'; // 11:00 in Taipei

  it('fetchProjectTasks puts this person\'s overdue card first and keeps it past the cut to five, with its time (#242)', async () => {
    const rows = [
      { id: 1, title: 'a', status: 'claimed', held_by_me: true, opened_by_me: true, claimed_by: 2 },
      { id: 7, title: 'colleague', status: 'open', overdue: true, opened_by_me: false, not_before: PAST_ISO },
      { id: 2, title: 'b', status: 'open' }, { id: 3, title: 'c', status: 'open' },
      { id: 4, title: 'd', status: 'open' },
      { id: 6, title: 'check IG', status: 'open', too_early: false, overdue: true, opened_by_me: true, not_before: PAST_ISO },
    ];
    const r = await fetchProjectTasks({ apiUrl: 'http://api', apiKey: 'k', project: 'daas',
      fetchJson: async () => ({ status: 200, body: JSON.stringify(rows) }) });
    assert.deepEqual(r.cards.map((c) => c.id), [6, 1, 7, 2, 3]);
    assert.deepEqual(r.cards[0], { id: 6, title: 'check IG', status: 'open', holder: null, not_before: PAST_ISO, overdue: true });
    // A colleague's overdue card stays where it was and carries no mark: a run takes only its
    // own account's cards, so it is that colleague's to be told about.
    assert.deepEqual(r.cards[2], { id: 7, title: 'colleague', status: 'open', holder: null });
    // A server older than this one sends no `overdue`: the order and the cards are as before.
    const old = await fetchProjectTasks({ apiUrl: 'http://api', apiKey: 'k', project: 'daas',
      fetchJson: async () => ({ status: 200, body: JSON.stringify(rows.map(({ overdue, opened_by_me, ...rest }) => rest)) }) });
    assert.deepEqual(old.cards.map((c) => c.id), [1, 7, 2, 3, 4]);
    assert.equal(old.cards.some((c) => 'overdue' in c), false);
  });

  it('prints an overdue card first, its time on the person\'s clock, and what to do — not a cause it cannot know (#242)', () => {
    const out = renderSessionContext({ ...base, tasks: { project: 'daas', cards: [
      { id: 1, title: 'mine', status: 'claimed', holder: 'you' },
      { id: 2, title: 'check FB', status: 'open', holder: null, not_before: FUTURE_ISO },
      { id: 6, title: 'check IG', status: 'open', holder: null, not_before: PAST_ISO, overdue: true },
    ] } });
    const block = out.slice(out.indexOf('## Task cards (daas)'));
    const items = block.split('\n').filter((l) => l.startsWith('- #'));
    assert.equal(items[0], '- #6 — overdue: its time 2026-12-18T11:00+08:00 has passed and it is not done — check IG');
    assert.equal(items[1], '- #1 — claimed by you — mine');
    assert.match(items[2], /^- #2 — not before 2099-12-18T11:00\+08:00 — check FB$/);
    assert.ok(block.includes(`A card marked "overdue" is one this person opened for a scheduled run, and it is still open ${OVERDUE_AFTER_HOURS} or more hours after its time. `
      + 'In a scheduled or unattended run (nobody is reading this conversation), say nothing about it. '
      + 'Otherwise tell the person first, and ask whether to do it now in this conversation.'));
    // Both kinds can be there at once, and each says its own line.
    assert.match(block, /cannot be claimed before that time/);
    assert.doesNotMatch(block, /refused|machine was off|was not scheduled/);
  });

  it('a mark on a card that is not open is not printed: the list is not trusted to be fresh', () => {
    const out = renderSessionContext({ ...base, tasks: { project: 'daas', cards: [
      { id: 1, title: 'x', status: 'claimed', holder: 'you', overdue: true, not_before: PAST_ISO },
    ] } });
    assert.doesNotMatch(out, /overdue/);
  });
});

describe('the console card', () => {
  it('cardMarker: a waiting card, a card that waits for its owner, or nothing', () => {
    assert.deepEqual(cardMarker({ status: 'open', too_early: true, not_before: FUTURE_ISO }), { key: 'tasks.not_before', time: FUTURE_ISO });
    assert.deepEqual(cardMarker({ status: 'open', needs_owner: true, defer_count: MAX_DEFERS }), { key: 'tasks.needs_owner', count: MAX_DEFERS });
    assert.equal(cardMarker({ status: 'open', too_early: false, not_before: FUTURE_ISO }), null);
    assert.equal(cardMarker({ status: 'claimed' }), null);
    assert.equal(cardMarker(null), null);
  });

  it('TaskCard renders it, and the three languages have both sentences', () => {
    const jsx = read('client/src/pages/Portal/TasksPage.jsx');
    assert.match(jsx, /cardMarker\(card\)/);
    for (const lang of ['zh', 'en', 'ja']) {
      const dict = JSON.parse(read(`client/src/i18n/${lang}.json`));
      assert.ok(dict['tasks.not_before']?.includes('{time}'), `${lang} tasks.not_before`);
      assert.ok(dict['tasks.needs_owner']?.includes('{count}'), `${lang} tasks.needs_owner`);
    }
    // The team page shows the same card to people who did not open it, so the sentence names
    // who acts (whoever opened it) and what they do (ask an AI in a conversation to take it).
    const zh = JSON.parse(read('client/src/i18n/zh.json'))['tasks.needs_owner'];
    assert.equal(zh, 'AI 延後 {count} 次還是做不了，OwnMind 不讓 AI 自己再接。開卡的人要繼續，就在對話裡叫 AI 接這張卡');
    for (const f of ['en', 'en.override', 'ja', 'ja.override']) {
      const s = JSON.parse(read(`client/src/i18n/${f}.json`))['tasks.needs_owner'];
      assert.ok(s && !/\byou\b|あなた/i.test(s), `${f}: names whoever opened the card, not "you"`);
    }
  });
});

describe('docs/task-runner.md — a card that waits for its time', () => {
  it('claims that card by id, defers with retry_at, and moves its own run', () => {
    const doc = read('docs/task-runner.md');
    assert.match(doc, /## A card that waits for its time/);
    assert.match(doc, /ownmind_task_claim with id/);
    assert.match(doc, /retry_at/);
    assert.match(doc, /needs_owner/);
  });

  it('the cap only stops auto cards, so every run claims with scheduled_run and stops on any other (PR #243 review)', () => {
    const doc = read('docs/task-runner.md');
    const section = doc.slice(doc.indexOf('## A card that waits for its time'), doc.indexOf('## What the person does')).replace(/\s+/g, ' ');
    assert.match(section, /auto: true/);
    assert.match(section, /ownmind_task_claim with id <id> and `scheduled_run: true`/);
    assert.match(section, /not marked auto[^.]*, stop/);
    // An older OwnMind client does not send scheduled_run, so the answer's `auto` stays a guard.
    assert.match(section, /If the answer's `auto` is false \(an older OwnMind client does not send `scheduled_run`\)/);
    assert.match(section, /An older OwnMind client does not send `scheduled_run`, so two runs on it can still both take a card/);
    // The daily routine claims the same way, so two routines under one account do not both work a card.
    const routine = doc.slice(doc.indexOf('## The routine'), doc.indexOf('## A card that waits for its time')).replace(/\s+/g, ' ');
    assert.match(routine, /ownmind_task_claim on it with `scheduled_run: true`/);
    assert.match(routine, /If the answer's `auto` is false/);
    const promise = doc.slice(doc.indexOf('## What OwnMind guarantees')).replace(/\s+/g, ' ');
    assert.match(promise, /scheduled_run: true/);
  });

  it('the daily routine lists its own account\'s cards, so it is not refused at someone else\'s and stops there', () => {
    const doc = read('docs/task-runner.md');
    const routine = doc.slice(doc.indexOf('## The routine'), doc.indexOf('## A card that waits for its time')).replace(/\s+/g, ' ');
    assert.match(routine, /Call ownmind_task_list with `mine: true` and `project: "<project>"`\. Pick the oldest open card of that project whose `auto` is true/);
    const section = doc.slice(doc.indexOf('## A card that waits for its time'), doc.indexOf('## What the person does')).replace(/\s+/g, ' ');
    assert.match(section, /because someone else opened it/);
    const promise = doc.slice(doc.indexOf('## What OwnMind guarantees')).replace(/\s+/g, ' ');
    assert.match(promise, /only cards its own account opened/);
  });

  it('two runs are scheduled when the card is written, and a run stops on "Task is not open" (#242)', () => {
    const doc = read('docs/task-runner.md');
    const section = doc.slice(doc.indexOf('## A card that waits for its time'), doc.indexOf('## What the person does')).replace(/\s+/g, ' ');
    assert.match(section, /schedule two runs of its own when the card is written, in the conversation it is written in/);
    assert.match(section, /the main run, once, at `not_before`, and a backup, once, about an hour later, with the same prompt/);
    // Inside the hours after which the card is marked, so the mark means both runs missed it.
    assert.ok(section.includes('Keep the backup inside the ' + OVERDUE_AFTER_HOURS + ' hours after which a card still open is marked overdue'));
    assert.match(section, /the Claude desktop app refuses to create a scheduled task until a person opens the run/);
    // Inside the prompt, so the run itself reads it.
    const prompt = section.slice(section.indexOf('Call ownmind_task_claim with id <id>'), section.indexOf('Never call ownmind_task_result_seen'));
    assert.match(prompt, /If it is refused with "Task is not open" \(another run of this card finished it, or it was closed\), stop\./);
    // The words the server answers with, exactly: a run compares them.
    assert.match(read('src/routes/tasks.js'), /error: 'Task is not open'/);
    assert.ok(section.includes('An `auto` card still open ' + OVERDUE_AFTER_HOURS + ' or more hours after its `not_before` is marked `overdue` in every list'));
    assert.match(section, /a colleague's is listed as before/);
  });

  it('a run that fires a little early schedules itself again rather than stopping', () => {
    const doc = read('docs/task-runner.md');
    // Lines are wrapped in the doc; a sentence is matched with its line breaks folded.
    const section = doc.slice(doc.indexOf('## A card that waits for its time'), doc.indexOf('## What the person does')).replace(/\s+/g, ' ');
    assert.doesNotMatch(section, /another run is already scheduled/);
    assert.match(section, /schedule this same prompt once more at the time the refusal names/);
  });

  it('only the person who opened a card changes its time, and a run never does (PR #243 review)', () => {
    const doc = read('docs/task-runner.md');
    const section = doc.slice(doc.indexOf('## A card that waits for its time'), doc.indexOf('## What the person does')).replace(/\s+/g, ' ');
    assert.match(section, /ownmind_task_reschedule/);
    assert.match(section, /Never call ownmind_task_reschedule/);
    assert.match(section, /moves the card's one-shot run to the new time/);
    assert.match(section, /an `auto` card keeps its count/);
  });
});
