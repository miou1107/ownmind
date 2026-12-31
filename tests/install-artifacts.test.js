import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { tempDir } from './helpers/temp-dir.js';

const require = createRequire(import.meta.url);
// v1.26.106 — fileURLToPath, not .pathname. On Windows a file: URL pathname is
// '/C:/Users/...'; node then resolves that against the current drive root and looks for
// 'C:C:Users...'. This file threw MODULE_NOT_FOUND / ENOENT on every Windows run while
// passing on macOS, where the pathname happens to be a valid path.
const HELPER = fileURLToPath(new URL('../scripts/install-helpers/install-artifacts.cjs', import.meta.url));
const { ARTIFACTS, checkInstallArtifacts } = require('../scripts/install-helpers/install-artifacts.cjs');

/**
 * Bug report #15: install.sh aborted before it produced any of these, and the machine
 * afterwards reported the current version because something else had moved the working
 * tree forward. Nothing looked at whether the parts existed.
 */

const touch = (p) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, ''); };

/**
 * Build a home directory holding every artifact, satisfying each by its FIRST candidate
 * path unless told otherwise.
 */
function makeHome({ omit = [], satisfyWith = {} } = {}) {
  const home = tempDir('ownmind-artifacts-');
  const ownmindDir = join(home, '.ownmind');
  const ctx = { home, ownmindDir };
  // The bash SessionStart hook must exist before `hook_lib`'s `applies` is consulted, so
  // create everything up front and let `applies` do its own filtering afterwards.
  for (const artifact of ARTIFACTS) {
    if (omit.includes(artifact.id)) continue;
    const candidates = artifact.locate(ctx);
    const chosen = candidates[satisfyWith[artifact.id] ?? 0];
    if (artifact.kind === 'dir') mkdirSync(chosen, { recursive: true });
    else touch(chosen);
  }
  return { home, ownmindDir, ctx, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

/**
 * How many artifacts this home is expected to have checked.
 *
 * Not `ARTIFACTS.length`: several artifacts carry an `applies` predicate, so the number
 * checked is a property of the machine, not of the list. Comparing against the raw length
 * makes the count assertion fail the moment a conditional artifact is added, which says
 * nothing about whether anything was silently skipped.
 */
const applicableCount = (ctx) =>
  ARTIFACTS.filter((a) => (typeof a.applies === 'function' ? a.applies(ctx) : true)).length;

describe('checkInstallArtifacts', () => {
  it('passes when every artifact is present', () => {
    const h = makeHome();
    try {
      const r = checkInstallArtifacts({ home: h.home, ownmindDir: h.ownmindDir });
      assert.equal(r.ok, true, JSON.stringify(r.missing));
      assert.equal(r.checked, applicableCount(h.ctx));
    } finally { h.cleanup(); }
  });

  it('names the SessionStart hook when it is the one missing', () => {
    const h = makeHome({ omit: ['session_start_hook'] });
    try {
      const r = checkInstallArtifacts({ home: h.home, ownmindDir: h.ownmindDir });
      assert.equal(r.ok, false);
      assert.ok(r.missing.some((m) => m.id === 'session_start_hook'));
      // The message has to say what the user loses, not just a filename.
      assert.match(r.missing.find((m) => m.id === 'session_start_hook').describe, /memories/);
    } finally { h.cleanup(); }
  });

  it('reports every artifact an aborted install never reached, not just the first', () => {
    // The real shape of bug #15: install.sh stopped partway, so several are gone at once.
    const h = makeHome({ omit: ['session_start_hook', 'iron_rule_hook', 'git_hooks'] });
    try {
      const r = checkInstallArtifacts({ home: h.home, ownmindDir: h.ownmindDir });
      // hook_lib drops out too: its `applies` sees no bash SessionStart hook.
      assert.deepEqual(
        r.missing.map((m) => m.id).sort(),
        ['git_hooks', 'iron_rule_hook', 'session_start_hook']
      );
    } finally { h.cleanup(); }
  });

  // v1.26.106 — this used chmod(0o000) on the hooks directory, which is a no-op on Windows:
  // NTFS does not honour POSIX mode bits, statSync kept succeeding, and the test failed on
  // the platform it was meant to protect while passing on macOS.
  //
  // Replacing the directory with a file makes the stat fail for a reason every platform
  // agrees on — ENOTDIR when resolving a child of a non-directory — so the assertion is now
  // about the code under test rather than about the host's permission model. It also removes
  // the root special-case: root ignores mode bits, but not this.
  it('fails closed when a path cannot be stat-ed', () => {
    const h = makeHome();
    const hooks = join(h.home, '.claude', 'hooks');
    try {
      rmSync(hooks, { recursive: true, force: true });
      writeFileSync(hooks, 'not a directory');
      const r = checkInstallArtifacts({ home: h.home, ownmindDir: h.ownmindDir });
      assert.equal(r.ok, false, 'an unreadable path counts as missing, never as present');
      assert.ok(r.missing.some((m) => m.id === 'iron_rule_hook'),
        'the artifact whose path became unreadable must be the one reported missing');
    } finally {
      h.cleanup();
    }
  });
});

describe('the two Windows installers produce different files, and both must pass', () => {
  // install.ps1 registers the Node hooks; Git Bash install.sh registers the .sh ones.
  // Naming only one implementation would report a healthy install.ps1 machine as broken —
  // and this check feeds the alerting, so a false fail is a broadcast telling somebody to
  // re-run an installer that will not change anything.
  it('accepts the Node SessionStart hook in ~/.ownmind/hooks', () => {
    const h = makeHome({ satisfyWith: { session_start_hook: 2 } });
    try {
      const r = checkInstallArtifacts({ home: h.home, ownmindDir: h.ownmindDir });
      assert.equal(r.ok, true, JSON.stringify(r.missing));
    } finally { h.cleanup(); }
  });

  it('accepts the Node iron-rule hook', () => {
    // v1.30.26 — index 0, because there is only one candidate now. The list used to be
    // [.sh, .js] and this picked the second; the .sh is deleted and the fallback names one file.
    const h = makeHome({ satisfyWith: { iron_rule_hook: 0 } });
    try {
      const r = checkInstallArtifacts({ home: h.home, ownmindDir: h.ownmindDir });
      assert.equal(r.ok, true, JSON.stringify(r.missing));
    } finally { h.cleanup(); }
  });

  it('does not demand hooks/lib on a machine running the Node hook', () => {
    // No .sh SessionStart hook → the bash hook's lib/ requirement does not apply.
    const h = makeHome({ satisfyWith: { session_start_hook: 1 }, omit: ['hook_lib'] });
    try {
      const r = checkInstallArtifacts({ home: h.home, ownmindDir: h.ownmindDir });
      assert.equal(r.ok, true, JSON.stringify(r.missing));
      assert.equal(r.checked, applicableCount(h.ctx), 'hook_lib should have been skipped');
      assert.ok(
        !ARTIFACTS.filter((x) => (typeof x.applies === 'function' ? x.applies(h.ctx) : true))
          .some((x) => x.id === 'hook_lib'),
        'hook_lib is the one that must not apply here'
      );
    } finally { h.cleanup(); }
  });

  it('does demand hooks/lib when the bash hook IS the one installed', () => {
    // The bash hook runs `$SCRIPT_DIR/lib/session-start-output.js`; without lib/ it renders
    // nothing and the session starts with no memories, silently.
    const h = makeHome({ omit: ['hook_lib'] });
    try {
      const r = checkInstallArtifacts({ home: h.home, ownmindDir: h.ownmindDir });
      assert.equal(r.ok, false);
      assert.ok(r.missing.some((m) => m.id === 'hook_lib'));
    } finally { h.cleanup(); }
  });
});

describe('directories are never accepted as evidence on their own', () => {
  // Both of these directories are created by an unconditional mkdir -p that runs BEFORE the
  // copy that fills them, so an empty one proves only that the script reached that line.
  it('an empty git-hooks directory does not pass', () => {
    const h = makeHome({ omit: ['git_hooks'] });
    try {
      mkdirSync(join(h.ownmindDir, 'git-hooks'), { recursive: true });
      const r = checkInstallArtifacts({ home: h.home, ownmindDir: h.ownmindDir });
      assert.ok(r.missing.some((m) => m.id === 'git_hooks'));
    } finally { h.cleanup(); }
  });

  it('an empty hooks/lib directory does not pass', () => {
    const h = makeHome({ omit: ['hook_lib'] });
    try {
      mkdirSync(join(h.home, '.claude', 'hooks', 'lib'), { recursive: true });
      const r = checkInstallArtifacts({ home: h.home, ownmindDir: h.ownmindDir });
      assert.ok(r.missing.some((m) => m.id === 'hook_lib'));
    } finally { h.cleanup(); }
  });
});

describe('install-artifacts CLI (this is what install.sh calls)', () => {
  it('exits 0 and says so when complete', () => {
    const h = makeHome();
    try {
      const out = execFileSync(process.execPath,
        [HELPER, '--ownmind-dir', h.ownmindDir, '--home', h.home], { encoding: 'utf8' });
      assert.match(out, /install complete/);
    } finally { h.cleanup(); }
  });

  it('exits non-zero and names what is missing', () => {
    const h = makeHome({ omit: ['session_start_hook'] });
    try {
      let code = 0;
      let stderr = '';
      try {
        execFileSync(process.execPath,
          [HELPER, '--ownmind-dir', h.ownmindDir, '--home', h.home],
          { encoding: 'utf8', stdio: 'pipe' });
      } catch (err) {
        code = err.status;
        stderr = err.stderr;
      }
      assert.equal(code, 1, 'install.sh keys off the exit code');
      assert.match(stderr, /INCOMPLETE/);
      assert.match(stderr, /memories/);
    } finally { h.cleanup(); }
  });

  it('honours --home rather than os.homedir()', () => {
    // Under Git Bash, $HOME and USERPROFILE can differ. If the checker used os.homedir()
    // it would look at the wrong tree and report six phantom missing artifacts.
    const h = makeHome();
    try {
      const out = execFileSync(process.execPath,
        [HELPER, '--ownmind-dir', h.ownmindDir, '--home', h.home],
        { encoding: 'utf8', env: { ...process.env, HOME: '/nonexistent-home-for-this-test' } });
      assert.match(out, /install complete/);
    } finally { h.cleanup(); }
  });
});

/**
 * Bug report #35: a manual upgrade said it succeeded while the consolidation skill still held
 * the previous version's text and js-yaml stayed below its security floor. The skills were
 * either not on this list or only checked for existing, and existing is not current.
 */
describe('a part left behind by an older version does not count as installed', () => {
  const SKILLS = {
    memory_skill: 'ownmind-memory', upgrade_skill: 'ownmind-upgrade', consolidate_skill: 'ownmind-consolidate',
  };
  const ROOT_DEPS = { js_yaml: ['js-yaml', '4.3.3', '4.3.2'], node_machine_id: ['node-machine-id', '1.1.12', '1.1.11'] };

  /** A complete home whose checkout ships skill texts and declares root dependency floors. */
  function makeCurrentHome() {
    const h = makeHome();
    mkdirSync(join(h.ownmindDir, 'skills'), { recursive: true });
    mkdirSync(join(h.ownmindDir, 'scripts', 'install-helpers'), { recursive: true });
    for (const name of Object.values(SKILLS)) {
      writeFileSync(join(h.ownmindDir, 'skills', `${name}.md`), `current text of ${name}\n`);
      writeFileSync(join(h.home, '.claude', 'skills', name, 'SKILL.md'), `current text of ${name}\n`);
    }
    const dependencies = {};
    for (const [pkg, floor] of Object.values(ROOT_DEPS)) {
      dependencies[pkg] = `^${floor}`;
      setInstalled(h, pkg, floor);
    }
    writeFileSync(join(h.ownmindDir, 'package.json'), JSON.stringify({ version: '9.9.9', dependencies }));
    return h;
  }
  const setInstalled = (h, pkg, version) => {
    const dir = join(h.ownmindDir, 'node_modules', pkg);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: pkg, version }));
  };
  const missingIds = (h) => checkInstallArtifacts({ home: h.home, ownmindDir: h.ownmindDir }).missing.map((m) => m.id);

  it('passes when every skill and root dependency is current', () => {
    const h = makeCurrentHome();
    try { assert.deepEqual(missingIds(h), []); } finally { h.cleanup(); }
  });

  for (const [id, name] of Object.entries(SKILLS)) {
    it(`reports ${name} when it is absent, and when it holds an older text`, () => {
      const h = makeCurrentHome();
      const file = join(h.home, '.claude', 'skills', name, 'SKILL.md');
      try {
        writeFileSync(file, 'the previous version\n');
        assert.deepEqual(missingIds(h), [id], 'an older text must not pass');
        rmSync(file);
        assert.deepEqual(missingIds(h), [id], 'an absent skill must not pass');
      } finally { h.cleanup(); }
    });
  }

  for (const [id, [pkg, , older]] of Object.entries(ROOT_DEPS)) {
    it(`reports ${pkg} when it is absent, and when it is below the floor package.json declares`, () => {
      const h = makeCurrentHome();
      try {
        setInstalled(h, pkg, older);
        assert.deepEqual(missingIds(h), [id], 'a version below the floor must not pass');
        rmSync(join(h.ownmindDir, 'node_modules', pkg), { recursive: true });
        assert.deepEqual(missingIds(h), [id], 'an absent package must not pass');
      } finally { h.cleanup(); }
    });
  }

  it('accepts a root dependency newer than the floor', () => {
    const h = makeCurrentHome();
    try {
      setInstalled(h, 'js-yaml', '4.10.0');
      assert.deepEqual(missingIds(h), []);
    } finally { h.cleanup(); }
  });

  it('checks every skill this repository ships', () => {
    // The consolidation skill was added to update.* and forgotten everywhere else. A new skill
    // file turns this red until the list has it, and the list turns the installers red until
    // something installs it.
    const dir = new URL('../skills/', import.meta.url);
    const shipped = readdirSync(dir).filter((f) => /^ownmind-.*\.md$/.test(f)
      && /^---\r?\nname:/.test(readFileSync(new URL(f, dir), 'utf8'))).map((f) => f.replace(/\.md$/, ''));
    assert.ok(shipped.length >= 3, `found only ${shipped}`);
    const paths = ARTIFACTS.flatMap((a) => a.locate({ home: '/h', ownmindDir: '/h/.ownmind' })).map((p) => p.replace(/\\/g, '/'));
    for (const s of shipped) assert.ok(paths.some((p) => p.endsWith(`/skills/${s}/SKILL.md`)), `${s} is not on the list`);
  });

  it('checks every skill update.sh and update.ps1 install, and every root dependency they gate', () => {
    // The list and the two sync scripts name the same parts. A skill added to the scripts alone
    // would be the consolidation skill again: shipped, synced daily, and checked by nothing.
    const ctx = { home: '/h', ownmindDir: '/h/.ownmind' };
    const paths = ARTIFACTS.flatMap((a) => a.locate(ctx)).map((p) => p.replace(/\\/g, '/'));
    for (const script of ['../scripts/update.sh', '../scripts/update.ps1']) {
      const src = readFileSync(new URL(script, import.meta.url), 'utf8');
      const skills = new Set([...src.matchAll(/skills[\\/](ownmind-[a-z]+)[\\/]SKILL\.md/g)].map((m) => m[1]));
      const deps = new Set([...src.matchAll(/^if (?:needs_root_dep |\(Test-RootDepNeeded -Package ")([a-z-]+)/gm)].map((m) => m[1]));
      assert.ok(skills.size >= 3 && deps.size >= 2, `${script}: found ${[...skills]} / ${[...deps]}`);
      for (const s of skills) assert.ok(paths.some((p) => p.endsWith(`/skills/${s}/SKILL.md`)), `${s} is not on the list`);
      for (const d of deps) assert.ok(paths.some((p) => p.endsWith(`/node_modules/${d}/package.json`)), `${d} is not on the list`);
    }
  });
});

describe('git hooks on a Windows machine without sh.exe', () => {
  // install.ps1 skips them there on purpose, because a hook that cannot run breaks every commit,
  // and leaves .hooks-path-pending so the daily sync installs them once Git for Windows is there.
  const hookIds = (platform, { pending }) => {
    const h = makeHome({ omit: ['git_hooks', 'git_merge_hook'] });
    try {
      if (pending) touch(join(h.ownmindDir, 'git-hooks', '.hooks-path-pending'));
      return checkInstallArtifacts({ home: h.home, ownmindDir: h.ownmindDir, platform })
        .missing.map((m) => m.id).filter((id) => id.startsWith('git_'));
    } finally { h.cleanup(); }
  };

  it('does not call the install incomplete for hooks the installer skipped', () => {
    assert.deepEqual(hookIds('win32', { pending: true }), []);
  });
  it('still reports them when the installer did not say it skipped them', () => {
    assert.deepEqual(hookIds('win32', { pending: false }), ['git_hooks', 'git_merge_hook']);
  });
  it('still reports them elsewhere: install.sh installs them and only the path is pending', () => {
    assert.deepEqual(hookIds('darwin', { pending: true }), ['git_hooks', 'git_merge_hook']);
  });
});

/**
 * The same bug, one level up: the daily sync (update.*) was the only thing that installed those
 * parts, and neither the installer nor the manual upgrade ran it.
 */
describe('the installers run the daily sync, then check, then say they finished', () => {
  const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const code = (src) => src.split('\n').map((l) => (/^\s*#/.test(l) ? '' : l)).join('\n');
  const order = (src, ...patterns) => patterns.map((p) => {
    const at = src.search(p);
    assert.ok(at >= 0, `not found: ${p}`);
    return at;
  });
  const ascending = (list) => list.every((n, i) => i === 0 || list[i - 1] < n);

  it('install.sh: update.sh, the artifact check, the completion banner, in that order', () => {
    const at = order(code(read('install.sh')),
      /OWNMIND_SYNC_FROM_INSTALLER=1 bash "\$OWNMIND_DIR\/scripts\/update\.sh"/,
      /node "\$ARTIFACT_CHECK"/, /echo "OwnMind installation complete"/);
    assert.ok(ascending(at), `out of order: ${at}`);
  });

  it('install.ps1: update.ps1, the artifact check, exit 2, the completion banner, in that order', () => {
    const at = order(code(read('install.ps1')),
      /\$env:OWNMIND_SYNC_FROM_INSTALLER = '1'/, /& powershell [^\n]*-File \$SyncScript/,
      /& node \$ArtifactCheck /, /ERROR:install_incomplete:/, /^\s*exit 2$/m,
      /Write-Host "OwnMind installation complete"/);
    assert.ok(ascending(at), `out of order: ${at}`);
  });

  it('interactive-upgrade.ps1 does not roll back on exit 2, and still does on any other failure', () => {
    const src = code(read('scripts/interactive-upgrade.ps1'));
    const two = /if \(\$installStatus -eq 2\) \{([\s\S]*?)\n  \} elseif \(\$installStatus -ne 0\) \{([\s\S]*?)\n  \}/.exec(src);
    assert.ok(two, 'the exit-2 branch was not found');
    assert.doesNotMatch(two[1], /\bRollback\b/, 'rollback cannot create the missing parts');
    assert.match(two[2], /^\s*Rollback$/m);
  });

  it('neither upgrade script says "Upgrade complete" when a part is missing', () => {
    const ps1 = code(read('scripts/interactive-upgrade.ps1'));
    const sh = code(read('scripts/interactive-upgrade.sh'));
    assert.ok(ascending(order(ps1, /if \(\$script:InstallIncomplete\) \{/, /Fail "install_incomplete"/, /OK "done"/)));
    assert.ok(ascending(order(sh, /if \[ "\$\{INSTALL_INCOMPLETE\}" = "1" \]; then/, /FAIL "install_incomplete"/, /OK "done"/)));
  });

  it('without stored credentials both upgrade scripts run the sync they say they ran', () => {
    // Whether it works is manual-upgrade.e2e.mjs's to say, on both.
    assert.match(code(read('scripts/interactive-upgrade.sh')), /^\s*sync_and_check \|\| sync_status=\$\?$/m);
    assert.match(code(read('scripts/interactive-upgrade.ps1')), /if \(Test-SyncComplete\) \{ OK "install" "update\.ps1 complete" \}/);
  });

  it('install.ps1 loads the error reporter into the script, not into a function that then returns', () => {
    // Dot-sourcing inside a function defines Report-Error in that function's scope only, so the
    // empty stand-in at the top of the script kept answering and nothing was ever sent.
    const src = code(read('install.ps1'));
    assert.match(src, /^\s*if \(Test-Path \$ReportErrorHelper\) \{ \. \$ReportErrorHelper \}$/m);
    assert.doesNotMatch(src, /Maybe-LoadReportError/);
  });

  it('a manual upgrade on Windows leaves usage collection off when its owner turned it off', () => {
    const src = code(read('scripts/interactive-upgrade.ps1'));
    assert.ok(ascending(order(src, /\.no-usage-scanner/, /-File \$taskScript/)));
  });
});

describe('the artifact list has exactly one home', () => {
  it('self-check.cjs derives its item from the shared module', () => {
    const src = readFileSync(new URL('../scripts/install-helpers/self-check.cjs', import.meta.url), 'utf8');
    assert.match(src, /require\('\.\/install-artifacts\.cjs'\)/,
      'self-check must call the shared checker, not keep a second list');
  });

  it('install.sh calls the CLI, passes --home, and exits 2 rather than 1', () => {
    const src = readFileSync(new URL('../install.sh', import.meta.url), 'utf8');
    assert.match(src, /install-artifacts\.cjs/);
    assert.match(src, /--home "\$HOME"/, 'must not let node infer HOME on Git Bash');
    assert.match(src, /\[FAIL\] Installation did not complete/);
    // 2, not 1: interactive-upgrade.sh rolls back on any other non-zero, and rollback only
    // replaces ~/.ownmind while ~/.claude has already been rewritten.
    assert.match(src, /^\s*exit 2$/m);
  });

  it('interactive-upgrade.sh does not roll back on exit 2', () => {
    const src = readFileSync(new URL('../scripts/interactive-upgrade.sh', import.meta.url), 'utf8');
    const branch = /install_status[\s\S]*?\n\s*fi\n/.exec(src);
    assert.ok(branch, 'the install.sh invocation branch was not found');
    assert.match(branch[0], /-eq 2/, 'exit 2 must be handled separately');
    // Within the exit-2 branch specifically, rollback must not be *called*. Matching the
    // bare word would hit the branch's own explanation of why it does not roll back.
    const two = /elif \[ "\$\{install_status\}" -eq 2 \][\s\S]*?(?=\n  else)/.exec(branch[0]);
    assert.ok(two, 'the exit-2 branch was not found');
    assert.doesNotMatch(two[0], /^\s*rollback\s*$/m,
      'rollback only replaces ~/.ownmind; ~/.claude has already been rewritten by then');
    // And the `else` branch that follows it must still roll back, or this test proves nothing.
    assert.match(branch[0], /\n  else\n\s*rollback\n/);
  });
});
