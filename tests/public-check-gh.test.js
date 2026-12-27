/**
 * What a command line would post to the public repository with `gh` (v1.33.26).
 *
 * Read before it runs, so every case here is a line as somebody types it. Three answers: nothing goes
 * there (null), this text goes there (pieces), or it cannot be known yet (refused, with what to do).
 */
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { skipsTheCheck, whatGhPosts } from '../hooks/lib/public-check-gh.js';
import { tempDir } from './helpers/temp-dir.js';

const NAME = 'miou1107/ownmind';
/** Written like in a shell, also on Windows: there a backslash in a command is not part of a path. */
const root = tempDir('ownmind-public-gh-').replaceAll('\\', '/');
function folder(name, remotes) {
  const dir = `${root}/${name}`;
  fs.mkdirSync(dir);
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  for (const [remote, address] of Object.entries(remotes)) git('remote', 'add', remote, address);
  fs.writeFileSync(path.join(dir, 'x.md'), 'first\n\nthird\n');
  return dir;
}
/** The public repository, on this disk: whether a tag is there is asked for. */
const published = `${root}/miou1107/ownmind.git`;
execFileSync('git', ['init', '-q', '--bare', published]);
const here = folder('here', { origin: published, fork: 'https://github.com/alice/ownmind.git' });
const elsewhere = folder('elsewhere', { origin: 'git@github.com:acme/app.git' });
after(() => fs.rmSync(root, { recursive: true, force: true }));

const posts = (command, cwd = here, env = {}) => whatGhPosts({ command, cwd, name: NAME, env });
const textsOf = (command, ...where) => {
  const r = posts(command, ...where);
  assert.ok(r?.pieces, `nothing to check in: ${command} (${r?.refused ?? r})`);
  return r.pieces.flatMap((p) => p.lines.map((l) => l.text));
};

describe('where it goes', () => {
  for (const line of [
    'gh pr comment 5 -b x',
    'gh pr comment 5 --body=x',
    '/opt/homebrew/bin/gh pr comment 5 -b x',
    '"/c/Program Files/GitHub CLI/gh.exe" pr comment 5 -b x',
    'timeout 30 gh pr comment 5 -b x',
    'if true; then gh pr comment 5 -b x; fi',
    'for n in 1 2; do gh issue comment $n -b x; done',
    'out=$(gh pr comment 5 -b x)',
    'echo "$(gh pr comment 5 -b x)"',
    "bash -c 'gh pr comment 5 -b x'",
    'git status; gh pr comment 5 -b x 2>&1 | tail -1',
    '(gh pr comment 5 -b x )',
    '{ gh pr comment 5 -b x; }',
    '((gh pr comment 5 -b x); true)',
    `cd ${elsewhere} && cd ${here} && gh pr comment 5 -b x`,
    'cd "$SOMEWHERE" && gh pr comment 5 -b x',
    `(cd ${elsewhere} && git status) && gh pr comment 5 -b x`,
    `(cd ${elsewhere}; (cd ..) ); gh pr comment 5 -b x`,
    `(cd ${elsewhere} && echo "$(git rev-parse HEAD)"); gh pr comment 5 -b x`,
    `(cd ${elsewhere} && git log -1 --format="%h (%s)"); gh pr comment 5 -b x`,
    `(cd ${elsewhere} && ls)>/dev/null; gh pr comment 5 -b x`,
    `(cd ${elsewhere} && find . \\( -name a \\))&& gh pr comment 5 -b x`,
    `# (it's not run\n(cd ${elsewhere}); gh pr comment 5 -b x`,
    `pushd ${elsewhere} && ls && popd && gh pr comment 5 -b x`,
    'git worktree add ../new -b f && cd ../new && gh pr comment 5 -b x',
  ]) it(`here: ${line.replaceAll(root, '…')}`, () => assert.deepEqual(textsOf(line), ['x']));

  for (const line of [
    'gh pr comment 5 -R miou1107/ownmind -b x',
    'gh pr comment 5 -b x --repo=https://github.com/Miou1107/OwnMind.git',
    'gh pr comment 5 -Rgithub.com/miou1107/ownmind -b x',
    'gh pr comment https://github.com/miou1107/ownmind/pull/5 -b x',
    'GH_REPO=miou1107/ownmind gh pr comment 5 -b x',
    'export GH_REPO=miou1107/ownmind; gh pr comment 5 -b x',
    'R=miou1107/ownmind; GH_REPO="$R" gh pr comment 5 -b x',
    `(cd ${here} && gh pr comment 5 -b x)`,
    'R=miou1107/ownmind; gh pr comment 5 -R $R -b x',
    'R=$(cat name.txt) # miou1107/ownmind\ngh pr comment 5 -R "$R" -b x',
    'cd ../here && gh pr comment 5 -b x',
    'gh repo edit miou1107/ownmind -d x',
    `cd ${here} && gh pr comment 5 -b x`,
    `cd -- ${here} && gh pr comment 5 -b x`,
    `pushd ${here} && gh pr comment 5 -b x`,
    'gh repo clone miou1107/ownmind copy && cd copy && gh pr comment 5 -b x',
  ]) it(`here, from another folder: ${line.replaceAll(root, '…')}`, () => assert.deepEqual(textsOf(line, elsewhere), ['x']));
  it('here, by the environment', () => assert.deepEqual(textsOf('gh pr comment 5 -b x', elsewhere, { GH_REPO: NAME }), ['x']));

  for (const [line, cwd] of [
    ['gh pr comment 5 -b x', elsewhere],
    ['gh pr comment 5 -b x', root],
    ['gh pr comment 5 -R acme/app -b x', here],
    ['gh pr comment 5 -R miou1107/ownmind-notes -b x', here],
    ['gh pr comment https://github.com/acme/app/pull/5 -b x', here],
    ['gh pr create -t "like miou1107/ownmind" -b x', elsewhere],
    [`cd ${elsewhere} && gh pr comment 5 -b x`, here],
    [`(cd ${here} && git status); gh pr comment 5 -b x`, elsewhere],
    [`(cd ${here} && echo "$(git status)"); gh pr comment 5 -b x`, elsewhere],
    [`pushd ${here} && popd && gh pr comment 5 -b x`, elsewhere],
    ['git worktree add ../new && cd ../new && gh pr comment 5 -b x', elsewhere],
    ['gh repo create new -d x', here],
    ['gh api repos/acme/app/issues -f title=x', here],
    ['gh api repos/{owner}/{repo}/issues -f title=x', elsewhere],
    ['gh api user/repos -f name=x', here],
    ['gh gist create x.md', here],
    ['gh repo create acme/new -d x', here],
  ]) it(`elsewhere: ${line.replaceAll(root, '…')} in ${path.basename(cwd)}`, () => assert.equal(posts(line, cwd), null));
});

