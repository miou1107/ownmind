import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Does a manual upgrade bring every part of an older machine up to date, and does it say so
 * only when it did?
 *
 * Bug report #35: on Windows the upgrade printed "Upgrade complete" while the consolidation
 * skill still held the previous version's text and js-yaml stayed below its security floor.
 * The daily sync was the only thing that installed them, and the upgrade never ran it. Every
 * piece had tests; nothing ran the upgrade a person runs and then looked at the machine.
 *
 * So this installs into a throwaway home, ages the parts by hand, publishes a newer release
 * in a local repository and runs the real upgrade: interactive-upgrade.ps1 under Windows
 * PowerShell on Windows, interactive-upgrade.sh everywhere else.
 *
 * `.no-usage-scanner` is set, so nothing registers a schedule with the account running this.
 * Not in the `node --test` default glob because it runs npm several times: the `install` job in
 * .github/workflows/test.yml runs it by name, and install-e2e-is-actually-run.test.js fails if
 * that stops being true.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isWindows = process.platform === 'win32';
const KEY = 'manual-upgrade-test-key-0123456789';
const SKILLS = ['ownmind-memory', 'ownmind-upgrade', 'ownmind-consolidate'];
const world = { home: '', own: '', upstream: '', server: null, url: '', triggers: [], bodies: [] };

function sandboxEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    // PSModulePath: a PowerShell 7 parent's module folders would be autoloaded by powershell.exe 5.1.
    if (/^(psmodulepath|ownmind_.*|claude.*|git_.*)$/i.test(k)) delete env[k];
  }
  return {
    ...env,
    HOME: world.home,
    USERPROFILE: world.home,
    XDG_CONFIG_HOME: path.join(world.home, '.config'),
    GIT_CONFIG_GLOBAL: path.join(world.home, '.gitconfig'),
    OWNMIND_SKIP_FIRST_LOAD_WATCH: '1',
    OWNMIND_NOTIFY_DRY_RUN: '1',
    OWNMIND_LOCALE_FORCE: 'en',
    ...extra,
  };
}

/** Asynchronous: a synchronous child would block the event loop that has to answer its requests. */
function run(script, args = [], extraEnv = {}) {
  const [file, argv] = isWindows
    ? ['powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', `${script}.ps1`, ...args]]
    : ['bash', [`${script}.sh`, ...args]];
  return new Promise((resolve, reject) => {
    const child = spawn(file, argv, { cwd: world.home, env: sandboxEnv(extraEnv) });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    child.once('error', reject);
    child.once('close', (status) => resolve({ status, out }));
  });
}

