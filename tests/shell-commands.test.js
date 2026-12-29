/**
 * Reading a command line the way the shell reads it.
 *
 * Two things lean on this reading. A rule's pattern is shown the line without the title and body of
 * a pull request, and a release somebody has just asked for goes out without a second question.
 * Both go wrong the same way: a word is taken for something it is not, because the line was cut
 * where the shell does not cut it. So the cuts are pinned here, and so is the list of things this
 * reader says it does not follow.
 */

import { strict as assert } from 'assert';
import { test, describe } from 'node:test';
import { shellCommands, withoutProse } from '../shared/release-git.js';

const words = (command) => shellCommands(command).commands.map((c) => c.words.map((w) => w.text));

describe('shellCommands: where one command ends and the next begins', () => {
  test('the everyday separators', () => {
    assert.deepEqual(words('cd app && git push origin v1.2.0 2>&1 | tail -2; echo done\ngit status'), [
      ['cd', 'app'], ['git', 'push', 'origin', 'v1.2.0', '2>&1'], ['tail', '-2'], ['echo', 'done'], ['git', 'status'],
    ]);
  });

  test('a line carried on with a backslash is one line', () => {
    assert.deepEqual(words('git push origin \\\n    v1.2.0'), [['git', 'push', 'origin', 'v1.2.0']]);
  });

  test('the backslash and the line break are taken out, and nothing is put in their place', () => {
    // Checked in bash and zsh: `echo one\` + `two` prints onetwo. A tag cut off by a backslash is
    // whatever the next line makes of it, and that is not the tag that was typed.
    assert.deepEqual(words('git push origin v1.2.0\\\n2>&1'), [['git', 'push', 'origin', 'v1.2.02>&1']]);
    assert.deepEqual(words('git pu\\\nsh origin v1.2.0'), [['git', 'push', 'origin', 'v1.2.0']]);
    assert.deepEqual(words('echo "a\\\nb" c\\\n\\\nd'), [['echo', 'ab', 'cd']]);
  });

  test('two backslashes are a backslash, and the line ends there', () => {
    assert.deepEqual(words('echo x \\\\\necho y'), [['echo', 'x', '\\'], ['echo', 'y']]);
    assert.deepEqual(words('echo x \\\\\\\necho y'), [['echo', 'x', '\\echo', 'y']]);
  });

  test('a comment ends with its own line, backslash or not', () => {
    // Checked in bash and zsh: `echo a # c \` + `echo b` prints a, then b.
    const { commands, plain } = shellCommands('git status # tag first \\\ngit push origin v1.2.0');
    assert.deepEqual(commands.map((c) => c.words.map((w) => w.text)), [['git', 'status'], ['git', 'push', 'origin', 'v1.2.0']]);
    assert.equal(plain, false, 'the line as joined runs the comment into the command, so nothing is cut out of it');
  });

  test('between single quotes a backslash carries nothing on', () => {
    assert.equal(shellCommands("echo 'p\\\nq' ; git status").plain, false);
    assert.equal(shellCommands("echo 'p q' \\\n ; git status").plain, true);
  });

  test('between double quotes a backslash only hides what the shell would otherwise read', () => {
    assert.deepEqual(words('cd "C:\\Users\\me\\app" && echo "a\\"b\\$c\\\\d\\`e"'), [['cd', 'C:\\Users\\me\\app'], ['echo', 'a"b$c\\d`e']]);
  });

  test('a command knows what runs inside it', () => {
    const inner = (command) => shellCommands(command).commands.map((c) => c.inner);
    assert.deepEqual(inner('[ "$(git rev-parse HEAD)" = `git rev-parse origin/main` ] && echo ok'), [['git rev-parse HEAD', 'git rev-parse origin/main'], []]);
    assert.deepEqual(inner('diff <(git log -1) <(git log -1 origin/main) > >(cat)'), [['git log -1', 'git log -1 origin/main', 'cat']]);
    assert.deepEqual(inner('echo \'$(not run)\' "it\'s $(date) and `uptime`"'), [['date', 'uptime']]);
    // Only the outermost: whoever reads it reads the rest the same way.
    assert.deepEqual(inner('echo "$(echo "$(date)")" $(echo `date`)'), [['echo "$(date)"', 'echo `date`']]);
    assert.deepEqual(inner('git status'), [[]]);
  });

  for (const command of [
    'git push origin >| /dev/null v1.2.0',
    'git push origin 2>| err.log v1.2.0',
    'git push origin >|/dev/null v1.2.0',
    'git push >| out.txt origin v1.2.0',
  ]) {
    test(`\`>|\` writes over a file, it does not pipe: ${command}`, () => {
      const [first, ...others] = words(command);
      assert.deepEqual(others, []);
      assert.equal(first.at(-1), 'v1.2.0');
    });
  }

  for (const [command, file] of [
    ['git push origin 2>err\\|log v1.2.0', '2>err|log'],
    ['git push origin 2>err\\;log v1.2.0', '2>err;log'],
    ['git push origin 2>err\\&log v1.2.0', '2>err&log'],
    ['git push origin my\\ remote v1.2.0', 'my remote'],
  ]) {
    test(`a character after a backslash is only itself: ${command}`, () => {
      const [first, ...others] = words(command);
      assert.deepEqual(others, []);
      assert.ok(first.includes(file), JSON.stringify(first));
      assert.equal(first.at(-1), 'v1.2.0');
    });
  }

  test('a quote after a backslash opens nothing', () => {
    assert.deepEqual(words('gh pr create --title \\" ; git push origin v1.2.0 ; echo \\"'), [
      ['gh', 'pr', 'create', '--title', '"'], ['git', 'push', 'origin', 'v1.2.0'], ['echo', '"'],
    ]);
  });

  for (const command of [
    'git push origin v1.2.0 > >(cat; true)',
    'git push origin v1.2.0 2> >(tee err.log; true)',
    'git push origin v1.2.0 > >(cat | cat)',
    'git push origin v1.2.0 < <(echo; echo)',
    'git push origin $(git describe; echo v1.2.0)',
    'git push origin "$(git describe; echo ")" v1.2.0)"',
    'git push origin `git describe; echo v1.2.0`',
  ]) {
    test(`what runs inside another command stays inside its word: ${command}`, () => {
      const { commands, plain } = shellCommands(command);
      assert.equal(commands.length, 1);
      assert.equal(plain, true);
      assert.ok(commands[0].words.some((w) => w.dynamic));
    });
  }

  test('a comment runs to the end of its line, quotes in it and all', () => {
    const { commands, plain } = shellCommands("git status # don't push yet\ngit push origin v1.2.0 # it's fine");
    assert.equal(plain, true);
    assert.deepEqual(commands.map((c) => c.words.map((w) => w.text)), [['git', 'status'], ['git', 'push', 'origin', 'v1.2.0']]);
    assert.deepEqual(words('echo a#b $# c'), [['echo', 'a#b', '$#', 'c']]);
  });

  test('a word knows where it stands in the line, quotes included', () => {
    const { line, commands } = shellCommands('gh pr create --title "release: v1.2.0" -b \'x y\' --base main');
    const raw = commands[0].words.map((w) => line.slice(w.start, w.end));
    assert.deepEqual(raw, ['gh', 'pr', 'create', '--title', '"release: v1.2.0"', '-b', "'x y'", '--base', 'main']);
    assert.deepEqual(commands[0].words.map((w) => w.text), ['gh', 'pr', 'create', '--title', 'release: v1.2.0', '-b', 'x y', '--base', 'main']);
  });

  test('only the shell knows what a word with a variable in it says', () => {
    const dynamic = (command) => shellCommands(command).commands[0].words.map((w) => w.dynamic);
    assert.deepEqual(dynamic('git push origin "$REF" \'$REF\' "a\\$b" $REF'), [false, false, false, true, false, false, true]);
  });
});

