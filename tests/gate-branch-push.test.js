/**
 * The title of a pull request releases nothing.
 *
 * Between 2026-12-13 and 2026-12-25 the release gate stopped four ordinary branch pushes on one
 * machine. Each of them opened a pull request on the same line, with the version in its title, and
 * the pattern that looks for `git push … v1.2.0` ran on past the `&&` and found it there.
 *
 * A rule still reads the whole line, as it always did. What it no longer does is join one command
 * to the words another command was given for people to read. Both directions are pinned: those
 * pushes go through, and everything the gate asked about before is still asked about, however the
 * line around it is written.
 */

import { strict as assert } from 'assert';
import { test } from 'node:test';
import { matchGuards } from '../hooks/lib/action-gate.js';

/** The shape of a real "ask me before every release" rule. */
const RELEASE_GUARD = {
  id: 920,
  kind: 'action',
  triggers: ['deploy'],
  applies_pattern: '(ssh\\b|DOCKER_HOST=|--context\\s)[\\s\\S]*docker\\s+(compose\\s+)?build'
    + '|git\\s+push\\b.*\\s(refs/tags/)?(v\\d|app-v|app-rc)|git\\s+push\\b.*--tags',
  checks: [],
  read_required: false,
  ask_first: true,
  ask_mode: 'verbal',
  rule_text: 'x',
  rules_hash: 'h',
};

const stopped = (command, guard = RELEASE_GUARD) => matchGuards(command, [guard]).length === 1;

const BRANCH_PUSHES = {
  'a pull request opened on the same line':
    'git push -u origin release/v1.2.0 2>&1 | tail -1 && gh pr create --base main --title "release: v1.2.0 notes"',
  'a version standing alone in the title':
    'git push -q -u origin chore/node && gh pr create --repo o/r --base main --head chore/node --title "chore: v1.2.0 upgrade"',
  'the title in single quotes, after a `;`':
    "git fetch -q origin && echo \"main moved: $(git rev-list --count release/v1.2.0..origin/main)\" && git push -u origin release/v1.2.0 2>&1 | grep -vE '^remote:\\s*$'; gh pr create -R o/r --base main --head release/v1.2.0 --assignee me --title 'release: v1.2.0 cards can say when' --body-file ../notes.md; echo \"create exit $?\"; gh pr view release/v1.2.0 -R o/r --json url",
  'from another folder':
    'cd ~/work/app && git push -q -u origin release/v1.2.0 && gh pr create --base main --title "release: v1.2.0 the panel scrolls again" --body-file /tmp/notes.md',
  'the version in the body':
    'git push -u origin fix && gh pr create --title fix --body "goes out with v1.2.0"',
  'a body that talks about a build on the server':
    'git push -u origin fix && ssh host uptime; gh pr create --title fix --body "then run docker compose build over there"',
  'commands on separate lines':
    'git push -u origin release/v1.2.0\ngh pr create --title "release: v1.2.0"',
  'an argument carried onto the next line':
    'git push -u origin \\\n  release/v1.2.0 && gh pr create --title "release: v1.2.0"',
};

for (const [what, command] of Object.entries(BRANCH_PUSHES)) {
  test(`a branch push goes through: ${what}`, () => {
    assert.equal(stopped(command), false);
  });
}

