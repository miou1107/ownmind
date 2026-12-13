import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './helpers/app-server.js';
import { startRealDb } from './helpers/real-db.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Issue #229: `PUT /api/memory/:id` replaced the whole stored metadata with whatever the
 * caller sent. The server's own write instructions ask every write to record machine, tool,
 * model and timestamp in metadata, so an AI following them while editing an iron rule's text
 * sent exactly those four keys, and the rule silently lost its `origin_context`, its
 * `verification` and its `enforcement` settings. It stayed listed, but nothing enforced it
 * any more, and nothing told anyone.
 *
 * The contract now: the sent keys are merged over the stored ones one level deep, a key sent
 * as `null` is removed, and a nested object that is sent (`verification`, `enforcement`)
 * replaces that key as a whole — those are read as units, and keeping stale sub-keys from an
 * old `verification` would enforce a condition nobody asked for.
 *
 * `POST /merge` is covered too: the dropped memory's enforcement settings used to vanish with
 * it, so merging a duplicate could cost the kept rule the check the duplicate carried.
 *
 * Real database, because the merge happens in SQL (so a rule_stats increment written in
 * between survives) and a fixture would agree with whatever the route asked for.
 */

const RULE_TEXT =
  '什麼時候適用：要部署任何服務之前。\n'
  + '規則：必須先跑完整套測試，禁止跳過測試直接部署。\n'
  + '理由：跳過測試直接部署，壞掉的版本會直接到使用者手上。';

const SKILL_RULE_TEXT =
  '什麼時候適用：要寫任何給人讀的中文之前。\n'
  + '規則：必須先用技能 `zh-tw-doc-copy` 起稿，寫完之後再叫 `humanizer-tw` 檢查，禁止直接寫。\n'
  + '理由：直接寫出來的中文太像翻譯稿，讀的人會看不懂。';

const ORIGIN = {
  captured_at: '2026-08-01T09:30:00.000Z',
  confidence: 'user_direct',
  event: '2026-08-01 skipped the tests and shipped a broken build',
  user_quote: 'run the whole suite before you deploy',
};
const VERIFICATION = {
  mode: 'pre_action',
  trigger: ['deploy'],
  block_on_fail: true,
  conditions: { then: { type: 'command_ran', params: { pattern: 'npm test' } } },
};
const ENFORCEMENT = { keywords: ['deploy', 'release'], always_check: true };
const STATS = { enforced: 4, missed: 1, triggered: 5 };

function quote(text) {
  return `'${String(text).replace(/'/g, "''")}'`;
}

