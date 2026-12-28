// Issue #242, part 2 — the real MCP client against a stub server.
//
// Three things a test that reads the source cannot see: what ownmind_task_create's description
// says in a DaaS folder and elsewhere once the client has started, that ownmind_task_result_seen
// reaches the server, and that the answer the client really composes for a new card (tag,
// indented JSON, tip) is one hooks/ownmind-task-origin.js finds the card id in.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { tempDir } from './helpers/temp-dir.js';
import { extractCreatedCardId } from '../hooks/ownmind-task-origin.js';
import { LATER_CHECK_SENTENCE } from '../mcp/lib/task-create-description.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const clientPath = path.join(repoRoot, 'mcp', 'index.js');

const MCP_CANNOT_START = (() => {
  try {
    createRequire(clientPath).resolve('@modelcontextprotocol/sdk/server/index.js');
    return false;
  } catch {
    return 'mcp/node_modules is absent here, so the MCP cannot start — run `npm ci` inside mcp/';
  }
})();

async function withClient(projectFolder, fn) {
  const sent = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url.startsWith('/api/tasks')) sent.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null });
      if (req.method === 'POST' && req.url === '/api/tasks') {
        res.statusCode = 201;
        res.end(JSON.stringify({ id: 41, project: 'daas', title: 'check IG', status: 'open', is_private: false, auto: true,
          links: { issue: 'https://example.com/i/1' }, not_before: '2099-12-18T03:00:00.000Z', created_at: '2026-12-28T01:00:00.000Z' }));
        return;
      }
      if (req.method === 'PUT' && req.url === '/api/tasks/12/result-seen') {
        res.end(JSON.stringify({ id: 12, status: 'done', result_seen_at: '2026-12-28T02:00:00.000Z' }));
        return;
      }
      // Heartbeats, activity batches, queue replay: answered so nothing retries or stalls.
      res.end('{}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  const home = tempDir('ownmind-origin-client-');
  const projectDir = path.join(home, projectFolder);
  fs.mkdirSync(projectDir, { recursive: true });
  const child = spawn(process.execPath, [clientPath], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CLAUDE_PROJECT_DIR: projectDir,
      OWNMIND_API_URL: `http://127.0.0.1:${server.address().port}`,
      OWNMIND_API_KEY: '00000000-0000-4000-8000-000000000000',
      OWNMIND_TOOL: 'claude-code',
    },
  });
  try {
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    const send = (o) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...o })}\n`);
    const answerTo = async (id) => {
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        for (const line of out.split('\n')) {
          try { const m = JSON.parse(line); if (m.id === id) return m; } catch { /* half a line */ }
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`the MCP never answered request ${id}: ${out.slice(0, 400)}`);
    };
    send({ id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    await answerTo(1);
    send({ method: 'notifications/initialized', params: {} });
    let next = 2;
    const rpc = async (method, params) => { const id = next++; send({ id, method, params }); return (await answerTo(id)).result; };
    await fn({ rpc, sent });
  } finally {
    child.kill();
    await new Promise((resolve) => server.close(resolve));
  }
}

const createDescription = async (rpc) => (await rpc('tools/list', {})).tools.find((t) => t.name === 'ownmind_task_create').description;

describe('the real client', () => {
  it('in a DaaS folder: the create description carries the later-check sentence; the new card\'s answer is one the hook reads; result_seen reaches the server', { skip: MCP_CANNOT_START }, async () => {
    await withClient('daas', async ({ rpc, sent }) => {
      const description = await createDescription(rpc);
      assert.ok(description.endsWith(` ${LATER_CHECK_SENTENCE}`), description);

      const created = await rpc('tools/call', { name: 'ownmind_task_create', arguments: { project: 'daas', title: 'check IG', auto: true, not_before: '2099-12-18T11:00:00+08:00' } });
      assert.notEqual(created.isError, true, JSON.stringify(created));
      // Both shapes Claude Code hands a PostToolUse hook.
      assert.equal(extractCreatedCardId({ tool_name: 'mcp__ownmind__ownmind_task_create', tool_response: created.content }), 41);
      assert.equal(extractCreatedCardId({ tool_name: 'mcp__ownmind__ownmind_task_create', tool_response: { content: created.content } }), 41);

      const seen = await rpc('tools/call', { name: 'ownmind_task_result_seen', arguments: { id: 12 } });
      assert.notEqual(seen.isError, true, JSON.stringify(seen));
      assert.ok(sent.some((s) => s.method === 'PUT' && s.url === '/api/tasks/12/result-seen'), JSON.stringify(sent));

      const missing = await rpc('tools/call', { name: 'ownmind_task_result_seen', arguments: {} });
      assert.equal(missing.isError, true);
      assert.match(missing.content.map((c) => c.text).join('\n'), /missing required argument\(s\): id/);
    });
  });

  it('in any other folder: the create description is what it was', { skip: MCP_CANNOT_START }, async () => {
    await withClient('fapa', async ({ rpc }) => {
      const description = await createDescription(rpc);
      assert.equal(description.includes(LATER_CHECK_SENTENCE), false);
      assert.match(description, /Set auto=true only when the person says it may be done unattended\.$/);
    });
  });
});
