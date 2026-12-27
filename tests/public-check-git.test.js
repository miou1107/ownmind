/**
 * What a push would put on the public repository, read out of git (v1.33.26).
 *
 * Real repositories, real git: whether a merge, a rename or a user's own settings change what is
 * read is a question about git, not about this code.
 */
import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  addressedTo, gitIn, newCommits, previousVersion, publicRemotes, pushPieces, pushedRefs, readCommit, readTagMessage, readTree, repositoryName,
} from '../hooks/lib/public-check-git.js';
import { tempDir } from './helpers/temp-dir.js';

const NAME = 'miou1107/ownmind';
const NOTHING = '0'.repeat(40);

/** A repository with helpers to write, commit and name commits. */
function repository() {
  const dir = tempDir('ownmind-public-git-');
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '-b', 'main');
  for (const [k, v] of [['user.name', 't'], ['user.email', 't@example.invalid'], ['commit.gpgsign', 'false'], ['tag.gpgsign', 'false'], ['core.autocrlf', 'false']]) git('config', k, v);
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  };
  const commit = (message, files = {}) => {
    for (const [name, text] of Object.entries(files)) write(name, text);
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  return { dir, git, write, commit, read: gitIn(dir) };
}
const inFiles = ({ lines }) => lines.filter((l) => !/^(?:commit|names of files) /.test(l.file)).map((l) => `${l.file}:${l.line} ${l.text}`);

describe('which repository', () => {
  it('is the one this package names', () => assert.equal(repositoryName(), NAME));

  it('not to know it is an error, never "another repository"', () => {
    const file = path.join(tempDir('ownmind-public-git-'), 'package.json');
    assert.throws(() => repositoryName(file), /ENOENT/);
    for (const text of ['{"half', '{}', '{"repository":"ownmind"}']) {
      fs.writeFileSync(file, text);
      assert.throws(() => repositoryName(file), text);
    }
    fs.writeFileSync(file, '{"repository":"https://github.com/acme/app"}');
    assert.equal(repositoryName(file), 'acme/app');
  });

  it('is told by owner and name, however the address is written', () => {
    for (const address of ['https://github.com/miou1107/ownmind', 'https://github.com/miou1107/ownmind.git', 'https://github.com/miou1107/ownmind/',
      'git@github.com:miou1107/ownmind.git', 'ssh://git@github.com/miou1107/ownmind', 'git@github-work:MIOU1107/OwnMind.git',
      `https://${'x-token'}@github.com/miou1107/ownmind.git`, '/tmp/x/miou1107/ownmind.git', 'C:/tmp/miou1107/ownmind.git']) {
      assert.equal(addressedTo(address, NAME), true, address);
    }
    for (const address of ['https://github.com/alice/ownmind.git', 'git@git.example.com:team/ownmind.git', 'https://github.com/miou1107/ownmind-notes',
      'https://github.com/xmiou1107/ownmind', '/tmp/remote.git', 'ownmind', '', undefined]) {
      assert.equal(addressedTo(address, NAME), false, String(address));
    }
  });

  it('its remotes are found by address, not by what they are called', () => {
    const r = repository();
    r.git('remote', 'add', 'origin', 'https://github.com/alice/ownmind.git');
    r.git('remote', 'add', 'upstream', 'git@github.com:miou1107/ownmind.git');
    assert.deepEqual(publicRemotes(r.read, NAME), ['upstream']);
  });
});

describe('what git hands a pre-push hook', () => {
  const sha = 'a'.repeat(40);
  it('names, objects, and what the other side has', () => {
    const refs = pushedRefs(`refs/heads/x ${sha} refs/heads/y ${NOTHING}\nHEAD ${sha} refs/tags/v1.2.3 ${'b'.repeat(40)}\n`);
    assert.deepEqual(refs, [
      { ref: 'refs/heads/y', name: 'y', sha, had: null },
      { ref: 'refs/tags/v1.2.3', name: 'v1.2.3', sha, had: 'b'.repeat(40) },
    ]);
  });
  it('taking a branch away sends nothing', () => {
    assert.deepEqual(pushedRefs(`(delete) ${NOTHING} refs/heads/y ${sha}\n`), []);
    assert.deepEqual(pushedRefs(''), []);
  });
  it('the name of what is pushed may have spaces in it, and a line that cannot be read is an error', () => {
    const sha = 'a'.repeat(40);
    assert.deepEqual(pushedRefs(`main@{1 day ago} ${sha} refs/heads/x ${NOTHING}\n`).map((r) => [r.name, r.sha]), [['x', sha]]);
    for (const line of ['main', `main ${sha} refs/heads/x`, `main ${sha.slice(9)} refs/heads/x ${NOTHING}`]) assert.throws(() => pushedRefs(`${line}\n`), /could not be read/, line);
  });
});

