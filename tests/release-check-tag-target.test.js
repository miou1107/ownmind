// A tag is judged by the commit it goes on, not by the folder the hook happens to look at.
//
// bug report #33: two releases on 2026-12-24 were denied with "Branch main is 40 commit(s) behind
// origin/main" while the command named the newest commit of origin/main outright. The main folder
// was stale, the work was in a worktree, and the only way past was asking the user to go and merge
// a folder that had nothing to do with what was being tagged.
//
// What the check is for has not moved: a tag made from a checkout that lags its base still stops.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tempDir } from './helpers/temp-dir.js';
import { gitFacts, buildReleaseReport, tagTargets } from '../shared/release-git.js';
import { runReleaseCheck } from '../hooks/lib/release-check.js';

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

describe('tagTargets — which commit each tag in the line goes on', () => {
  const read = (command) => tagTargets(command).map(({ tag, target }) => [tag, target]);

  it('reads the commit wherever git lets it be written', () => {
    for (const command of [
      'git tag v1.2.3 abc1234',
      'git tag -a v1.2.3 abc1234 -m "release of the day"',
      "git tag -m 'release of the day' -a v1.2.3 abc1234",
      'git tag -am "release of the day" v1.2.3 abc1234',
      'git tag --message "release of the day" --annotate v1.2.3 abc1234',
      'git tag -a "v1.2.3" "abc1234" -m x',
      'cd /somewhere/else && git tag -a v1.2.3 abc1234 -m x',
      'git tag -a v1.2.3 \\\n  abc1234 -m x',
      'git tag -a v1.2.3 --trailer "Reviewed-by: somebody" abc1234 -m x',
      // A message stuck to its flag is that flag's word, whatever letter it ends on.
      'git tag -mAlbum v1.2.3 abc1234',
      'git tag -amForum v1.2.3 abc1234',
    ]) assert.deepEqual(read(command), [['v1.2.3', 'abc1234']], command);
  });

  it('a tag with no commit goes wherever HEAD is', () => {
    assert.deepEqual(read('git tag v1.2.3'), [['v1.2.3', null]]);
    assert.deepEqual(read('git tag -a v1.2.3 -m "abc1234 is mentioned here"'), [['v1.2.3', null]]);
  });

  it('a commit only the shell can work out is not guessed at', () => {
    assert.deepEqual(read('git tag v1.2.3 $SHA'), [['v1.2.3', null]]);
    assert.deepEqual(read('git tag v1.2.3 "$(git rev-parse origin/main)"'), [['v1.2.3', null]]);
  });

  it('pushing a tag is about the tag, and the same line may have just made it', () => {
    assert.deepEqual(read('git push origin v1.2.3'), [['v1.2.3', 'refs/tags/v1.2.3']]);
    assert.deepEqual(read('git push origin refs/tags/v1.2.3'), [['v1.2.3', 'refs/tags/v1.2.3']]);
    assert.deepEqual(read('git tag v1.2.3 abc1234 && git push origin v1.2.3'), [['v1.2.3', 'abc1234']]);
    assert.deepEqual(read('git tag v1.2.3 && git push origin v1.2.3'), [['v1.2.3', null]]);
    assert.deepEqual(read('git push --tags'), [[null, null]]);
    assert.deepEqual(read('git push origin +refs/tags/v1.2.3'), [['v1.2.3', 'refs/tags/v1.2.3']]);
  });

  it('a tag made out of something else on the way goes on that something else', () => {
    assert.deepEqual(read('git push origin HEAD:refs/tags/v1.2.3'), [['v1.2.3', null]]);
    assert.deepEqual(read('git push origin "$SHA":refs/tags/v1.2.3'), [['v1.2.3', null]]);
    assert.deepEqual(read('git push origin main:refs/tags/v1.2.3'), [['v1.2.3', 'main']]);
    assert.deepEqual(read('git push origin abc1234:refs/tags/v1.2.3'), [['v1.2.3', 'abc1234']]);
    // The tag of the same name made a moment ago is not what this push sends.
    assert.deepEqual(read('git tag v1.2.3 abc1234 && git push origin main:refs/tags/v1.2.3'), [['v1.2.3', 'abc1234'], ['v1.2.3', 'main']]);
    assert.deepEqual(read('git tag v1.2.3 abc1234 && git push origin v1.2.3 && git push origin HEAD:refs/tags/v1.2.4'), [['v1.2.3', 'abc1234'], ['v1.2.4', null]]);
    // Taking a tag away from the remote puts it on nothing.
    for (const command of [
      'git push origin :refs/tags/v1.2.3',
      'git push --delete origin v1.2.3',
      'git push origin --delete v1.2.3 refs/tags/v1.2.4',
      'git push -d origin v1.2.3',
      'git push -qd origin v1.2.3',
    ]) assert.deepEqual(read(command), [], command);
    assert.deepEqual(read('git push origin --delete v1.2.3 && git push origin v1.2.4'), [['v1.2.4', 'refs/tags/v1.2.4']]);
  });

  it('says nothing about a line that is not a release', () => {
    for (const command of ['git status', 'git tag -l', 'git tag -d v1.2.3', 'git push origin main', "echo 'git tag v1 abc1234'", '', null]) {
      assert.deepEqual(tagTargets(command), [], String(command));
    }
  });
});

