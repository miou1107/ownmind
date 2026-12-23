import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createTasksRouter } from '../src/routes/tasks.js';
import {
  claimCallArgs, claimBody, sessionStartText, consolidationBlock, skillRunSection,
} from './helpers/consolidation-claim-texts.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * The memory consolidation card is worked by a background subagent, and the two texts that
 * tell it how to start — the session-start line and the `ownmind-consolidate` skill — said it
 * stops when another session already holds the card. A plain claim never refuses that: the
 * card is private, so only its owner can hold it, and the owner claiming it from another
 * session moves the claim instead of being refused (PUT /api/tasks/:id/claim). Two windows of
 * one person then both worked the card. Found in the review of PR #243.
 *
 * `scheduled_run: true` (PR #243) is the claim that refuses any holder, this person's other
 * sessions included; the consolidation card qualifies because the monthly job creates it
 * marked `auto`. These tests take the claim call out of both texts and send exactly those
 * arguments to the router, so a text that drops the flag, or a router that stops refusing
 * with it, fails here. tests/consolidation-claim-real-db.test.js runs the same calls against
 * a real Postgres.
 */

function scriptedQuery(answers) {
  const calls = [];
  const fn = async (text, values) => {
    calls.push({ text, values });
    return { rows: answers.shift() || [] };
  };
  fn.calls = calls;
  return fn;
}

function request(app, method, p, body) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, () => {
      const payload = body === undefined ? null : JSON.stringify(body);
      const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p,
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

function routerWith(query) {
  const app = express();
  app.use(express.json());
  app.use('/api/tasks', createTasksRouter({ query, auth: (req, _res, next) => { req.user = { id: 1, name: 'member-1', role: 'user' }; next(); }, logger: { error() {} } }));
  return app;
}

/** The claim statement the router runs for these arguments. */
async function claimStatement(args) {
  const q = scriptedQuery([[{ id: 40, status: 'claimed', auto: true }]]);
  await request(routerWith(q), 'PUT', '/api/tasks/40/claim', claimBody(args, 'window-2'));
  return q.calls[0].text;
}

// The clause in the claim's UPDATE that lets the caller take a card they already hold.
const MOVES_OWN_CLAIM = /status = 'claimed' AND claimed_by = \$2/;

describe('the consolidation claim the texts prescribe is one the person\'s other session cannot move', () => {
  it('a plain claim moves this person\'s claim from another session, which is why the texts need more', async () => {
    assert.match(await claimStatement({ id: 40 }), MOVES_OWN_CLAIM);
  });

  it('the session-start line: its claim call is refused when any session holds the card', async () => {
    const block = consolidationBlock(sessionStartText({ id: 40, title: '整理記憶 2026-12', status: 'open' }), 40);
    const args = claimCallArgs(block, 'the session-start line');
    assert.equal(args.id, '40');
    assert.doesNotMatch(await claimStatement(args), MOVES_OWN_CLAIM);
  });

  it('the skill: its claim call is refused when any session holds the card', async () => {
    const args = claimCallArgs(skillRunSection(), 'the skill');
    assert.doesNotMatch(await claimStatement(args), MOVES_OWN_CLAIM);
  });

  it('both texts tell the subagent to stop when that claim is refused', () => {
    const block = consolidationBlock(sessionStartText({ id: 40, title: '整理記憶 2026-12', status: 'claimed' }), 40);
    for (const [where, text] of [['the session-start line', block], ['the skill', skillRunSection()]]) {
      assert.match(text, /refused[^.]*stops?\b|stops?\b[^.]*refused/i, `${where} must say the subagent stops when the claim is refused`);
      assert.match(text, /other sessions? (?:included|too)/i, `${where} must say this person's other sessions are refused too`);
    }
  });

  it('the monthly job creates the card marked auto, the only kind a claim with scheduled_run takes', async () => {
    // Not marked auto, every window would be refused ("not marked auto; a scheduled run never
    // takes it") and nobody would ever work the card.
    const { runMemoryConsolidation } = await import('../src/jobs/memory-consolidation.js');
    const inserts = [];
    const query = async (text) => {
      if (/SELECT DISTINCT m\.user_id/.test(text)) return { rows: [{ user_id: 1 }] };
      if (/INSERT INTO tasks/.test(text)) { inserts.push(text); return { rows: [{ id: 40 }] }; }
      return { rows: [] };
    };
    const result = await runMemoryConsolidation({ query, now: new Date('2026-12-23T04:00:00Z') });
    assert.deepEqual(result.created, [1]);
    assert.equal(inserts.length, 1);
    const m = inserts[0].match(/INSERT INTO tasks \(([^)]*)\)\s*VALUES \(([^)]*)\)/);
    assert.ok(m, inserts[0]);
    const cols = m[1].split(',').map((s) => s.trim());
    const vals = m[2].split(',').map((s) => s.trim());
    assert.equal(vals[cols.indexOf('auto')], 'TRUE');
    assert.equal(vals[cols.indexOf('is_private')], 'TRUE');
  });

  it('the claim tool\'s own description lets the consolidation subagent pass scheduled_run', () => {
    // The AI reads the parameter's description too: one that reserves the flag for scheduled
    // runs only would talk a subagent out of what the session-start line tells it to send.
    const src = readFileSync(path.join(repoRoot, 'mcp', 'index.js'), 'utf8');
    const def = src.slice(src.indexOf('name: "ownmind_task_claim"'), src.indexOf('name: "ownmind_task_done"'));
    const param = def.match(/scheduled_run: \{ type: "boolean", description: "([^"]*)"/);
    assert.ok(param, 'ownmind_task_claim has no scheduled_run parameter');
    assert.match(param[1], /memory consolidation/i);
  });
});