function git(dir, ...args) {
  return execFileSync('git', [
    '-C', dir, '-c', 'user.email=upgrade-e2e@example.com', '-c', 'user.name=upgrade e2e',
    '-c', 'core.hooksPath=', ...args,
  ], { env: sandboxEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

const skillFile = (name) => path.join(world.home, '.claude', 'skills', name, 'SKILL.md');
const depManifest = (pkg) => path.join(world.own, 'node_modules', pkg, 'package.json');

/** What the machine holds, in the words of a failure message. */
function state() {
  const out = {};
  for (const name of SKILLS) {
    const shipped = fs.readFileSync(path.join(world.own, 'skills', `${name}.md`));
    out[name] = !fs.existsSync(skillFile(name)) ? 'missing'
      : fs.readFileSync(skillFile(name)).equals(shipped) ? 'current' : 'older text';
  }
  for (const pkg of ['js-yaml', 'node-machine-id']) {
    out[pkg] = fs.existsSync(depManifest(pkg)) ? JSON.parse(fs.readFileSync(depManifest(pkg), 'utf8')).version : 'missing';
  }
  return out;
}

const { dependencies } = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
const CURRENT = {
  'ownmind-memory': 'current', 'ownmind-upgrade': 'current', 'ownmind-consolidate': 'current',
  'js-yaml': dependencies['js-yaml'].replace('^', ''), 'node-machine-id': dependencies['node-machine-id'].replace('^', ''),
};

/** Put the machine back to what an older version left behind, and publish a newer release. */
function ageMachineAndRelease(tag) {
  for (const name of SKILLS) fs.writeFileSync(skillFile(name), 'the previous version\n');
  // A real install of the older version. Rewriting the version in its package.json is not the
  // same machine: npm reads node_modules/.package-lock.json, sees 4.3.3 and installs nothing.
  execFileSync('npm', ['install', 'js-yaml@4.3.2', '--no-save', '--ignore-scripts', '--no-audit', '--no-fund'],
    { cwd: world.own, env: sandboxEnv(), stdio: 'ignore', shell: isWindows });
  assert.equal(state()['js-yaml'], '4.3.2', 'the older js-yaml was not installed');
  fs.appendFileSync(path.join(world.upstream, 'CHANGELOG.md'), `\n${tag}\n`);
  git(world.upstream, 'commit', '-qam', tag);
  git(world.upstream, 'tag', tag);
}

const lastLines = (out) => out.slice(-5000);

before(async () => {
  world.server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      world.bodies.push(body);
      if (req.url.startsWith('/api/debug/install-check')) {
        try { world.triggers.push(JSON.parse(body).trigger); } catch { /* not a beacon */ }
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(req.url.startsWith('/api/memory/init')
        ? { profile: null, iron_rules: [], memories: [] } : { ok: true }));
    });
  });
  await new Promise((resolve, reject) => {
    world.server.once('error', reject);
    world.server.listen(0, '127.0.0.1', resolve);
  });
  world.url = `http://127.0.0.1:${world.server.address().port}`;

  // The long spelling: PowerShell resolves the runner's C:\Users\RUNNER~1 to the long one.
  world.home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ownmind-manual-upgrade-')));
  world.own = path.join(world.home, '.ownmind');
  world.upstream = path.join(world.home, 'upstream');

  // The working tree, as in install-clean-machine.e2e.mjs, so the edit under test is what runs.
  const files = execFileSync('git', ['-C', repoRoot, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0').filter(Boolean);
  assert.ok(files.length > 100, `only ${files.length} tracked files found`);
  for (const rel of files) {
    const src = path.join(repoRoot, rel);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(world.upstream, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  execFileSync('git', ['init', '-q', '-b', 'main', world.upstream], { env: sandboxEnv() });
  git(world.upstream, 'add', '-A');
  git(world.upstream, 'commit', '-qm', 'the tree under test');
  git(world.upstream, 'tag', 'v9.9.0');
  execFileSync('git', ['clone', '-q', '--no-hardlinks', world.upstream, world.own], { env: sandboxEnv(), stdio: 'ignore' });
  fs.writeFileSync(path.join(world.own, '.no-usage-scanner'), '');
});

after(() => {
  world.server?.close();
  if (world.home) fs.rmSync(world.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
});

test('a fresh install leaves every skill and root dependency current', async () => {
  const r = await run(path.join(world.own, 'install'), [KEY, world.url]);
  assert.equal(r.status, 0, lastLines(r.out));
  assert.match(r.out, /OwnMind installation complete/);
  assert.deepEqual(state(), CURRENT, lastLines(r.out));
  // The installer reports for itself. The sync it runs must not add a second start, nor a second
  // self-check racing the first.
  assert.ok(world.triggers.includes('install_started'), `beacons: ${world.triggers}`);
  assert.ok(!world.triggers.includes('update_started') && !world.triggers.includes('auto_update'), `beacons: ${world.triggers}`);
});

test('a manual upgrade brings an older machine up to date, then says it is complete', async () => {
  ageMachineAndRelease('v9.9.1');
  const r = await run(path.join(world.own, 'scripts', 'interactive-upgrade'));
  assert.match(git(world.own, 'describe', '--tags'), /^v9\.9\.1$/m, 'the checkout did not move, so this proves nothing');
  assert.deepEqual(state(), CURRENT, lastLines(r.out));
  assert.equal(r.status, 0, lastLines(r.out));
  assert.match(r.out, /^OK:done:Upgrade complete/m);
});

test('without stored credentials the upgrade still brings every part up to date', async () => {
  // The other branch of the same step: no key to hand the installer, so the sync runs instead.
  const settingsFile = path.join(world.home, '.claude', 'settings.json');
  const saved = fs.readFileSync(settingsFile, 'utf8');
  const settings = JSON.parse(saved.replace(/^\uFEFF/, ''));
  assert.ok(settings.mcpServers?.ownmind, 'settings.json holds no credentials to remove, so this proves nothing');
  delete settings.mcpServers.ownmind;
  fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
  try {
    ageMachineAndRelease('v9.9.2');
    const r = await run(path.join(world.own, 'scripts', 'interactive-upgrade'));
    assert.match(r.out, /No existing credentials/, lastLines(r.out));
    assert.deepEqual(state(), CURRENT, lastLines(r.out));
    assert.equal(r.status, 0, lastLines(r.out));
    assert.match(r.out, /^OK:done:Upgrade complete/m);
  } finally {
    fs.writeFileSync(settingsFile, saved);
  }
});

test('an upgrade that could not install a part says so, and never says it is complete', async () => {
  ageMachineAndRelease('v9.9.3');
  // The registry is a closed port and the cache is empty, so js-yaml cannot be installed. mcp/ is
  // already complete, so the npm install there has nothing to fetch and still succeeds.
  const r = await run(path.join(world.own, 'scripts', 'interactive-upgrade'), [], {
    npm_config_registry: 'http://127.0.0.1:9/', npm_config_fetch_retries: '0', npm_config_prefer_online: 'false',
    npm_config_cache: path.join(world.home, 'empty-npm-cache'),
  });
  assert.match(git(world.own, 'describe', '--tags'), /^v9\.9\.3$/m, 'rolled back, or never moved');
  assert.equal(state()['js-yaml'], '4.3.2', 'js-yaml was installed after all, so this proves nothing');
  assert.notEqual(r.status, 0, lastLines(r.out));
  assert.match(r.out, /^FIX:retry_upgrade:/m);
  assert.match(r.out, /^ERROR:install_incomplete:/m);
  assert.doesNotMatch(r.out, /Upgrade complete/);
  // install.ps1 has its own report; install.sh leaves it to the self-check.
  if (isWindows) assert.ok(world.bodies.some((b) => b.includes('install.ps1 finished with parts missing')), 'install.ps1 sent no report');
});
