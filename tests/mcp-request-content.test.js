// What two tools put into the request they send, through the real MCP client against a stub
// server. mcp/index.js connects on load and cannot be imported, and a test that reads its source
// would agree with whatever it says; what matters here is what leaves the machine.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { tempDir } from './helpers/temp-dir.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const clientPath = path.join(repoRoot, 'mcp', 'index.js');

// mcp/ has its own dependencies; without them the client exits before it reads a byte.
const MCP_CANNOT_START = (() => {
  try {
    createRequire(clientPath).resolve('@modelcontextprotocol/sdk/server/index.js');
    return false;
  } catch {
    return 'mcp/node_modules is absent here, so the MCP cannot start — run `npm ci` inside mcp/';
  }
})();

describe('what a tool call sends', { skip: MCP_CANNOT_START }, () => {
  const seen = [];
  let server;
  let child;
  let home;
  let out = '';
  let nextId = 1;

  const ask = async (method, params) => {
    const id = nextId;
    nextId += 1;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      for (const line of out.split('\n')) {
        try { const m = JSON.parse(line); if (m.id === id) return m; } catch { /* half a line */ }
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`the MCP never answered request ${id}: ${out.slice(0, 400)}`);
  };
  const call = async (name, args) => {
    const { result } = await ask('tools/call', { name, arguments: args });
    assert.notEqual(result.isError, true, result.content?.map((c) => c.text).join('\n'));
  };

  before(async () => {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, body });
        res.setHeader('content-type', 'application/json');
        res.end(req.url.startsWith('/api/tasks') ? '[]' : '{}');
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    home = tempDir('ownmind-request-content-');
    child = spawn(process.execPath, [clientPath], {
      cwd: repoRoot,
      stdio: ['pipe', 'pipe', 'ignore'],
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        OWNMIND_API_URL: `http://127.0.0.1:${server.address().port}`,
        OWNMIND_API_KEY: '00000000-0000-4000-8000-000000000000',
        OWNMIND_TOOL: 'claude-code',
      },
    });
    child.stdout.on('data', (d) => { out += d.toString(); });
    await ask('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
  });

  after(async () => {
    child?.kill();
    if (server) await new Promise((resolve) => server.close(resolve));
    if (home) fs.rmSync(home, { recursive: true, force: true });
  });

  it('ownmind_task_list: mine and a project together ask for this person\'s cards in that project', async () => {
    await call('ownmind_task_list', { mine: true, project: 'om & co' });
    assert.equal(seen.filter((r) => r.url.startsWith('/api/tasks?')).at(-1).url, '/api/tasks?mine=true&project=om%20%26%20co');
  });

  it('ownmind_task_list: mine alone is every project\'s, not the one this session happens to be in', async () => {
    await call('ownmind_task_list', { mine: true });
    assert.equal(seen.filter((r) => r.url.startsWith('/api/tasks?')).at(-1).url, '/api/tasks?mine=true');
  });

  it('ownmind_report_bug: a context sent as text arrives as text, where it can be read and masked', async () => {
    const report = {
      title: 't', description: 'd', bug_fingerprint: 'clt_user_reported_other', confirm_string: 'x', confirmation_declared: 'ai_filled',
    };
    const sent = () => JSON.parse(seen.filter((r) => r.url === '/api/bug-reports').at(-1).body).context_blob;
    await call('ownmind_report_bug', { ...report, context_summary: 'the panel stays empty' });
    // Spread into the object it became { 0: 't', 1: 'h', 2: 'e', ... }.
    assert.deepEqual(Object.keys(sent()).sort(), ['env', 'summary']);
    assert.equal(sent().summary, 'the panel stays empty');
    await call('ownmind_report_bug', { ...report, context_summary: { note: 'n' } });
    assert.deepEqual(Object.keys(sent()).sort(), ['env', 'note']);
  });
});
