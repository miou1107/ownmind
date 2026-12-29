/**
 * Everything the check before going public touches, for tests that run the real processes: a home with
 * OwnMind installed in it, a server with the real route, an AI that says what it is told to, and a bare
 * repository under the name of the public one.
 *
 * Copies, not links: Windows needs a privilege for links, and a test that breaks a file here may not
 * break it in the repository.
 */
import { after } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

import { createPublicCheckRouter } from '../../src/routes/public-check.js';
import { repositoryName } from '../../hooks/lib/public-check-git.js';
import { startServer } from './app-server.js';
import { fakeClaude } from './fake-claude.js';
import { tempDir } from './temp-dir.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const COLLEAGUE = 'Amelia';

/** The real route over a database that is a few rows. `status` makes it fail. */
async function listServer({ role = 'super_admin' } = {}) {
  const app = express();
  const state = { asked: 0, status: 200 };
  app.use('/api/public-check', (req, res, next) => { state.asked += 1; return state.status === 200 ? next() : res.status(state.status).json({ error: 'x' }); });
  app.use('/api/public-check', createPublicCheckRouter({
    query: async (sql) => ({ rows: /FROM users/.test(sql) ? [{ name: `${COLLEAGUE} Stone`, email: 'amelia.s@acme-tours.example', api_key: '5b1f0c2e-7a94-4d36-9e08-c3a1f27b6d58' }] : [] }),
    auth: (req, res, next) => { req.user = { id: 1, role }; next(); },
    decrypt: (v) => v,
    logger: { error() {} },
    canonicalUrl: () => 'https://mind.acme-tours.example',
  }));
  const server = await startServer(app);
  servers.push(server);
  return { url: server.url, state };
}
const servers = [];
after(() => Promise.all(servers.map((s) => s.close())));

/**
 * One computer. Nothing in it is shared, so tests can run side by side.
 * @param {{ says?: string, role?: string }} opts `says`: what the AI prints, whatever it is asked
 */
export async function publicCheckHome({ says = '{"findings":[]}', role } = {}) {
  const server = await listServer({ role });
  const root = tempDir('ownmind-public-home-');
  const home = path.join(root, 'home');
  const installed = path.join(home, '.ownmind');
  for (const dir of ['hooks', 'shared', 'scripts/install-helpers', '.github']) fs.cpSync(path.join(repoRoot, dir), path.join(installed, dir), { recursive: true });
  fs.copyFileSync(path.join(repoRoot, 'package.json'), path.join(installed, 'package.json'));
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { ownmind: { env: { OWNMIND_API_KEY: 'test-key', OWNMIND_API_URL: server.url } } } }));

  const hooks = path.join(installed, 'git-hooks');
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(path.join(hooks, 'pre-push'), fs.readFileSync(path.join(repoRoot, 'hooks/ownmind-git-passthrough'), 'utf8').replace(/\r/g, ''));
  fs.chmodSync(path.join(hooks, 'pre-push'), 0o755);

  const ai = fakeClaude({ stdout: says });
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, OWNMIND_LOCALE_FORCE: 'en', PATH: `${ai.dir}${path.delimiter}${process.env.PATH}`,
  };

  const repo = path.join(root, 'repo');
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  /** A bare repository, by default under the name of the public one. */
  const remote = (name, slug = repositoryName()) => {
    const dir = path.join(root, name, ...slug.split('/')) + '.git';
    spawnSync('git', ['init', '-q', '--bare', dir], { env });
    git('remote', 'add', name, dir);
    const read = (ref) => spawnSync('git', ['rev-parse', '-q', '--verify', ref], { cwd: dir, env, encoding: 'utf8' }).stdout.trim() || null;
    return { dir, has: read };
  };
  fs.mkdirSync(repo);
  spawnSync('git', ['init', '-q', '-b', 'main', repo], { env });
  for (const [k, v] of [['user.name', 't'], ['user.email', 't@example.invalid'], ['commit.gpgsign', 'false'], ['tag.gpgsign', 'false'], ['core.autocrlf', 'false']]) git('config', k, v);
  const commit = (message, files = {}, ...flags) => {
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
      fs.writeFileSync(path.join(repo, name), text);
    }
    git('add', '-A');
    git('commit', '-q', '--allow-empty', ...flags, '-m', message);
    return git('rev-parse', 'HEAD');
  };

  /** Not spawnSync: the server these processes ask lives in this one. */
  const run = (command, args, { input = '', cwd = repo } = {}) => new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env });
    let [stdout, stderr] = ['', ''];
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(input);
  });
  const push = (...args) => run('git', ['-c', `core.hooksPath=${hooks.replace(/\\/g, '/')}`, 'push', ...args]);

  /** What the AI was last asked, or null when nobody asked it. */
  const aiRead = () => (fs.existsSync(path.join(ai.dir, 'invocation.json')) ? ai.invocation().stdin : null);
  return { root, home, installed, hooks, repo, env, aiRead, server: server.state, git, remote, commit, run, push };
}