describe('shellCommands: what it does not follow, it says', () => {
  for (const [what, command] of Object.entries({
    'a here-document': 'cat > notes.txt <<EOF\ngit push origin v1.2.0\nEOF',
    'a here-document with a dash': 'cat <<-EOF\n\tx\n\tEOF',
    "a $'…' string": "echo $'it\\'s' ; git push origin v1.2.0",
    'a $"…" string': 'echo $"hello" ; git status',
    'a quote that never closes': 'echo "abc ; git push origin v1.2.0',
    'a single quote that never closes': "echo 'abc ; git push origin v1.2.0",
    'a $( that never closes': 'echo $(git describe ; git push origin v1.2.0',
    'a backtick that never closes': 'echo `git describe ; git push origin v1.2.0',
    'a backtick with a backslash of its own': 'echo `echo \\`date\\`` ; git status',
    'a line carried on inside another command': 'echo $(git status # x \\\ngit remote -v)',
  })) {
    test(`not plain: ${what}`, () => assert.equal(shellCommands(command).plain, false));
  }

  for (const command of [
    'git push origin v1.2.0',
    'bash <<< "echo hello"',
    'echo "$(( 1 << 4 ))"',
    'git log --format="%h %s" | head -3 && echo "it\'s done"',
  ]) {
    test(`plain: ${command}`, () => assert.equal(shellCommands(command).plain, true));
  }
});

