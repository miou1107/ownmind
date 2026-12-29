/**
 * A push to the public repository, with nothing replaced in between (v1.33.26): real git, the hook as
 * it is installed, the check as its own process, the real route behind HTTP.
 *
 * This is what keeps the check switched on. The functions have tests of their own, and all of those
 * would stay green if the hook stopped calling them.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { COLLEAGUE, publicCheckHome as home } from './helpers/public-check-home.js';

describe('pushing', { concurrency: 2 }, () => {

describe('a push to the public repository', () => {
  it('goes out when nothing is found, and says that it was looked at', async () => {
    const h = await home();
    const origin = h.remote('origin');
    const sha = h.commit('add a file', { 'a.md': 'fine\n' });
    const r = await h.push('-q', 'origin', 'main');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(origin.has('refs/heads/main'), sha);
    assert.match(r.stderr, /checked the \d+ lines/);
    assert.match(h.aiRead(), /=== a\.md\n\[\d+\] fine/, 'the AI was given the new line');
  });

  it('is stopped by a colleague\'s name, before anything is sent, and does not say which', async () => {
    const h = await home();
    const origin = h.remote('origin');
    h.commit('add a file', { 'docs/a.md': `fine\nask ${COLLEAGUE} about it\n` });
    const r = await h.push('-q', 'origin', 'main');
    assert.notEqual(r.status, 0);
    assert.equal(origin.has('refs/heads/main'), null);
    assert.match(r.stderr, /a colleague's name: docs\/a\.md:2/);
    assert.match(r.stderr, /--allow [0-9a-f]{8}/);
    assert.doesNotMatch(r.stderr + r.stdout, new RegExp(COLLEAGUE, 'i'));
    assert.doesNotMatch(h.aiRead(), new RegExp(COLLEAGUE, 'i'), 'nor is it shown to the AI');
  });

  it('is stopped by what the AI marks', async () => {
    const h = await home({ says: '{"findings":[{"line":1,"what":"money"}]}' });
    const origin = h.remote('origin');
    h.commit('the price is agreed');
    const r = await h.push('-q', 'origin', 'main');
    assert.notEqual(r.status, 0);
    assert.equal(origin.has('refs/heads/main'), null);
    assert.match(r.stderr, /an amount or the terms of a contract: commit [0-9a-f]{7} \(message\):1/);
  });

  it('a later commit that takes it out does not help; changing the commit does', async () => {
    const h = await home();
    const origin = h.remote('origin');
    h.commit('start');
    h.commit('add', { 'a.md': `ask ${COLLEAGUE}\n` });
    h.commit('take it out', { 'a.md': 'ask a colleague\n' });
    assert.notEqual((await h.push('-q', 'origin', 'main')).status, 0);
    h.git('reset', '-q', '--soft', 'HEAD~2');
    const sha = h.commit('add');
    const r = await h.push('-q', 'origin', 'main');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(origin.has('refs/heads/main'), sha);
  });

  it('a version is looked at as a whole: what was already there does not go into a release', async () => {
    const h = await home();
    const origin = h.remote('origin');
    h.commit('old', { 'old.md': `ask ${COLLEAGUE}\n` });
    h.git('push', '-q', 'origin', 'main');
    h.commit('new', { 'new.md': 'fine\n' });
    assert.equal((await h.push('-q', 'origin', 'main')).status, 0, 'the branch brings nothing new of the kind');
    h.git('tag', 'v1.0.0');
    const r = await h.push('-q', 'origin', 'v1.0.0');
    assert.notEqual(r.status, 0);
    assert.equal(origin.has('refs/tags/v1.0.0'), null);
    assert.match(r.stderr, /a colleague's name: old\.md:1/);
  });
});

describe('when the check cannot look, the push stops', { concurrency: 2 }, () => {
  async function stopped(change, opts) {
    const h = await home(opts);
    const origin = h.remote('origin');
    h.commit('fine', { 'a.md': 'fine\n' });
    change(h);
    const r = await h.push('-q', 'origin', 'main');
    assert.notEqual(r.status, 0, r.stderr);
    assert.equal(origin.has('refs/heads/main'), null);
    return r.stderr;
  }
  it('no list from the server', async () => {
    await Promise.all([401, 403, 404, 500].map(async (status) => assert.match(await stopped((h) => { h.server.status = status; }), /could not be checked/)));
  });
  it('an AI that answers nonsense', async () => assert.match(await stopped(() => {}, { says: 'Sure! Looks fine to me.' }), /text the AI has not read/));
  it('no AI', async () => assert.match(await stopped((h) => fs.writeFileSync(path.join(h.installed, 'judge.json'), '{"cli":"agy","model":"none"}')
    || Object.assign(h.env, { PATH: h.env.PATH.split(path.delimiter).filter((d) => !fs.existsSync(path.join(d, 'agy'))).join(path.delimiter) })), /text the AI has not read/));
  it('a check that breaks', async () => {
    await stopped((h) => fs.rmSync(path.join(h.installed, 'shared/public-check.js')));
    assert.match(await stopped((h) => fs.writeFileSync(path.join(h.installed, 'state'), 'in the way')), /could not finish checking/);
  });
  it('a check that is not there', async () => { await stopped((h) => fs.rmSync(path.join(h.installed, 'hooks/ownmind-public-check.js'))); });
  it('a check that cannot tell which repository it is for', async () => { await stopped((h) => fs.rmSync(path.join(h.installed, 'package.json'))); });
});

describe('the hook', () => {
  /** With nothing to run, it fails exactly where it would have checked. */
  async function bare() {
    const h = await home();
    fs.rmSync(path.join(h.installed, 'hooks/ownmind-public-check.js'));
    return (address) => h.run('sh', [path.join(h.hooks, 'pre-push'), 'origin', address], { input: '' });
  }
  it('knows the repository however its address is written', async () => {
    const checks = await bare();
    for (const address of ['https://github.com/miou1107/ownmind', 'https://github.com/miou1107/ownmind.git', 'https://github.com/miou1107/ownmind.git/',
      'https://github.com/Miou1107/OwnMind.GIT', 'git@github.com:miou1107/ownmind.git', 'C:\\x\\miou1107\\ownmind.git']) {
      assert.notEqual((await checks(address)).status, 0, address);
    }
    for (const address of ['https://github.com/miou1107/ownmind-notes.git', 'https://github.com/alice/ownmind.git', 'git@github.com:acme/miou1107.git']) {
      assert.equal((await checks(address)).status, 0, address);
    }
  });
  it('runs the Node that OwnMind brought along, on a computer that has it', async () => {
    const h = await home();
    h.remote('origin');
    h.commit('fine');
    const bin = path.join(h.installed, 'runtime/current/bin');
    const marker = path.join(h.root, 'used.txt').replace(/\\/g, '/');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'node'), `#!/bin/sh\necho yes > '${marker}'\nexec '${process.execPath.replace(/\\/g, '/')}' "$@"\n`, { mode: 0o755 });
    const r = await h.push('-q', 'origin', 'main');
    assert.equal(r.status, 0, r.stderr);
    assert.ok(fs.existsSync(marker));
  });
});