describe('which commits are new to the public repository', () => {
  let r, first, second, third;
  before(() => {
    r = repository();
    r.git('remote', 'add', 'origin', 'https://github.com/miou1107/ownmind.git');
    r.git('remote', 'add', 'mine', 'https://github.com/alice/ownmind.git');
    [first, second, third] = ['one', 'two', 'three'].map((m) => r.commit(m, { [`${m}.txt`]: m }));
    r.git('update-ref', 'refs/remotes/origin/main', first);
    r.git('update-ref', 'refs/remotes/mine/main', third);
  });
  const refs = (sha, had = null) => [{ ref: 'refs/heads/x', name: 'x', sha, had }];

  it('those not on it yet, oldest first; what a fork has is new here all the same', () => {
    assert.deepEqual(newCommits(r.read, refs(third), ['origin']), [second, third]);
  });
  it('what the other side says it has counts too, also when this copy does not know it', () => {
    assert.deepEqual(newCommits(r.read, refs(third, second), ['origin']), [third]);
    assert.deepEqual(newCommits(r.read, refs(third, 'c'.repeat(40)), ['origin']), [second, third]);
  });
  it('all of them when nothing is known about the public repository', () => {
    assert.deepEqual(newCommits(r.read, refs(third), []), [first, second, third]);
  });
  it('a commit in two refs is read once, and a tag leads to its commit', () => {
    r.git('tag', '-a', 'v0.1.0', '-m', 'first', third);
    const tag = { ref: 'refs/tags/v0.1.0', name: 'v0.1.0', sha: r.git('rev-parse', 'refs/tags/v0.1.0'), had: null };
    assert.deepEqual(newCommits(r.read, [...refs(third), tag], ['origin']), [second, third]);
  });
});