test('updating metadata merges into the stored keys instead of replacing them (#229)', async (t) => {
  const db = await startRealDb();
  if (!db) {
    t.skip('docker is not available on this machine, so the database seam was NOT exercised');
    return;
  }

  let server;
  let pool;
  try {
    const skipped = db.applyMigrations(path.join(repoRoot, 'db'));
    assert.equal(skipped.some((s) => /^00[125]_/.test(s)), false,
      `core migrations failed to apply: ${skipped.join('; ')}`);

    process.env.DB_HOST = '127.0.0.1';
    process.env.DB_PORT = String(db.port);
    process.env.DB_NAME = 'ownmind';
    process.env.DB_USER = 'ownmind';
    process.env.DB_PASSWORD = 'test';

    const memoryRoutes = (await import('../src/routes/memory.js')).default;
    pool = (await import('../src/utils/db.js')).default ?? null;

    const app = express();
    app.use(express.json());
    app.use('/api/memory', memoryRoutes);
    server = await startServer(app);

    const fullMeta = {
      origin_context: ORIGIN,
      verification: VERIFICATION,
      enforcement: ENFORCEMENT,
      stats: STATS,
      required_skills: ['zh-tw-doc-copy'],
      required_skills_source: 'manual',
    };

    db.psql(`
      INSERT INTO users (id, email, name, api_key, role, settings) VALUES
        (1, 'alice@example.com', 'Alice', 'key-alice-229', 'admin', '{}'::jsonb)
      ON CONFLICT (id) DO NOTHING;
      SELECT setval(pg_get_serial_sequence('users','id'), 10);

      INSERT INTO memories (user_id, type, code, title, content, tags, status, metadata) VALUES
        (1, 'iron_rule', 'IR-701', '部署之前要先跑完整套測試', ${quote(RULE_TEXT)},
         ARRAY['trigger:deploy'], 'active', ${quote(JSON.stringify(fullMeta))}::jsonb),
        (1, 'iron_rule', 'IR-702', '寫中文前後要過兩道工具', ${quote(SKILL_RULE_TEXT)},
         ARRAY['trigger:write'], 'active',
         ${quote(JSON.stringify({ required_skills: ['zh-tw-doc-copy'], required_skills_source: 'manual', stats: STATS }))}::jsonb),
        (1, 'project', NULL, 'Demo app deploy notes', 'The demo app deploys from the main branch.',
         ARRAY[]::text[], 'active', ${quote(JSON.stringify({ project: 'demo-app', tool: 'cursor' }))}::jsonb),
        (1, 'team_standard', NULL, 'Publishing pages', 'Pages are published from the docs folder.',
         ARRAY[]::text[], 'active',
         ${quote(JSON.stringify({ user_invocable: true, invocation_hint: 'Ask to publish a page' }))}::jsonb),
        -- Tip fields stored before the current rules: the flag without its sentence.
        (1, 'team_standard', NULL, 'Naming branches', 'Branches start with the author name.',
         ARRAY[]::text[], 'active', ${quote(JSON.stringify({ user_invocable: true }))}::jsonb),
        -- The merge pair: the kept rule has no enforcement, the duplicate does.
        (1, 'iron_rule', 'IR-703', '部署之前要先跑測試', ${quote(RULE_TEXT)},
         ARRAY['trigger:deploy'], 'active',
         ${quote(JSON.stringify({
           origin_context: { ...ORIGIN, event: 'the kept rule origin' },
           required_skills: ['zh-tw-doc-copy'],
         }))}::jsonb),
        (1, 'iron_rule', 'IR-704', '部署前先跑測試', ${quote(RULE_TEXT)},
         ARRAY['trigger:deploy'], 'active',
         ${quote(JSON.stringify({
           origin_context: { ...ORIGIN, event: 'the dropped rule origin' },
           verification: VERIFICATION, enforcement: ENFORCEMENT, stats: STATS, merged_from: [999],
           required_skills: ['humanizer-tw'], required_skills_source: 'manual',
         }))}::jsonb);
    `);

    const headers = { Authorization: 'Bearer key-alice-229', 'content-type': 'application/json' };
    let syncToken = null;
    const call = async (method, url, body) => {
      const payload = body && { ...body, sync_token: syncToken };
      const res = await fetch(`${server.url}${url}`, { method, headers, body: payload && JSON.stringify(payload) });
      const json = await res.json().catch(() => null);
      if (json && typeof json.sync_token === 'string') syncToken = json.sync_token;
      return { status: res.status, json };
    };
    const idOf = (where) => Number(db.psql(`SELECT id FROM memories WHERE user_id = 1 AND ${where}`).trim());
    const metadataOf = (id) => JSON.parse(db.psql(`SELECT metadata::text FROM memories WHERE id = ${id}`).trim());
    const update = (id, metadata, extra = {}) => call('PUT', `/api/memory/${id}`, {
      metadata, update_reason: 'test', ...extra,
    });

    const init = await call('GET', '/api/memory/init?compact=true');
    assert.equal(init.status, 200, JSON.stringify(init.json));

    const ruleId = idOf("code = 'IR-701'");

    // ── 1. The reported case: provenance keys only, sent with a text edit ───────────
    const provenance = { machine: 'test-mac', tool: 'claude-code', model: 'test-model', timestamp: '2026-12-13T10:00:00Z' };
    const edited = await update(ruleId, provenance, { content: `${RULE_TEXT}\n補充：測試失敗時先修再部署。` });
    assert.equal(edited.status, 200, JSON.stringify(edited.json));
    let meta = metadataOf(ruleId);
    assert.deepEqual(meta.origin_context, ORIGIN, 'origin_context was dropped by a metadata update');
    assert.deepEqual(meta.verification, VERIFICATION, 'verification was dropped by a metadata update');
    assert.deepEqual(meta.enforcement, ENFORCEMENT, 'enforcement was dropped by a metadata update');
    assert.deepEqual(meta.stats, STATS, 'stats were dropped by a metadata update');
    assert.deepEqual(meta.required_skills, ['zh-tw-doc-copy']);
    assert.equal(meta.required_skills_source, 'manual');
    assert.equal(meta.machine, 'test-mac', 'the keys that were sent must still be written');
    assert.equal(meta.tool, 'claude-code');
    assert.deepEqual(edited.json.metadata.enforcement, ENFORCEMENT, 'the response must show the merged metadata');

    // ── 2. Only the skills list, the shape named in the issue ───────────────────────
    const skills = await update(ruleId, { required_skills: ['humanizer-tw'] });
    assert.equal(skills.status, 200, JSON.stringify(skills.json));
    meta = metadataOf(ruleId);
    assert.deepEqual(meta.required_skills, ['humanizer-tw']);
    assert.deepEqual(meta.origin_context, ORIGIN);
    assert.deepEqual(meta.verification, VERIFICATION);
    assert.deepEqual(meta.enforcement, ENFORCEMENT);
    assert.equal(meta.machine, 'test-mac', 'keys written by an earlier update must survive the next one');

    // ── 3. A nested object that is sent replaces that key as a whole ────────────────
    const newVerification = { mode: 'pre_action', trigger: ['commit'], block_on_fail: false };
    const replacedVerification = await update(ruleId, { verification: newVerification });
    assert.equal(replacedVerification.status, 200, JSON.stringify(replacedVerification.json));
    meta = metadataOf(ruleId);
    assert.deepEqual(meta.verification, newVerification,
      'a sent verification must replace the old one, not keep its stale conditions');
    assert.deepEqual(meta.enforcement, ENFORCEMENT, 'a key that was not sent must stay');

    // ── 4. null removes a key, and only that key ────────────────────────────────────
    const removed = await update(ruleId, { enforcement: null, machine: null });
    assert.equal(removed.status, 200, JSON.stringify(removed.json));
    meta = metadataOf(ruleId);
    assert.equal('enforcement' in meta, false, 'a key sent as null must be removed');
    assert.equal('machine' in meta, false);
    assert.deepEqual(meta.origin_context, ORIGIN);
    assert.equal(meta.tool, 'claude-code');

    // ── 5. required_skills: null drops a person's list and reads the rule again ─────
    const skillRuleId = idOf("code = 'IR-702'");
    const cleared = await update(skillRuleId, { required_skills: null });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.json));
    meta = metadataOf(skillRuleId);
    assert.deepEqual(meta.required_skills, ['zh-tw-doc-copy', 'humanizer-tw']);
    assert.equal(meta.required_skills_source, 'auto');
    assert.deepEqual(meta.stats, STATS);

    // ── 6. Other memory types merge the same way ────────────────────────────────────
    const projectId = idOf("type = 'project'");
    const projectEdit = await update(projectId, { tool: 'claude-code', note: 'checked' });
    assert.equal(projectEdit.status, 200, JSON.stringify(projectEdit.json));
    assert.deepEqual(metadataOf(projectId), { project: 'demo-app', tool: 'claude-code', note: 'checked' });
    const projectClear = await update(projectId, { note: null });
    assert.equal(projectClear.status, 200, JSON.stringify(projectClear.json));
    assert.deepEqual(metadataOf(projectId), { project: 'demo-app', tool: 'claude-code' });

    // ── 7. The tip checks read the merged result, not just what was sent ────────────
    const standardId = idOf("title = 'Publishing pages'");
    const scoped = await update(standardId, { invocation_projects: ['demo-app'] });
    assert.equal(scoped.status, 200,
      `adding a project scope to an askable standard must not demand the flag again: ${JSON.stringify(scoped.json)}`);
    assert.deepEqual(metadataOf(standardId), {
      user_invocable: true, invocation_hint: 'Ask to publish a page', invocation_projects: ['demo-app'],
    });
    const hintless = await update(standardId, { invocation_hint: null });
    assert.equal(hintless.status, 400, 'removing the sentence while the flag stays must be rejected');
    assert.equal(metadataOf(standardId).invocation_hint, 'Ask to publish a page');
    const staleId = idOf("title = 'Naming branches'");
    const staleEdit = await update(staleId, { tool: 'claude-code' });
    assert.equal(staleEdit.status, 200,
      `an update that leaves the tip keys alone must not be refused over them: ${JSON.stringify(staleEdit.json)}`);
    assert.deepEqual(metadataOf(staleId), { user_invocable: true, tool: 'claude-code' });

    // ── 8. Metadata that is not an object is refused, not written over the column ───
    const notObject = await update(projectId, ['not', 'an', 'object']);
    assert.equal(notObject.status, 400, JSON.stringify(notObject.json));
    assert.deepEqual(metadataOf(projectId), { project: 'demo-app', tool: 'claude-code' });

    // ── 9. Merging a duplicate carries its enforcement settings over ────────────────
    const keepId = idOf("code = 'IR-703'");
    const dropId = idOf("code = 'IR-704'");
    const merged = await call('POST', '/api/memory/merge', { keep: keepId, drop: dropId });
    assert.equal(merged.status, 200, JSON.stringify(merged.json));
    meta = metadataOf(keepId);
    assert.deepEqual(meta.verification, VERIFICATION, 'the duplicate\'s verification must move to the kept rule');
    assert.deepEqual(meta.enforcement, ENFORCEMENT, 'the duplicate\'s enforcement must move to the kept rule');
    assert.equal(meta.origin_context.event, 'the kept rule origin', 'the kept rule\'s own keys win');
    assert.equal('stats' in meta, false, 'counters earned by the dropped rule are not the kept rule\'s');
    assert.deepEqual(meta.merged_from, [dropId], 'the dropped rule\'s merge history is not inherited');
    assert.deepEqual(meta.required_skills, ['zh-tw-doc-copy']);
    assert.equal('required_skills_source' in meta, false,
      'a skills source must not move without its list, or a guessed list would be marked as decided');
    const history = JSON.parse(db.psql(
      `SELECT metadata::text FROM memory_history WHERE memory_id = ${keepId} AND change_type = 'merge'`).trim());
    assert.deepEqual(history.inherited.sort(), ['enforcement', 'verification'],
      'the merge history must name the keys the kept rule picked up');
  } finally {
    if (server) await server.close();
    if (pool) await pool.end().catch(() => {});
    await db.stop();
  }
});