describe('a push to anywhere else', () => {
  it('starts nothing, and a broken check cannot stop it', async () => {
    const h = await home();
    fs.rmSync(path.join(h.installed, 'hooks/ownmind-public-check.js'));
    h.commit('mine', { 'a.md': `ask ${COLLEAGUE}\n` });
    for (const [name, slug] of [['fork', 'alice/ownmind'], ['other', 'miou1107/ownmind-notes'], ['work', 'team/app']]) {
      const remote = h.remote(name, slug);
      const r = await h.push('-q', name, 'main');
      assert.equal(r.status, 0, r.stderr);
      assert.ok(remote.has('refs/heads/main'), slug);
    }
    assert.equal(h.server.asked, 0);
  });
});

describe('the repository\'s own pre-push hook', () => {
  const own = (h) => {
    const marker = path.join(h.root, 'own-hook.txt').replace(/\\/g, '/');
    fs.mkdirSync(path.join(h.repo, '.git/hooks'), { recursive: true });
    fs.writeFileSync(path.join(h.repo, '.git/hooks/pre-push'), `#!/bin/sh\ncat > '${marker}'\n`, { mode: 0o755 });
    return () => (fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : null);
  };
  it('still runs after the check, with the refs it is owed', async () => {
    const h = await home();
    h.remote('origin');
    const heard = own(h);
    const sha = h.commit('fine');
    assert.equal((await h.push('-q', 'origin', 'main')).status, 0);
    assert.match(heard(), new RegExp(`^refs/heads/main ${sha} refs/heads/main 0+\\n$`));
  });
  it('does not make up for the check', async () => {
    const h = await home();
    h.remote('origin');
    const heard = own(h);
    h.commit(`thanks ${COLLEAGUE}`);
    assert.notEqual((await h.push('-q', 'origin', 'main')).status, 0);
    assert.equal(heard(), null);
  });
});

describe('by hand', () => {
  const check = (h, ...args) => h.run(process.execPath, [path.join(h.installed, 'hooks/ownmind-public-check.js'), ...args]);
  it('a text, commits, a tree', async () => {
    const h = await home();
    const first = h.commit('one', { 'a.md': 'fine\n' });
    h.commit('two', { 'b.md': `ask ${COLLEAGUE}\n` });
    fs.writeFileSync(path.join(h.root, 'post.md'), 'fine\n');
    assert.equal((await check(h, '--text', path.join(h.root, 'post.md'))).status, 0);
    assert.equal((await check(h, '--since', first)).status, 1);
    assert.equal((await check(h, '--tree', first)).status, 0);
    assert.equal((await check(h, '--tree', 'HEAD')).status, 1);
    fs.writeFileSync(path.join(h.root, 'empty.md'), '\n');
    for (const args of [['--since', 'HEAD'], ['--text', path.join(h.root, 'empty.md')]]) {
      const r = await check(h, ...args);
      assert.deepEqual([r.status, /found nothing/.test(r.stderr)], [2, false], `${args[0]}: nothing was looked at, which is not "nothing found"`);
    }
  });
  it('a wrong call says how, and nobody lets anything through without a person', async () => {
    const h = await home();
    h.remote('origin');
    for (const args of [[], ['--text'], ['--what', 'x']]) assert.equal((await check(h, ...args)).status, 2, args.join(' '));
    h.commit(`thanks ${COLLEAGUE}`);
    const id = (await h.push('-q', 'origin', 'main')).stderr.match(/--allow ([0-9a-f]{8})/)[1];
    const r = await check(h, '--allow', id);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /You have not said yes/);
    assert.notEqual((await h.push('-q', 'origin', 'main')).status, 0);
  });
});

});