describe('the check in a folder whose own branch is stale', () => {
  let scratch;
  let work; // the main folder: on main, two commits behind origin/main
  let tree; // a worktree of it, on a branch with a commit of its own, just as far behind
  let first; // where the stale main is
  let older; // on origin/main, one before the newest
  let newest; // origin/main
  let stray; // the worktree's own commit, on no base
  let ahead; // everything on origin/main plus one commit of its own
  let other; // a second clone: on a main that has everything, next to a branch that does not
  let side; // a third: on a branch that lacks merged work, next to a main that has everything

  const check = (command, cwd = work) => {
    const run = (args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return buildReleaseReport(gitFacts(run, { command }), null);
  };

  before(() => {
    scratch = tempDir('ownmind-tag-target-');
    const bare = path.join(scratch, 'origin.git');
    git(scratch, 'init', '-q', '--bare', '-b', 'main', bare);
    work = path.join(scratch, 'work');
    git(scratch, 'clone', '-q', bare, work);
    git(work, 'checkout', '-q', '-B', 'main');
    git(work, 'commit', '-q', '--allow-empty', '-m', 'one');
    git(work, 'push', '-q', '-u', 'origin', 'main');
    git(work, 'remote', 'set-head', 'origin', 'main');
    first = git(work, 'rev-parse', 'HEAD');

    tree = path.join(scratch, 'tree');
    git(work, 'worktree', 'add', '-q', '-b', 'feat', tree);
    git(tree, 'commit', '-q', '--allow-empty', '-m', 'not merged');
    stray = git(tree, 'rev-parse', 'HEAD');

    other = path.join(scratch, 'other');
    git(scratch, 'clone', '-q', bare, other);
    git(other, 'commit', '-q', '--allow-empty', '-m', 'two');
    older = git(other, 'rev-parse', 'HEAD');
    git(other, 'commit', '-q', '--allow-empty', '-m', 'three');
    newest = git(other, 'rev-parse', 'HEAD');
    git(other, 'push', '-q', 'origin', 'HEAD:main');
    git(work, 'fetch', '-q', 'origin');
    ahead = git(work, 'commit-tree', `${newest}^{tree}`, '-p', newest, '-m', 'ahead of main');

    git(work, 'tag', 'v0.0.1', older);
    git(work, 'tag', 'v0.0.2-stray', stray);

    const sideWork = git(other, 'commit-tree', `${first}^{tree}`, '-p', first, '-m', 'side work');
    git(other, 'branch', 'old-work', sideWork);
    git(other, 'tag', 'v0.0.3', sideWork);

    side = path.join(scratch, 'side');
    git(scratch, 'clone', '-q', bare, side);
    git(side, 'checkout', '-q', '-b', 'old-work', first);
    git(side, 'commit', '-q', '--allow-empty', '-m', 'side work');
  });

  after(() => fs.rmSync(scratch, { recursive: true, force: true }));

  it('lets a tag on the newest commit of the base through, from the folder and from the worktree', () => {
    for (const cwd of [work, tree]) {
      for (const command of [
        `git tag -a app-rc1.0.0 ${newest} -m "release of the day"`,
        `git tag app-rc1.0.0 ${newest.slice(0, 9)}`,
        'git tag app-rc1.0.0 origin/main',
        `git tag app-rc1.0.0 ${newest} && git push origin app-rc1.0.0`,
      ]) {
        const r = check(command, cwd);
        assert.deepEqual(r.blocking, [], command);
        assert.match(r.lines.join('\n'), /app-rc1\.0\.0 goes on [0-9a-f]{7,}, the latest commit of origin\/main/, command);
      }
    }
  });

  it('an older commit of the base is a choice: it goes through and the report says how old it is', () => {
    for (const command of [`git tag v1.0.0 ${older}`, 'git tag v1.0.0 v0.0.1', 'git push origin v0.0.1']) {
      const r = check(command);
      assert.deepEqual(r.blocking, [], command);
      assert.match(r.lines.join('\n'), /1 commit\(s\) older than the latest origin\/main/, command);
    }
  });

  it('a commit that has the whole base and more goes through, as it did', () => {
    const r = check(`git tag v1.0.0 ${ahead}`);
    assert.deepEqual(r.blocking, []);
    assert.match(r.lines.join('\n'), /has everything on origin\/main/);
  });

  it('still stops a commit that lacks merged work and is not on the base', () => {
    for (const command of [`git tag v1.0.0 ${stray}`, 'git push origin v0.0.2-stray refs/tags/v0.0.2-stray']) {
      const r = check(command);
      assert.equal(r.blocking.length, 1, command);
      assert.match(r.blocking[0], /2 commit\(s\) behind origin\/main/, command);
      assert.match(r.blocking[0], /git merge origin\/main/, command);
    }
  });

  it('still stops a tag that takes whatever this stale checkout is on', () => {
    // Tagging HEAD of a main that lags is the accident the check exists for: that commit is on the
    // base too, so being on the base cannot be what excuses it.
    for (const command of [
      'git tag v1.0.0', 'git tag v1.0.0 HEAD', 'git tag v1.0.0 main', 'git tag v1.0.0 refs/heads/main', 'git tag v1.0.0 $SHA', 'git push --tags',
      'git push origin HEAD:refs/tags/v1.0.0', 'git push origin main:refs/tags/v1.0.0',
    ]) {
      const r = check(command);
      assert.equal(r.blocking.length, 1, command);
      assert.match(r.blocking[0], /Branch main is 2 commit\(s\) behind origin\/main/, command);
      assert.match(r.blocking[0], /git merge origin\/main/, command);
      assert.match(r.blocking[0], /git tag <name> origin\/main/, 'the way through is on the message, for a folder the AI may not touch');
      assert.doesNotMatch(r.blocking[0], /commit id/, 'and it does not suggest spelling out where this checkout is');
    }
    // Named from the worktree, the same branch is not what that folder is on, and it is that
    // branch the answer is about. A commit id two behind the newest is somebody's choice; a branch
    // two behind is a checkout nobody brought up to date.
    const fromTree = check('git tag v1.0.0 refs/heads/main', tree);
    assert.equal(fromTree.blocking.length, 1);
    assert.match(fromTree.blocking[0], /where branch main is, 2 commit\(s\) behind origin\/main/);
    assert.match(fromTree.blocking[0], /git tag <name> origin\/main/);
    assert.doesNotMatch(fromTree.blocking[0], /git merge|feat/, 'merging here would not move that branch');
    assert.match(fromTree.lines.join('\n'), /v1\.0\.0 goes on [0-9a-f]{7,}, where branch main is\n/);
    assert.doesNotMatch(fromTree.lines.join('\n'), /check that this is meant/, 'what is stopped is not also left to choice');
    // Counted back from, it is a commit somebody picked.
    assert.deepEqual(check('git tag v1.0.0 main~0', tree).blocking, []);
  });

  it('a local branch that is not the one checked out is a commit like any other', () => {
    // From a stale side branch, a local main that is where origin/main is.
    const onMain = check('git tag v1.0.0 main', side);
    assert.deepEqual(onMain.blocking, []);
    assert.match(onMain.lines.join('\n'), /v1\.0\.0 goes on [0-9a-f]{7,}, the latest commit of origin\/main/);
    // From an up-to-date main, a local branch that lacks merged work.
    for (const command of ['git tag v1.0.0 old-work', 'git tag v1.0.0 refs/heads/old-work', 'git tag v1.0.0 old-work^{commit}', 'git push origin old-work:refs/tags/v1.0.0']) {
      const r = check(command, other);
      assert.equal(r.blocking.length, 1, command);
      assert.match(r.blocking[0], /2 commit\(s\) behind origin\/main/, command);
      assert.doesNotMatch(r.blocking[0], /Branch main/, command);
    }
    // The branch a folder is on is that folder, by name as well as without one.
    const own = check('git tag v1.0.0 old-work', side);
    assert.equal(own.blocking.length, 1);
    assert.match(own.blocking[0], /Branch old-work is 2 commit\(s\) behind origin\/main/);
  });

  it('a commit counted back from a name is that commit', () => {
    const back = check(`git tag v1.0.0 ${newest}~1`, tree);
    assert.deepEqual(back.blocking, []);
    assert.match(back.lines.join('\n'), /1 commit\(s\) older than the latest origin\/main/);
    assert.deepEqual(check(`git tag v1.0.0 ${newest.slice(0, 9)}^^`, tree).blocking, []);
    const here = check(`git tag v1.0.0 ${newest}~2`);
    assert.equal(here.blocking.length, 1, 'two back from the newest is where this stale folder already is');
    assert.match(here.blocking[0], /Branch main is 2 commit\(s\) behind origin\/main/);
  });

  it('taking a tag off the remote releases nothing, wherever that tag was', () => {
    for (const command of ['git push --delete origin v0.0.3', 'git push origin --delete v0.0.3', 'git push -d origin v0.0.3 refs/tags/v0.0.3', 'git push origin :refs/tags/v0.0.3']) {
      const r = check(command, other);
      assert.deepEqual(r.blocking, [], command);
      assert.doesNotMatch(r.lines.join('\n'), /goes on/, command);
    }
    // Nor is the folder it runs in held against it: nothing goes out of a folder that lags.
    assert.match(check('git push origin v1.0.0').blocking[0] ?? '', /Branch main is 2 commit\(s\) behind origin\/main/, 'this folder does lag');
    for (const command of ['git push --delete origin v0.0.3', 'git push origin :refs/tags/v0.0.3', 'git push -d origin v1.0.0']) {
      assert.deepEqual(check(command).blocking, [], `${command}, from the folder that lags`);
    }
    const sent = check('git push origin v0.0.3', other);
    assert.equal(sent.blocking.length, 1, 'sending it is still a release');
    assert.match(sent.blocking[0], /v0\.0\.3 goes on [0-9a-f]{7,}, which is 2 commit\(s\) behind origin\/main and not part of it/);
  });

  it('spelling out the commit this stale checkout is on changes nothing', () => {
    // Told "name the commit instead", the quickest thing to name is the one already checked out.
    for (const command of [`git tag v1.0.0 ${first}`, `git tag v1.0.0 ${first.slice(0, 9)}`, 'git tag v1.0.0 origin/main~2', `git tag v1.0.0 ${first} && git push origin v1.0.0`]) {
      const r = check(command);
      assert.equal(r.blocking.length, 1, command);
      assert.match(r.blocking[0], /Branch main is 2 commit\(s\) behind origin\/main/, command);
    }
    // The same commit is a choice from a folder that is not sitting on it.
    const elsewhere = check(`git tag v1.0.0 ${first}`, tree);
    assert.deepEqual(elsewhere.blocking, []);
    assert.match(elsewhere.lines.join('\n'), /2 commit\(s\) older than the latest origin\/main/);
  });

  it('a push that makes its tag out of this checkout is judged with this checkout', () => {
    for (const command of [
      `git tag v1.0.0 ${newest} && git push origin v1.0.0 && git push origin HEAD:refs/tags/v1.0.1`,
      `git tag v1.0.0 ${newest} && git push origin main:refs/tags/v1.0.0`,
    ]) {
      const r = check(command);
      assert.equal(r.blocking.length, 1, command);
      assert.match(r.blocking[0], /Branch main is 2 commit\(s\) behind origin\/main/, command);
    }
    const named = check(`git push origin ${newest}:refs/tags/v1.0.0`);
    assert.deepEqual(named.blocking, []);
    assert.match(named.lines.join('\n'), /v1\.0\.0 goes on [0-9a-f]{7,}, the latest commit of origin\/main/);
  });

  it('one tag that names its commit does not speak for another that does not', () => {
    const r = check(`git tag v1.0.0 ${newest} && git tag v1.0.1`);
    assert.equal(r.blocking.length, 1);
    assert.match(r.blocking[0], /Branch main is 2 commit\(s\) behind/);
  });

  it('a commit this folder does not have is reported, not judged by this folder', () => {
    const r = check('git tag v1.0.0 0123456789abcdef0123456789abcdef01234567');
    assert.deepEqual(r.blocking, []);
    assert.match(r.lines.join('\n'), /could not find 0123456789ab/);
  });

  it('counts the commits since the last tag from the commit being tagged', () => {
    const run = (args) => execFileSync('git', args, { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const facts = gitFacts(run, { command: `git tag v1.0.0 ${newest}` });
    assert.equal(facts.lastTag, 'v0.0.1');
    assert.deepEqual(facts.commits.map((c) => c.subject), ['three']);
  });

  it('the hook hands the command to the check', async () => {
    const r = await runReleaseCheck({ cwd: work, command: `git tag v1.0.0 ${newest}`, fetchJson: async () => { throw new Error('no network'); } });
    assert.deepEqual(r.blocking, []);
  });

  it('without a command (the check run by hand) it is about the branch, as before', () => {
    const r = check(undefined);
    assert.equal(r.blocking.length, 1);
    assert.match(r.blocking[0], /Branch main is 2 commit\(s\) behind/);
  });
});
