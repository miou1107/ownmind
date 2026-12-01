// Issue #218: a long-running host (Hermes on a server, up for weeks) started the OwnMind
// MCP once and never restarted it, so the server got one heartbeat on day one and then
// reported "usage collection stopped" for a machine that was working all along.
// The MCP now beats again every 24 hours while it stays up.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { startDailyHeartbeat, DAILY_HEARTBEAT_MS } from '../mcp/lib/daily-heartbeat.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const mcpSource = readFileSync(join(__dirname, '..', 'mcp', 'index.js'), 'utf8');

// A stand-in for setInterval: records the callback and lets the test fire it.
function fakeInterval() {
  const calls = [];
  const impl = (fn, ms) => {
    const timer = { fn, ms, unrefCalled: false, unref() { this.unrefCalled = true; return this; } };
    calls.push(timer);
    return timer;
  };
  return { impl, calls };
}

test('the interval is 24 hours', () => {
  assert.equal(DAILY_HEARTBEAT_MS, 24 * 60 * 60 * 1000);
});

test('a running MCP sends one more heartbeat each time 24 hours pass', async () => {
  const { impl, calls } = fakeInterval();
  let sent = 0;
  startDailyHeartbeat({ send: async () => { sent += 1; }, env: {}, setIntervalImpl: impl });

  assert.equal(calls.length, 1, 'expected exactly one timer');
  assert.equal(calls[0].ms, DAILY_HEARTBEAT_MS);
  assert.equal(sent, 0, 'nothing is sent before the first 24 hours pass');

  calls[0].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(sent, 1, 'one heartbeat after 24 hours');

  calls[0].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(sent, 2, 'one more after the next 24 hours');
});

test('the timer does not keep the host process alive when it wants to exit', () => {
  const { impl, calls } = fakeInterval();
  startDailyHeartbeat({ send: async () => {}, env: {}, setIntervalImpl: impl });
  assert.equal(calls[0].unrefCalled, true);
});

test('a self-check start (OWNMIND_PREFLIGHT=1) never schedules a heartbeat', () => {
  const { impl, calls } = fakeInterval();
  const timer = startDailyHeartbeat({ send: async () => {}, env: { OWNMIND_PREFLIGHT: '1' }, setIntervalImpl: impl });
  assert.equal(timer, null);
  assert.equal(calls.length, 0);
});

test('a failed send does not throw out of the timer', async () => {
  const { impl, calls } = fakeInterval();
  startDailyHeartbeat({ send: async () => { throw new Error('offline'); }, env: {}, setIntervalImpl: impl });
  assert.doesNotThrow(() => calls[0].fn());
  await new Promise((r) => setImmediate(r));
});

test('mcp/index.js starts the daily heartbeat at startup', () => {
  assert.match(mcpSource, /import\s*\{[^}]*startDailyHeartbeat[^}]*\}\s*from\s*['"]\.\/lib\/daily-heartbeat\.js['"]/);
  assert.match(mcpSource, /startDailyHeartbeat\(\s*\{\s*send:\s*sendPeriodicHeartbeat\s*\}\s*\)/);
});

test('after an auto-update, the daily heartbeat reports the new version, not the one loaded at startup', () => {
  // CLIENT_VERSION is fixed at module load. If the daily beat used it, a process that
  // auto-updated would report the old version again every day after onApplied fixed it.
  const fnStart = mcpSource.indexOf('function sendPeriodicHeartbeat(');
  assert.ok(fnStart > 0, 'expected sendPeriodicHeartbeat in mcp/index.js');
  const body = mcpSource.slice(fnStart, fnStart + 600);
  assert.match(body, /scanner_version:\s*reportedVersion/);
  assert.doesNotMatch(body, /scanner_version:\s*CLIENT_VERSION/);
  assert.match(mcpSource, /reportedVersion\s*=\s*freshVersion/);
});