describe('nothing to look at', () => {
  for (const line of [
    'gh pr view 5', 'gh pr list --search "two words"', 'gh pr checks 5 --watch', 'gh pr diff 5', 'gh issue list -l bug',
    'gh pr merge 5 --merge --match-head-commit 80bc8351e09cdf7e34d9f0557adc2bf3cebd4b5d', 'gh pr ready 5', 'gh pr checkout 5 -b mine',
    'gh pr edit 5 --add-label bug --add-reviewer octocat', 'gh pr edit 5 --add-project "Next up" -m v1.33', 'gh issue close 5', 'gh release view v1.0.0', 'gh release download v1.0.0 -p "*.tgz"',
    'gh run rerun 51802220035 --failed', 'gh auth status', 'gh repo view', 'gh repo clone miou1107/ownmind copy',
    'gh api repos/miou1107/ownmind/pulls/5 --jq .title', 'gh api -X GET repos/miou1107/ownmind/pulls -f state=open', 'gh api -X DELETE repos/miou1107/ownmind/issues/comments/7',
    'gh pr list -q .[].number | xargs -I{} gh pr close {}', 'cat list.txt | xargs -n1 gh issue edit --add-label old', 'gh api graphql -f query="query { repository(owner: \\"$OWNER\\", name: \\"x\\") { id } }"',
    "gh api graphql -f query='query { viewer { login } }'", "gh api graphql -F n=5 -f query='query($n: Int!) { viewer { login } }'",
    'echo "gh pr create -b x"', 'git commit -m "how gh pr create works"', 'grep -rn "gh pr comment" docs', 'ls',
  ]) it(line, () => assert.equal(posts(line), null));
});