describe('withoutProse: the line without the words written for people', () => {
  const quiet = (command) => withoutProse(command).text;

  for (const [what, command] of Object.entries({
    'a title': 'git push -u origin release/v1.2.0 && gh pr create --base main --title "release: v1.2.0 notes"',
    'a title in single quotes': "git push -u origin release/v1.2.0; gh pr create --title 'release: v1.2.0 notes' --body-file notes.md",
    'a body': 'git push -u origin fix && gh pr create --title fix --body "goes out with v1.2.0"',
    'the short flags': 'git push -u origin fix && gh pr create -t "for v1.2.0" -b "see v1.2.0"',
    'a flag and its value joined by =': 'git push -u origin fix && gh pr create --title="release v1.2.0"',
    'an issue': 'git push -u origin fix && gh issue comment 12 --body "fixed in v1.2.0"',
    'the notes of a release': 'git push -u origin fix && gh release edit latest --notes "since v1.2.0" -t "notes v1.2.0"',
    'the subject of a merge': 'git push -u origin fix && gh pr merge 12 --merge --subject "release v1.2.0" --body "v1.2.0"',
  })) {
    test(`taken out: ${what}`, () => {
      const { text, owners } = withoutProse(command);
      assert.doesNotMatch(text, /v1\.2\.0"|v1\.2\.0'| v1\.2\.0/);
      assert.match(text, /^git push -u origin \S+\s*(?:&&|;) gh /);
      assert.equal(owners.length, 1);
      assert.match(owners[0], /v1\.2\.0/);
    });
  }

  for (const [what, command] of Object.entries({
    'a title the shell has to work out': 'gh pr create --title "$(git push origin v1.2.0)"',
    'a title out of a variable': 'git push origin fix && gh pr create --title "$TITLE v1.2.0"',
    'a title in backticks': 'gh pr create --title `git push origin v1.2.0`',
    'another program': 'git push origin fix && glab mr create --title "release v1.2.0"',
    'another part of gh': 'git push origin fix && gh api repos/o/r/releases --title "v1.2.0"',
    'a verb that takes no prose': 'git push origin fix && gh pr checkout 12 -b v1.2.0',
    'the tag a release is made on': 'git push origin main && gh release create v1.2.0 --generate-notes',
    'gh after something else': 'git push origin fix && sudo gh pr create --title "release v1.2.0"',
    'a here-document on the line': 'ssh host <<EOF\ngh pr create --title "docker compose build"\nEOF',
    'a quote that never closes': 'git push origin fix && gh pr create --title "release v1.2.0',
    'a commit message': 'git push origin fix && git commit -m "release v1.2.0"',
    'an echo': 'git push origin fix; echo pushed v1.2.0',
  })) {
    test(`left as it is: ${what}`, () => {
      assert.deepEqual(withoutProse(command), { line: command, text: command, owners: [] });
    });
  }

  test('a title cannot hide what comes after it', () => {
    assert.match(quiet('gh pr create --title \\" ; git push origin v1.2.0 ; echo \\"'), /git push origin v1\.2\.0/);
    assert.match(quiet('gh pr create --title "a" ; git push origin v1.2.0'), /git push origin v1\.2\.0/);
    assert.match(quiet("gh pr create --title x # don't\ngit push origin v1.2.0 # it's"), /git push origin v1\.2\.0/);
    assert.match(quiet('gh pr create --title\ngit push origin v1.2.0'), /git push origin v1\.2\.0/);
  });

  test('lines joined by a backslash are read as the one line they are', () => {
    const { line, text, owners } = withoutProse('git push origin \\\n    v1.2.0');
    assert.equal(line, 'git push origin     v1.2.0');
    assert.equal(text, line);
    assert.deepEqual(owners, []);
  });

  test('a flag given its value takes one word and no more', () => {
    assert.equal(quiet('gh pr create --title --body v1.2.0 && git status'), 'gh pr create --title "" v1.2.0 && git status');
    assert.equal(quiet('gh pr create --title "a b" main'), 'gh pr create --title "" main');
  });
});
