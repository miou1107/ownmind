/**
 * How long a command may wait for the check (v1.33.26). Claude Code runs a command anyway once its hook
 * has taken ten minutes, so the check has to say no before that, and leave nothing running. Everything
 * else about commands is in tests/public-check-hook.test.js, with the real processes.
 */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { beforeCommand } from '../hooks/lib/public-check-command.js';
import { fakeClaude } from './helpers/fake-claude.js';
import { tempDir } from './helpers/temp-dir.js';

it('a check that takes too long stops the command, and says so', async (t) => {
  const cwd = tempDir('ownmind-public-command-');
  // Signed in, with a server that never answers: however fast the computer is, the check is not done in time.
  t.mock.method(globalThis, 'fetch', () => new Promise(() => {}));
  fs.writeFileSync(path.join(cwd, '.claude.json'), JSON.stringify({ mcpServers: { ownmind: { env: { OWNMIND_API_KEY: 'test-key', OWNMIND_API_URL: 'https://mind.example' } } } }));
  const homes = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  t.after(() => { for (const [name, was] of Object.entries(homes)) if (was === undefined) delete process.env[name]; else process.env[name] = was; });
  Object.assign(process.env, { HOME: cwd, USERPROFILE: cwd });

  const { userLine, reason } = await beforeCommand({
    command: 'gh issue comment 5 -R miou1107/ownmind -b "two words"', cwd, stateDir: cwd, longestMs: 50,
  });
  assert.equal(globalThis.fetch.mock.callCount(), 1, 'the check had begun');
  assert.match(userLine, /not done after/);
  assert.match(reason, /Nothing was posted/);
});

it('an AI that is still reading stops with the check', async () => {
  const ai = fakeClaude({ delayMs: 60_000 });
  const asksAi = `import(${JSON.stringify(new URL('../hooks/lib/ask-local-ai.js', import.meta.url).href)})
    .then(({ askLocalAi }) => askLocalAi({ system: 's', prompt: 'p', timeoutMs: 60_000, claudeBin: ${JSON.stringify(ai.bin)} }));
    process.stdin.on('data', () => process.exit(0));`;
  const parent = spawn(process.execPath, ['--input-type=module', '-e', asksAi], { stdio: ['pipe', 'ignore', 'inherit'] });
  const until = async (what) => { for (let i = 0; i < 200 && !what(); i += 1) await new Promise((r) => { setTimeout(r, 50); }); return what(); };

  assert.ok(await until(() => fs.existsSync(path.join(ai.dir, 'invocation.json'))), 'it was asked');
  const { pid } = ai.invocation();
  parent.stdin.write('enough');
  const gone = await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
  if (!gone) process.kill(pid);
  assert.ok(gone);
});