describe('what a commit adds', () => {
  it('its message under a name of its own, its lines with file and number, the names of new files', () => {
    const r = repository();
    r.commit('base', { 'a.txt': '1\n2\n3\n' });
    const sha = r.commit('subject\n\nbody line', { 'a.txt': '1\nnew\n2\n3\nend\n', 'docs/n e w.md': 'hello\n' });
    const { lines, problems } = readCommit(r.read, sha);
    assert.deepEqual(lines.map((l) => `${l.file}:${l.line} ${l.text}`), [
      `commit ${sha.slice(0, 7)} (message):1 subject`, `commit ${sha.slice(0, 7)} (message):3 body line`,
      `commit ${sha.slice(0, 7)} (names of new files):1 docs/n e w.md`, 'a.txt:2 new', 'a.txt:5 end', 'docs/n e w.md:1 hello',
    ]);
    assert.ok(lines.every((l) => l.commit === sha.slice(0, 7)), 'and which commit it is from');
    assert.deepEqual(problems, []);
  });

  it('the first commit of all, and names git would put in quotes', () => {
    const r = repository();
    const sha = r.commit('first', { '\u65b0\u6a94.md': 'x\n' });
    const read = readCommit(r.read, sha);
    assert.deepEqual(read.lines.map((l) => l.text), ['first', '\u65b0\u6a94.md', 'x']);
    assert.deepEqual(inFiles(read), ['\u65b0\u6a94.md:1 x']);
  });

  it('a renamed file: the new name and the changed line, not all of it', () => {
    const r = repository();
    const body = Array.from({ length: 30 }, (_, i) => `line ${i}`);
    r.commit('base', { 'old.txt': `${body.join('\n')}\n` });
    fs.rmSync(path.join(r.dir, 'old.txt'));
    body[4] = 'changed';
    const read = readCommit(r.read, r.commit('move', { 'new.txt': `${body.join('\n')}\n` }));
    assert.deepEqual(read.lines.map((l) => l.text), ['move', 'new.txt', 'changed']);
    assert.deepEqual(inFiles(read), ['new.txt:5 changed']);
  });

  it('a merge: only what stands in neither side', () => {
    const r = repository();
    r.commit('base', { 'a.txt': 'a\n' });
    r.git('switch', '-q', '-c', 'side');
    r.commit('side', { 'side.txt': 'from the side\n' });
    r.git('switch', '-q', 'main');
    r.commit('main', { 'main.txt': 'from main\n' });
    r.git('merge', '-q', '--no-commit', 'side');
    r.write('a.txt', 'a\nput in while merging\n');
    const merge = r.commit('merged');
    assert.equal(r.git('rev-list', '--parents', '-n', '1', merge).split(' ').length, 3, 'it is a merge');
    assert.deepEqual(inFiles(readCommit(r.read, merge)), ['a.txt:2 put in while merging']);
  });

  it('a file that is not text is named, new or changed, and known by its content; a new mode is nothing', () => {
    const r = repository();
    const picture = Buffer.from([0x89, 0x50, 0, 1, 2, 3]);
    r.commit('base', { 'old.png': picture, 'run.sh': 'x\n' });
    r.git('update-index', '--chmod=+x', 'run.sh');
    r.git('mv', 'old.png', 'moved.png');
    r.git('commit', '-q', '-m', 'mode and name');
    assert.deepEqual(readCommit(r.read, r.git('rev-parse', 'HEAD')).problems, []);
    const { problems } = readCommit(r.read, r.commit('new', { 'b.png': Buffer.concat([picture, Buffer.from([0, 9])]) }));
    assert.deepEqual(problems, [{ kind: 'not_text', value: r.git('rev-parse', 'HEAD:b.png'), file: 'b.png', line: 0, commit: r.git('rev-parse', 'HEAD').slice(0, 7) }]);
  });

  it('text in an encoding that cannot be read is said to be unreadable', () => {
    const r = repository();
    const sha = r.commit('x', { 'big5.txt': Buffer.from([0xa4, 0xa4, 0xa4, 0xe5, 0x0a]) });
    assert.deepEqual(readCommit(r.read, sha).problems.map((p) => [p.kind, p.file, p.line]), [['unreadable', 'big5.txt', 1]]);
  });

  it('settings of the person pushing change nothing', () => {
    const r = repository();
    r.commit('base', { 'a.txt': 'a\n' });
    for (const [k, v] of [['diff.external', 'false'], ['diff.noprefix', 'true'], ['color.ui', 'always'], ['diff.renames', 'false'], ['diff.context', '9'], ['log.showSignature', 'true']]) r.git('config', k, v);
    assert.deepEqual(inFiles(readCommit(r.read, r.commit('b', { 'a.txt': 'a\nb\n' }))), ['a.txt:2 b']);
  });

  it('when git counts more lines than could be read, that is no pass', () => {
    const r = repository();
    const sha = r.commit('b', { 'a.txt': 'one\ntwo\n' });
    const loses = (args, opts) => { const out = r.read(args, opts); return args.includes('-U0') ? out.replace('+two\n', '') : out; };
    assert.deepEqual(readCommit(loses, sha).problems.map((p) => p.kind), ['unreadable']);
  });

  it('knows which of its lines were public before: taken away in one place, put in another', () => {
    const r = repository();
    r.commit('base', { 'a.txt': 'moved line\nstays\n' });
    const { gone } = readCommit(r.read, r.commit('move', { 'a.txt': 'stays\n', 'b.txt': 'moved line\nnew\n' }));
    assert.deepEqual([...gone], ['moved line']);
  });
});

