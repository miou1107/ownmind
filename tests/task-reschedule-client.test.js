// Issue #242 — the person who opened a card asks an AI to remove its time.
//
// A real MCP client against a stub server. The tool's own code was right from the start; the
// required-argument check in front of it counted the empty string as a missing argument, so the
// request never left the machine. A test that reads the tool's source cannot see that.

import { describe, it } from 'node:test';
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

describe('removing the time from a task card, through the real client', () => {
  it('an empty time reaches the server as null, and a call without the field never leaves', { skip: MCP_CANNOT_START }, async () => {
    const sent = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        if (req.method === 'PUT' && req.url === '/api/tasks/12/reschedule') {
          const { not_before } = JSON.parse(body);
          sent.push(not_before);
          res.end(JSON.stringify({ id: 12, status: 'open', auto: false, not_before, defer_count: 0 }));
          return;
        }
        // Heartbeats, activity batches, queue replay: answered so nothing retries or stalls.
        res.end('{}');
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    const home = tempDir('ownmind-reschedule-');
    const child = spawn(process.execPath, [clientPath], {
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
      const reschedule = async (id, args) => {
        send({ id, method: 'tools/call', params: { name: 'ownmind_task_reschedule', arguments: args } });
        const { result } = await answerTo(id);
        return { failed: result.isError === true, text: result.content.map((c) => c.text).join('\n') };
      };

      send({ id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
      await answerTo(1);
      send({ method: 'notifications/initialized', params: {} });

      const cleared = await reschedule(2, { id: 12, not_before: '' });
      assert.equal(cleared.failed, false, cleared.text);
      assert.deepEqual(sent, [null], 'the empty time did not reach the server as null');

      const leftOut = await reschedule(3, { id: 12 });
      assert.equal(leftOut.failed, true);
      assert.match(leftOut.text, /missing required argument\(s\): not_before/);
      assert.equal(sent.length, 1, 'a call without not_before must not be sent: the server would have to guess');

      const moved = await reschedule(4, { id: 12, not_before: '2099-12-18T11:00:00+08:00' });
      assert.equal(moved.failed, false, moved.text);
      assert.equal(sent[1], '2099-12-18T11:00:00+08:00');
    } finally {
      child.kill();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