describe('the text', () => {
  it('title and body, however they are given', () => {
    assert.deepEqual(textsOf('gh pr create -t "a title" --body \'one\ntwo\' --base main'), ['a title', 'one', 'two']);
    assert.deepEqual(textsOf('gh pr create -t"a title" -b=x --draft'), ['a title', 'x']);
    assert.deepEqual(textsOf('gh pr close 5 --comment "not needed"'), ['not needed']);
    assert.deepEqual(textsOf('gh pr merge 5 --squash --subject "a subject"'), ['a subject']);
    assert.deepEqual(textsOf('gh release edit v1.0.0 -n "some notes"'), ['some notes']);
    assert.deepEqual(textsOf('gh repo edit --description "what it is"'), ['what it is']);
    assert.deepEqual(textsOf('gh repo edit --description "what it is" --add-topic notes'), ['what it is', 'notes']);
    assert.deepEqual(textsOf('gh repo edit --description "what it is" --remove-topic notes'), ['what it is', 'notes']);
    assert.deepEqual(textsOf('gh pr comment 5 -b "one (two) \'three (four"'), ["one (two) 'three (four"], 'as it is written, brackets and all');
    assert.deepEqual(textsOf('gh label create odd -d "what it is"'), ['what it is', 'odd']);
  });

  it('not who and which: a login, a label, a milestone, a project', () => {
    assert.deepEqual(textsOf('gh pr create -t x -b y -r octocat -a hubot -l bug -m v1.33 -p "Next up" --project Later'), ['x', 'y']);
    assert.deepEqual(textsOf('gh issue create -a hubot -l bug -t x'), ['x']);
  });

  it('the same letters mean something else to another command, and hide nothing there', () => {
    assert.deepEqual(textsOf('gh pr merge 5 -m -F x.md'), ['first', 'third']);
    assert.deepEqual(textsOf('gh pr review 5 -r -F x.md'), ['first', 'third']);
    assert.deepEqual(textsOf('gh pr review 5 -a -b x'), ['x']);
  });

  it('says which part of the command, and the line in it', () => {
    const [piece] = posts('gh pr create --title a --body "one\n\ntwo"').pieces;
    assert.deepEqual(piece.lines, [
      { file: 'gh pr create --title', line: 1, text: 'a' }, { file: 'gh pr create --body', line: 1, text: 'one' }, { file: 'gh pr create --body', line: 3, text: 'two' },
    ]);
  });

  const DOC = "<<'EOF'\n## What\nit's $5 `now`\nEOF";
  for (const line of [
    `gh pr create --body "$(cat ${DOC}\n)"`,
    `gh pr create -F - ${DOC}`,
    `cat > new.md ${DOC}\ngh pr create --body-file new.md`,
    `cat ${DOC.replace("'EOF'", "'EOF' > new.md")}\ngh pr create -F new.md`,
    `gh pr create -F - ${DOC.replace("'EOF'", '\\EOF')}`,
    `gh pr create -F - <<-"EOF"\n## What\nit's $5 \`now\`\n\tEOF`,
  ]) it(`a here-document: ${line.split('\n')[0]}`, () => assert.deepEqual(textsOf(line), ['## What', "it's $5 `now`"]));

  for (const line of [
    'gh pr comment 5 --body-file x.md', 'gh pr comment 5 -F x.md', 'gh pr comment 5 -Fx.md', `gh pr comment 5 --body-file=${here}/x.md`,
    '(gh pr comment 5 -F x.md)', 'gh pr comment 5 -F - < x.md', 'gh pr comment 5 -F - <x.md', 'gh pr comment 5 -b "$(cat x.md)"', 'gh pr comment 5 -b "$(< x.md)"', "gh pr comment 5 -b \"$(cat 'x.md')\"",
    'F=x.md; gh pr comment 5 -F $F', 'F=x; gh pr comment 5 -F "${F}.md"', 'cd ../elsewhere && gh pr comment 5 -R miou1107/ownmind -F ../here/x.md',
    'gh release create v1.0.0 --notes-file x.md',
  ]) it(`a file: ${line.replaceAll(root, '…')}`, () => {
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.hooksPath=/nonexistent', 'commit', '-q', '--allow-empty', '-m', 'x'], { cwd: here });
    execFileSync('git', ['-c', 'tag.gpgsign=false', 'tag', '-f', 'v1.0.0'], { cwd: here, stdio: 'pipe' });
    execFileSync('git', ['-c', 'core.hooksPath=/nonexistent', 'push', '-q', '-f', 'origin', 'v1.0.0'], { cwd: here, stdio: 'pipe' });
    assert.deepEqual(textsOf(line), ['first', 'third']);
  });
  it('a file goes by its name and line', () => {
    assert.deepEqual(posts('gh pr comment 5 -F x.md').pieces[0].lines[1], { file: 'x.md', line: 3, text: 'third' });
  });
  it('a file in the home folder', () => {
    fs.mkdirSync(path.join(root, 'home'));
    fs.writeFileSync(path.join(root, 'home', 'y.md'), 'mine\n');
    for (const at of ['~/y.md', '$HOME/y.md']) assert.deepEqual(textsOf(`gh pr comment 5 -F ${at}`, here, { HOME: path.join(root, 'home') }), ['mine'], at);
  });
  it('a variable set on the same line', () => assert.deepEqual(textsOf('T="a title"; gh pr create -t "$T, more" -b x'), ['a title, more', 'x']));

  it('gh api: fields, files, JSON with everything escaped', () => {
    const api = 'gh api repos/miou1107/ownmind/issues/5/comments';
    assert.deepEqual(textsOf(`${api} -f body="one two"`), ['body=one two']);
    assert.deepEqual(textsOf(`${api} -X PATCH --field body=@x.md`), ['first', 'third']);
    assert.deepEqual(textsOf(`${api} --raw-field body=@x.md`), ['body=@x.md']);
    fs.writeFileSync(path.join(here, 'in.json'), '{"body":"Gr\\u00fc\\u00dfe\\nzwei","labels":["a"],"n":1}');
    assert.deepEqual(textsOf(`${api} --input in.json`), ['Gr\u00fc\u00dfe', 'zwei', 'a']);
    assert.deepEqual(textsOf(`gh api repos/{owner}/{repo}/issues -f title=x`), ['title=x']);
    assert.deepEqual(textsOf("gh api graphql -f query='mutation { addComment(input: {body: \"x\"}) { id } }'").length, 1);
  });

  it('a change sent to graphql from a file is no question', () => {
    fs.writeFileSync(path.join(here, 'q.graphql'), 'mutation { x }\n');
    assert.deepEqual(textsOf('gh api graphql -F query=@q.graphql -f body=x'), ['mutation { x }', 'body=x']);
  });

  it('what a release carries: text is read, anything else is for a person to look at', () => {
    fs.writeFileSync(path.join(here, 'pack.bin'), Buffer.from([1, 0, 2]));
    const { pieces } = posts('gh release upload v1.0.0 pack.bin x.md#Notes');
    assert.deepEqual(pieces.flatMap((p) => p.lines.map((l) => l.text)), ['pack.bin', 'x.md#Notes', 'first', 'third']);
    assert.deepEqual(pieces.flatMap((p) => p.problems ?? []).map(({ kind, file }) => [kind, file]), [['not_text', 'pack.bin']]);
  });

  it('short words are compared, only prose and files are given to the AI', () => {
    const read = (line) => posts(line).pieces.map((p) => p.read !== false);
    assert.deepEqual(read('gh label create odd'), [false]);
    assert.deepEqual(read('gh pr comment 5 -b "two words"'), [true]);
    assert.deepEqual(read('gh pr comment 5 -F x.md'), [true]);
  });

  it('a here-document by the name the shell gives it, and a category that is no file', () => {
    assert.deepEqual(textsOf("gh pr comment 5 --body-file /dev/stdin <<'EOF'\nfirst\nthird\nEOF"), ['first', 'third']);
    assert.match(posts('cat x.md | gh pr comment 5 -F /dev/stdin').refused, /its input/);
    execFileSync('git', ['push', '-q', 'origin', 'v1.0.0'], { cwd: here, stdio: 'pipe' });
    assert.deepEqual(textsOf('gh release create v1.0.0 --discussion-category General -n x'), ['x']);
  });

  it('a variable set between brackets is not known outside', () => assert.deepEqual(textsOf('T=x; (T=y; true); gh pr comment 5 -b "$T"'), ['x']));

  it('two posts on one line are both looked at', () => assert.deepEqual(textsOf('gh pr comment 5 -b x && gh issue create -t y -b z'), ['x', 'y', 'z']));
});

