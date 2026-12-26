import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { tempDir } from './helpers/temp-dir.js';

/**
 * Issue #221 — a report that waited in the spool is not the machine's current state.
 *
 * The case that produced the issue: right after an upgrade the self-check could not read
 * the API key, so its report (every credential check failing) went into the spool. Two
 * minutes later the next self-check had the key; it uploaded the spooled report first and
 * its own passing report second. The server took the spooled one as the newest state for
 * that machine and announced four failures the machine no longer had.
 *
 * The client's half of the fix: this run's own report is sent first, and whatever leaves
 * through the spool afterwards says so. The server's half lives in install-check-alerts.
 */
describe('spooled reports are marked as replayed when they are finally uploaded (#221)', () => {
  let tmpDir, server, baseUrl, received;

  beforeEach(async () => {
    tmpDir = tempDir('ownmind-spool-replay-');
    received = [];
    const app = express();
    app.use(express.json());
    app.post('/api/debug/install-check', (req, res) => {
      received.push(req.body);
      res.json({ ok: true });
    });
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    await new Promise((r) => server.close(r));
  });

  async function loadModule() {
    return await import('../scripts/install-helpers/self-check.cjs?replay=' + Math.random());
  }

  // A real home for checkHomeIsAccountHome: the running home and the account home agree.
  const opts = () => ({ runningHome: tmpDir, accountHome: tmpDir, spoolDir: tmpDir });

  const failing = {
    ts: '2026-12-03T01:52:30.000Z', trigger: 'post_upgrade', machine: 'M1',
    checks: [{ name: 'api_credentials', status: 'fail', detail: 'apiUrl or apiKey is empty' }],
  };
  const passing = {
    ts: '2026-12-03T01:54:25.000Z', trigger: 'manual', machine: 'M1',
    checks: [{ name: 'api_credentials', status: 'pass', detail: 'authenticated' }],
  };

  it('this run\'s report is uploaded first and unmarked; the one that waited follows with replayed: true', async () => {
    const { uploadReport } = await loadModule();

    // No credentials: the failing report has nowhere to go but the spool.
    const first = await uploadReport(failing, '', '', opts());
    assert.equal(first.skipped, true);
    assert.equal(received.length, 0);

    // Credentials are back: this run's own report goes out, then the spool drains.
    const second = await uploadReport(passing, baseUrl, 'fake-key', opts());
    assert.equal(second.ok, true);
    assert.equal(second.retried, 1);

    assert.equal(received.length, 2);
    assert.equal(received[0].trigger, 'manual');
    assert.equal('replayed' in received[0], false, 'a report sent on the spot must not be marked');
    assert.equal(received[1].trigger, 'post_upgrade');
    assert.equal(received[1].replayed, true, 'the spooled report must say it was delivered late');
  });

  it('when the server refuses this run\'s report, the spool is left for the next run', async () => {
    await new Promise((r) => server.close(r));
    const app = express();
    app.use(express.json());
    app.post('/api/debug/install-check', (req, res) => {
      received.push(req.body);
      res.status(503).json({ error: 'down' });
    });
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });

    const { uploadReport } = await loadModule();
    await uploadReport(failing, '', '', opts());
    const r = await uploadReport(passing, baseUrl, 'fake-key', opts());
    assert.equal(r.ok, false);
    assert.equal(received.length, 1, 'only this run\'s report is tried');
    const lines = fs.readFileSync(path.join(tmpDir, '.upload-spool.jsonl'), 'utf8')
      .split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => l.trigger), ['post_upgrade', 'manual']);
  });

  it('the marker is not written back into the spool when the replay itself fails', async () => {
    // A spooled line that keeps failing is retried later; it must still look like the
    // original report plus its attempt counter, so the next successful replay is the
    // only place the marker is added.
    await new Promise((r) => server.close(r));
    const app = express();
    app.use(express.json());
    app.post('/api/debug/install-check', (_req, res) => res.status(500).json({ error: 'down' }));
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });

    const { appendSpool, retrySpool } = await loadModule();
    appendSpool(failing, { spoolDir: tmpDir });
    await retrySpool(baseUrl, 'fake-key', { spoolDir: tmpDir });

    const lines = fs.readFileSync(path.join(tmpDir, '.upload-spool.jsonl'), 'utf8')
      .split('\n').filter(Boolean);
    assert.equal(lines.length, 1);
    const kept = JSON.parse(lines[0]);
    assert.equal(kept._attempts, 1);
    assert.equal('replayed' in kept, false);
  });
});