describe('a tag', () => {
  it('has a message when it is annotated', () => {
    const r = repository();
    r.commit('x', { 'a.txt': 'x\n' });
    r.git('tag', '-a', 'v1.0.0', '-m', 'release\n\nnotes');
    r.git('tag', 'v1.0.1');
    const message = (name) => readTagMessage(r.read, { ref: `refs/tags/${name}`, name, sha: r.git('rev-parse', `refs/tags/${name}`) });
    assert.deepEqual(message('v1.0.0'), [{ file: 'tag v1.0.0 (message)', line: 1, text: 'release' }, { file: 'tag v1.0.0 (message)', line: 3, text: 'notes' }]);
    assert.deepEqual(message('v1.0.1'), []);
  });

  it('knows the version before it', () => {
    const r = repository();
    r.commit('1', { 'a.txt': '1\n' }); r.git('tag', 'v1.0.0'); r.git('tag', 'notes-1');
    r.commit('2', { 'a.txt': '2\n' }); r.git('tag', 'v1.0.1');
    assert.equal(previousVersion(r.read, r.git('rev-parse', 'v1.0.1'), 'v1.0.1'), 'v1.0.0');
    assert.equal(previousVersion(r.read, r.git('rev-parse', 'v1.0.0'), 'v1.0.0'), null);
  });
});

describe('a whole tree', () => {
  it('every line of every text file, whatever the folder holds just now', () => {
    const r = repository();
    const sha = r.commit('x', { 'a.txt': 'one\ntwo', 'd/\u65b0.md': 'three\n', 'p.png': Buffer.from([1, 0, 2]), 'empty.txt': '' });
    r.write('a.txt', 'not committed\n');
    assert.deepEqual(inFiles(readTree(r.read, sha)),
      ['a.txt:1 one', 'a.txt:2 two', 'd/\u65b0.md:1 three']);
  });
  it('the names of its files are text too', () => {
    const r = repository();
    const sha = r.commit('x', { 'a.txt': '', 'p.png': Buffer.from([1, 0, 2]) });
    assert.deepEqual(readTree(r.read, sha).lines.map((l) => l.text), ['a.txt', 'p.png']);
  });
});

describe('a push, as pieces', () => {
  const told = (pieces) => pieces.map((p) => ({ texts: p.lines.map((l) => l.text), ...(p.compare === false && { compare: false }), ...(p.read === false && { read: false }) }));
  function published() {
    const r = repository();
    r.git('remote', 'add', 'origin', 'https://github.com/miou1107/ownmind.git');
    r.commit('one', { 'a.txt': 'a\n' }); r.git('tag', 'v1.0.0');
    r.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    return r;
  }

  it('a branch: its new commits and its name', () => {
    const r = published();
    const sha = r.commit('two', { 'b.txt': 'b\n' });
    assert.deepEqual(told(pushPieces(r.read, [{ ref: 'refs/heads/feat/x', name: 'feat/x', sha, had: null }], NAME)),
      [{ texts: ['two', 'b.txt', 'b'] }, { texts: ['feat/x'] }]);
  });

  it('a version: all of it by comparison, and what came in since the last one to be read', () => {
    const r = published();
    r.commit('merged on GitHub', { 'c.txt': 'c\n' });
    r.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const sha = r.commit('version', { 'a.txt': 'a\nb\n' });
    r.git('tag', 'v1.0.1');
    const [fresh, names, tree, merged, ...more] = told(pushPieces(r.read, [{ ref: 'refs/tags/v1.0.1', name: 'v1.0.1', sha, had: null }], NAME));
    assert.deepEqual(fresh, { texts: ['version', 'b'] });
    assert.deepEqual(names, { texts: ['v1.0.1'] });
    assert.deepEqual(tree, { texts: ['a.txt', 'c.txt', 'a', 'b', 'c'], read: false });
    assert.deepEqual(merged, { texts: ['merged on GitHub', 'c.txt', 'c'], compare: false });
    assert.equal(more.length, 0);
  });

  it('a tag that is no version, and the first version of all, bring no history along', () => {
    const r = published();
    const at = r.git('rev-parse', 'HEAD');
    assert.equal(pushPieces(r.read, [{ ref: 'refs/tags/notes', name: 'notes', sha: at, had: null }], NAME).length, 1);
    assert.equal(pushPieces(r.read, [{ ref: 'refs/tags/v1.0.0', name: 'v1.0.0', sha: at, had: null }], NAME).length, 2);
  });
});