describe('text that is not settled yet', () => {
  for (const [line, advice] of [
    ['gh pr comment 5 -b "$BODY"', /file/],
    ['gh pr comment 5 --body="$(git log -1)"', /file/],
    ['gh pr comment 5 -b "`git log -1`"', /file/],
    ["gh pr comment 5 -b $'one\\ntwo'", /file/],
    ['gh pr comment 5 -F "$F"', /file/],
    ['echo x | gh pr comment 5 -F -', /file/],
    ['gh pr comment 5 -F -', /file/],
    ['cat list.txt | xargs -n1 gh pr comment 5 -b', /file/],
    ['cat list.txt | xargs -n1 gh pr close 5 -c', /file/],
    ['cat list.txt | xargs -I{} gh pr close 5 -c "see {}"', /file/],
    ['cat list.txt | xargs -I{} gh issue create -t {}', /file/],
    ['gh api graphql -f query="mutation { addComment(input: {body: \\"$B\\"}) { id } }"', /file/],
    ['gh api graphql -f query="$Q"', /file/],
    ['gh pr comment 5 -F /dev/null', /cannot be read/],
    ['gh pr comment 5 -F none.md', /none\.md/],
    ['python3 make.py > x.md && gh pr comment 5 -F x.md', /x\.md/],
    ['python3 make.py && gh pr comment 5 -F x.md', /x\.md/],
    ['sed -i s/a/b/ x.md; gh pr comment 5 -F x.md', /x\.md/],
    ['cp other.md x.md; gh pr comment 5 -F x.md', /x\.md/],
    ['git checkout other && gh pr comment 5 -F x.md', /x\.md/],
    ['gh pr checkout 7 && gh pr comment 5 -F x.md', /x\.md/],
    ['cp ../elsewhere/x.md . && gh pr comment 5 -F x.md', /x\.md/],
    ['gh pr view 5 --json body --jq .body > x.md; gh pr edit 6 -F x.md', /x\.md/],
    ["cat > new.md <<'EOF'\nasked\nEOF\ncat >> new.md <<'EOF'\nmore\nEOF\ngh pr comment 5 -F new.md", /new\.md/],
    ['gh pr comment 5 -F - <<EOF\ncosts $5\nEOF', /'EOF'/],
    ['gh release create v9.9.9 -n x', /v9\.9\.9/],
    ['gh release create --generate-notes', /tag/],
    ['gh release create "$TAG" --generate-notes', /\$TAG/],
    ['cd "$SOMEWHERE" && gh release create v9.9.9 --generate-notes', /v9\.9\.9/],
    ['gh release upload v1.0.0 *.tgz', /one by one/],
  ]) it(line.split('\n')[0], () => assert.match(posts(line)?.refused ?? '(not refused)', advice));

  it('a version whose tag is only on this computer has not been looked at', () => {
    execFileSync('git', ['-c', 'tag.gpgsign=false', 'tag', '-f', 'v9.9.8', 'v1.0.0'], { cwd: here, stdio: 'pipe' });
    assert.match(posts('gh release create v9.9.8 -n x').refused, /v9\.9\.8 is not known to be on the public repository/);
  });

  for (const line of [
    'git push -u origin feat/x && gh pr comment 5 -F x.md',
    'git add -A && git commit -q -m "a change" && gh pr comment 5 -F x.md',
    'gh pr view 5 > out.txt; gh pr comment 5 -F x.md',
    'cat x.md; sed -n 1,2p x.md; gh pr comment 5 -F x.md',
    `mkdir -p ${here} && cp x.md copy.md && gh pr comment 5 -F x.md`,
    'gh pr comment 5 -F x.md; python3 later.py',
    'gh pr comment 5 -F - <<EOF\nfirst\nthird\nEOF',
  ]) it(`settled: ${line.split('\n')[0]}`, () => assert.deepEqual(textsOf(line), ['first', 'third']));
});

describe('a push that would go around the check', () => {
  const skips = (command, cwd = here) => skipsTheCheck({ command, cwd, name: NAME, env: {} });
  for (const line of [
    'git push --no-verify', 'git push origin main --no-verify', 'git push --no-verify https://github.com/miou1107/ownmind main', 'git add . && git push --no-verify -u origin x',
    'git -c core.hooksPath=/dev/null push', 'git -c core.hookspath= push origin main', `cd ${here}; git push --no-verify`,
    `(cd ${elsewhere} && git log -1 --format="%h (%s)"); git push --no-verify`,
  ]) it(`is seen: ${line.replaceAll(root, '…')}`, () => assert.equal(skips(line), true));
  it('is seen from another folder', () => assert.equal(skips(`git -C ${here} push --no-verify`, elsewhere), true));

  for (const line of ['git push', 'git push -n origin main', 'git push --no-verify fork main', 'git commit --no-verify -m x', 'echo "git push --no-verify"', 'git -c user.name=x push']) {
    it(`is not one: ${line}`, () => assert.equal(skips(line), false));
  }
  it('is none of our business elsewhere', () => {
    assert.equal(skips('git push --no-verify', elsewhere), false);
    assert.equal(skips('git push --no-verify', root), false);
  });
});