const RELEASES = {
  'the plain form': 'git push origin v1.2.0',
  'tagged and pushed on one line': 'git tag v1.2.0 0a1b2c3 && git push -q origin v1.2.0 && git ls-remote --tags origin v1.2.0',
  'after a branch push': 'git push -u origin release/v1.2.0 && git tag v1.2.0 && git push origin v1.2.0',
  'a branch and a tag in one push': 'git push origin main v1.2.0',
  'a redirect in the middle of the push': 'git push origin main 2>&1 v1.2.0',
  'the tag carried onto the next line': 'git push origin \\\n    v1.2.0',
  'tagged first, then pushed across two lines': 'git tag v1.2.0 && git push origin \\\n    v1.2.0',
  'every tag at once': 'git push -u origin main && git push --tags',
  'inside a quoted remote command': "ssh host 'cd app && git push origin v1.2.0'",
  'after a pull request was opened': 'git push -u origin fix && gh pr create --title "fix" && git push origin v1.2.0',
  'a release made on the same line': 'git push origin main && gh release create v1.2.0 --title "v1.2.0" --notes "x"',
  // The tag after a redirect the shell reads as one command, however it is spelled.
  'written over a file': 'git push origin >| /dev/null v1.2.0',
  'errors written over a file': 'git push origin 2>| err.log v1.2.0',
  'written over a file, no space': 'git push origin >|/dev/null v1.2.0',
  'the redirect before the remote': 'git push >| out.txt origin v1.2.0',
  'a file with a | in its name': 'git push origin 2>err\\|log v1.2.0',
  'a file with a ; in its name': 'git push origin 2>err\\;log v1.2.0',
  'a file with a & in its name': 'git push origin 2>err\\&log v1.2.0',
  'output into another command': 'git push origin > >(cat; true) v1.2.0',
  'errors into another command': 'git push origin 2> >(tee err.log; true) v1.2.0',
  'output into a pipe of its own': 'git push origin > >(cat | cat) v1.2.0',
  'input out of another command': 'git push origin < <(echo; echo) v1.2.0',
  // Words that only look like a title.
  'a push inside a title the shell works out': 'gh pr create --title "$(git push origin v1.2.0)"',
  'a title that is one escaped quote': 'gh pr create --title \\" ; git push origin v1.2.0 ; echo \\"',
  'a title with no value on its line': 'gh pr create --title\ngit push origin v1.2.0',
  'lines handed to another shell': 'git push -u origin fix && ssh host <<EOF\ngh pr create --title "x"\ngit push origin v1.2.0\nEOF',
};

for (const [what, command] of Object.entries(RELEASES)) {
  test(`a release is still stopped: ${what}`, () => {
    assert.equal(stopped(command), true);
  });
}

test('a build on the server is still stopped when the line also pushes a branch', () => {
  assert.equal(stopped('git push -u origin fix && ssh host "cd app && docker compose build --no-cache api"'), true);
  assert.equal(stopped('git push -u origin fix\nssh host <<EOF\ncd app\ndocker compose build --no-cache api\nEOF'), true);
  assert.equal(stopped('git push -u origin fix && gh pr create --title "fix" && ssh host "docker compose build api"'), true);
});

test('a push whose target only the shell knows is judged on the whole line, as before', () => {
  assert.equal(stopped('git push origin "$REF" && git ls-remote --tags origin v1.2.0'), true);
});

test('a rule that reads from one command into the next still does', () => {
  const forced = { ...RELEASE_GUARD, applies_pattern: '^git\\s+push\\b.*--force' };
  assert.equal(stopped('git push origin a && git push --force origin b', forced), true);
  const thenUp = { ...RELEASE_GUARD, applies_pattern: 'git\\s+push[\\s\\S]*docker\\s+compose\\s+(up|build)' };
  assert.equal(stopped('git push origin main && ssh host "docker compose up -d"', thenUp), true);
  const toMain = { ...RELEASE_GUARD, applies_pattern: 'git\\s+push\\b.*\\bmain\\b' };
  assert.equal(stopped('git push origin main && echo done', toMain), true);
  // Also when its second half stands where a title would: what only the shell can work out is not
  // taken out as words for people, and neither is anything on a line that is on its way to a file.
  assert.equal(stopped('git push origin main && gh pr create --title "$(ssh host docker compose up -d)"', thenUp), true);
  assert.equal(stopped('git push origin main && cat > notes.txt <<EOF\ngh pr create --title "\nEOF\nssh host docker compose up -d #"', thenUp), true);
});

test('a rule that matched the line as it was typed still does, however the shell joins it', () => {
  // Joined, this push goes to origin; as typed, a backslash stands between the two words. Either
  // reading saying "this is mine" is enough: taking titles out may not cost a rule anything else.
  const elsewhere = { ...RELEASE_GUARD, applies_pattern: 'git push(?!\\s+origin)' };
  assert.equal(stopped('git push \\\n  origin v1.2.0', elsewhere), true);
  assert.equal(stopped('git push origin v1.2.0', elsewhere), false);
});

test('a rule about the title of a pull request still reads the title', () => {
  const drafts = { ...RELEASE_GUARD, id: 921, triggers: ['send'], applies_pattern: 'gh\\s+pr\\s+create\\b.*--title\\s+"?wip' };
  assert.equal(stopped('gh pr create --title "wip: try"', drafts), true);
  assert.equal(stopped('git status && gh pr create --base main --title "wip: try"', drafts), true);
  assert.equal(stopped('gh pr create --title "ready"', drafts), false);
});

test('a rule with no pattern is about every push, title or no title', () => {
  const every = { ...RELEASE_GUARD, applies_pattern: '' };
  assert.equal(stopped('git push -u origin fix && gh pr create --title "release: v1.2.0"', every), true);
});
