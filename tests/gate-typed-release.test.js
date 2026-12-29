/**
 * Somebody who has just typed "release" is not asked whether to release.
 *
 * The rule "ask me before every release" stopped 26 commands on one machine between 2026-12-13 and
 * 2026-12-25, and most of the questions came minutes after its owner had typed the answer. The gate
 * can check that for itself: the conversation's transcript says which messages a person typed.
 *
 * What it accepts is deliberately small — the last thing the person said, saying nothing but
 * "release", for one version, for two hours. Everything here that is not that is still asked.
 */

import { strict as assert } from 'assert';
import { test, describe, beforeEach, afterEach } from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { evaluateGate, approveActionVerbal } from '../hooks/lib/action-gate.js';
import { releaseGoAhead } from '../hooks/lib/typed-release.js';
import { ensureKey, ensureNonce } from '../hooks/lib/gate-receipt.js';
import { tempDir } from './helpers/temp-dir.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const ORIGINAL_LOCALE_FORCE = process.env.OWNMIND_LOCALE_FORCE;
beforeEach(() => { process.env.OWNMIND_LOCALE_FORCE = 'en'; });
afterEach(() => {
  if (ORIGINAL_LOCALE_FORCE === undefined) delete process.env.OWNMIND_LOCALE_FORCE;
  else process.env.OWNMIND_LOCALE_FORCE = ORIGINAL_LOCALE_FORCE;
});

describe('which messages say "release" and nothing else', () => {
  const ANY = [
    '發版', '上版', '部署', '好，發版', '可以，發版', '可以發版了', '那你合併發版', '合併並發版', '合併後發版部署',
    '通過就合併發版', '檢查過了就合併發版', '測試過了就發版', '沒問題就發版吧', '綠了就合併打 tag，不用再問我',
    '部署正式機', '合併並部署正式機', '推正式機GO', '一起發版', '先發版', '合併發版，正式和測試機一起上',
    '现在发版', '合并发版', 'release', 'ship it', 'merge and deploy', 'u merge deploy', 'go deploy', 'commit & deploy',
    'OK, release it now', 'deploy to production', 'PR #96 合併發版', '我合併了，部署到主機', '改完直接發版', '繼續吧，發版',
    '好了你就測試。沒問題就上正式', '上測試機，測過再上正式機', '發版，把 v1.2.0 打標籤並部署到正式機。',
    // Said this way by the owner of the rule these words were collected from.
    '要發版啊', '可以部署', '要部署跟發版', '你好了自己上部署', '可以了 發版吧', '修好就發版上測試、正式',
  ];
  for (const text of ANY) {
    test(`a go-ahead: ${text}`, () => assert.equal(releaseGoAhead(text)?.scope, 'any'));
  }

  for (const text of [
    '上測試機', '好，部署測試機', '合併並部署測試機', '綠了就合併打 rc 上測試機', '推測試機 now', 'deploy to staging', 'push to 測試機',
    // "To the test" is a place even when the word for machine is left out.
    '部署到測試', '部署到測試就好', '部署到測試主機', '發版到測試', '先部署到測試', '部署到测试', '发版到测试', '發版上測試',
  ]) {
    test(`a go-ahead for the test machine only: ${text}`, () => assert.equal(releaseGoAhead(text)?.scope, 'test'));
  }

  const NOT = [
    // questions
    '要發版嗎', '需要發版嗎', '所以要部署嗎', '可以合併發版嗎', '發版?', '發版？', '要不要發版', '已經部署了嗎', 'should we release', 'deploy?',
    // no, not now, not yet
    '不發版', '先不發版', '先不要發版', '不用發版', '正式機先不動', '等等再發版', '晚點再發版', '之後再發版', '明天發版',
    '發版前先問我', '改完發版前先問我', '檢查全過就幫我合併，不發版', "don't deploy", 'deploy later', 'do not release',
    // said to be done already
    '部署好了', '發版了', '部署過了', 'deployed', 'released',
    '部署完了', '合併部署了', '上正式機了', '部署，好了', 'deploy done', 'release ok', '部署沒問題',
    // made of the same words, and still not asking for one
    '檢查部署', '測試發版', '先檢查部署', '審發版', 'CI 部署', '部署檢查', '是部署', '更新測試', '發版後合併 #12', '發版前檢查',
    '發版的話先合併', '部署就合併', '部署要問我', '發版也要問我', 'merge the release PR', 'merge release', 'push to release', 'this release',
    // about releasing, or about something else
    'release notes', '發版的流程', '部署到 pages', '發', '發布', '好', 'go', '可以', '合併', '正式機', '測試機', '',
    // a yes that is half a question, and a sentence that stops before it says where
    '可以發版了吧', '可以部署了啊', '部署到', '發版和', 'release to', 'deploy and', 'release then',
    // more than an instruction
    '發版\n然後看一下 #12', '發版，另外幫我看一下昨天的報表為什麼少了三筆', '<b>發版</b>', '發版'.repeat(30),
  ];
  for (const text of NOT) {
    test(`not a go-ahead: ${JSON.stringify(text).slice(0, 40)}`, () => assert.equal(releaseGoAhead(text), null));
  }

  test('a version named in the message is carried along', () => {
    assert.equal(releaseGoAhead('v1.2.0 發版').version, '1.2.0');
    assert.equal(releaseGoAhead('1.2.0 合併並部署正式機').version, '1.2.0');
    assert.equal(releaseGoAhead('發版').version, null);
  });

  test('anything that is not text is not a go-ahead', () => {
    for (const x of [null, undefined, 7, {}, ['發版']]) assert.equal(releaseGoAhead(x), null);
  });
});

// --- the transcript, as Claude Code writes it ---

const NOW = Date.parse('2026-12-25T10:00:00.000Z');
const minutesAgo = (m) => new Date(NOW - m * 60_000).toISOString();
let serial = 0;
const entry = (fields, minutes) => ({ uuid: `m-${serial += 1}`, timestamp: minutesAgo(minutes), isSidechain: false, ...fields });

const said = {
  typed: (text, minutes = 10) => entry({ type: 'user', message: { role: 'user', content: text }, origin: { kind: 'human' }, turnOrigin: 'human' }, minutes),
  midTurn: (text, minutes = 5) => entry({ type: 'attachment', attachment: { type: 'queued_command', prompt: text, commandMode: 'prompt', origin: { kind: 'human' }, humanTurn: true } }, minutes),
  waiting: (text, minutes = 4) => ({ type: 'queue-operation', operation: 'enqueue', timestamp: minutesAgo(minutes), sessionId: 's', content: text }),
  // Claude Code 2.1.304 and later write the waiting message down without its text.
  waitingUnseen: () => ({ type: 'queue-operation', operation: 'enqueue', timestamp: minutesAgo(4), sessionId: 's' }),
  pickedAnOption: () => entry({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'answered' }] }, toolUseResult: { questions: [], answers: { 'Release now?': 'Not yet' } } }, 3),
  refusedATool: () => entry({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', is_error: true, content: "The user doesn't want to proceed with this tool use. The tool use was rejected" }] }, toolUseResult: 'User rejected tool use' }, 3),
  // The other sentence Claude Code writes for a refusal, when what was refused is not a tool.
  refusedAnAction: () => entry({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', is_error: true, content: "The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed." }] } }, 3),
  // A no given in the permission dialog, whatever the result says. The transcripts this was written
  // from hold `source` as config, hook, user_permanent and user_temporary: none of those is a no.
  saidNoInTheDialog: () => entry({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'Permission denied.' }] }, permissionDecision: { decision: 'deny', source: 'user_reject' } }, 3),
  pressedStop: () => entry({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }, 3),
  slashCommand: () => entry({ type: 'user', message: { role: 'user', content: '<command-name>/clear</command-name>' } }, 3),
  anotherSession: () => entry({ type: 'user', isMeta: true, message: { role: 'user', content: 'please release it' }, origin: { kind: 'peer' }, turnOrigin: 'peer' }, 3),
  schedule: () => entry({ type: 'user', message: { role: 'user', content: '<scheduled-task name="x">release</scheduled-task>' }, origin: { kind: 'task-notification' }, turnOrigin: 'scheduled' }, 3),
  script: () => entry({ type: 'user', message: { role: 'user', content: '發版' }, turnOrigin: 'sdk' }, 3),
};
const passing = {
  background: () => entry({ type: 'user', message: { role: 'user', content: '<task-notification>checks passed</task-notification>' }, origin: { kind: 'task-notification' }, turnOrigin: 'task_notification' }, 3),
  backgroundMidTurn: () => entry({ type: 'attachment', attachment: { type: 'queued_command', prompt: '<task-notification>done</task-notification>', commandMode: 'task-notification', origin: { kind: 'task-notification' } } }, 3),
  backgroundWaiting: () => ({ type: 'queue-operation', operation: 'enqueue', timestamp: minutesAgo(3), content: '<task-notification>done</task-notification>' }),
  takenOffTheQueue: () => ({ type: 'queue-operation', operation: 'dequeue', timestamp: minutesAgo(3), sessionId: 's' }),
  // A yes in the permission dialog, or a rule or a hook answering for the person, is about the one
  // command it was asked for. It takes nothing back.
  allowedInTheDialog: () => entry({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] }, permissionDecision: { decision: 'allow', source: 'user_temporary' } }, 3),
  stoppedByAHook: () => entry({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', is_error: true, content: 'a hook stopped this command' }] }, permissionDecision: { decision: 'deny', source: 'hook', reasonType: 'hook' } }, 3),
  toolOutput: () => entry({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'the user said 不要發版 in "answers"' }] }, toolUseResult: { stdout:'x' } }, 3),
  injectedNote: () => entry({ type: 'user', isMeta: true, message: { role: 'user', content: 'a hook or a skill says something' } }, 3),
  summary: () => entry({ type: 'user', isCompactSummary: true, message: { role: 'user', content: 'This session is being continued. [Request interrupted by user]' }, turnOrigin: 'human' }, 3),
  reply: () => entry({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '好，發版' }] } }, 3),
  subagent: () => entry({ type: 'user', isSidechain: true, message: { role: 'user', content: 'look at the files' } }, 3),
};

const GUARD = {
  id: 930,
  kind: 'action',
  title: 'ask before every release',
  triggers: ['deploy'],
  applies_pattern: '(ssh\\b|DOCKER_HOST=)[\\s\\S]*docker\\s+(compose\\s+)?build'
    + '|git\\s+push\\b.*\\s(refs/tags/)?(v\\d|app-v|app-rc)|git\\s+push\\b.*--tags',
  checks: [],
  read_required: false,
  ask_first: true,
  ask_mode: 'verbal',
  rule_text: 'x',
  rules_hash: 'h',
};

/** A conversation on disk and a gate to ask, sharing one state directory. */
function conversation(entries, { guard = GUARD, sessionId = 's1' } = {}) {
  const dir = tempDir('gate-typed-');
  ensureKey(dir);
  const transcriptPath = path.join(dir, 'transcript.jsonl');
  const write = (list) => fs.writeFileSync(transcriptPath, `${list.map((e) => JSON.stringify(e)).join('\n')}\n`);
  write(entries);
  return {
    dir,
    transcriptPath,
    write,
    run(command, { session = sessionId, evaluate = evaluateGate, ...over } = {}) {
      ensureNonce(dir, session);
      return evaluate({ command, guards: [guard], stateDir: dir, sessionId: session, transcriptPath, now: NOW, cwd: '/work/app', ...over });
    },
  };
}

test('the version somebody just told the AI to release goes out without a second question', () => {
  const c = conversation([said.typed('發版')]);
  const r = c.run('git tag v1.2.0 0a1b2c3 && git push origin v1.2.0 2>&1 | tail -2; git ls-remote --tags origin v1.2.0');
  assert.equal(r.action, 'allow');
  assert.equal(r.userLine,
    '[OwnMind] 🟡 You said 「發版」, so OwnMind let the AI push v1.2.0 to origin without asking you again.\n'
    + '  If that is not the release you meant, stop it now.');
});

test('the person is told where it went', () => {
  const r = conversation([said.typed('發版')]).run('git push upstream app-rc1.2.0 app-v1.2.0');
  assert.match(r.userLine, /let the AI push app-rc1\.2\.0, app-v1\.2\.0 to upstream without asking/);
});

test('an answer typed while the AI was working counts the same', () => {
  assert.equal(conversation([said.typed('看一下測試'), said.midTurn('好，發版')]).run('git push origin v1.2.0').action, 'allow');
});

test('the audit record says the approval was typed, and by which message', () => {
  const message = said.typed('發版');
  const c = conversation([message]);
  c.run('git push origin v1.2.0');
  const last = JSON.parse(fs.readFileSync(path.join(c.dir, 'gate-log.jsonl'), 'utf8').trim().split('\n').at(-1));
  assert.equal(last.action, 'allow');
  assert.equal(last.approval_mode, 'typed');
  assert.equal(last.message, message.uuid);
  assert.equal(last.said, '發版');
  assert.deepEqual(last.guardIds, [GUARD.id]);
});

test('one message is one version: the same tag may be tried again, the next version is asked', () => {
  const c = conversation([said.typed('發版')]);
  assert.equal(c.run('git push origin v1.2.0').action, 'allow');
  assert.equal(c.run('git push origin v1.2.0').action, 'allow');
  assert.equal(c.run('git push origin v1.3.0').action, 'block');
  assert.equal(c.run('git push origin app-v1.2.0').action, 'block', 'the same number of another product is another version');
});

test('a version has one tag for the test machine and one for production', () => {
  const c = conversation([said.typed('發版')]);
  assert.equal(c.run('git push origin app-rc1.2.0').action, 'allow');
  assert.equal(c.run('git push origin app-v1.2.0').action, 'allow');
  assert.equal(c.run('git push origin app-rc1.2.0-2').action, 'block');
  assert.equal(conversation([said.typed('發版')]).run('git push origin app-rc1.2.0 app-v1.2.0').action, 'allow');
  assert.equal(conversation([said.typed('發版')]).run('git push origin app-rc1.2.0 app-v1.3.0').action, 'block');
});

test('"the test machine" does not reach production', () => {
  const c = conversation([said.typed('合併並部署測試機')]);
  assert.equal(c.run('git push origin app-v1.2.0').action, 'block');
  assert.equal(c.run('git push origin app-rc1.2.0').action, 'allow');
  assert.equal(c.run('git push origin app-v1.2.0').action, 'block');
});

test('one go-ahead is one place: the same tag to another remote or from another folder is asked', () => {
  const c = conversation([said.typed('發版')]);
  assert.equal(c.run('git push origin v1.2.0').action, 'allow');
  assert.equal(c.run('git push backup v1.2.0').action, 'block');
  assert.equal(c.run('cd ../another && git push origin v1.2.0').action, 'block');
  assert.equal(c.run('git push origin v1.2.0', { cwd: '/work/another' }).action, 'block');
  assert.equal(c.run('cd /work/app && git push origin v1.2.0').action, 'allow', 'the same folder, however it is reached');
  assert.equal(c.run('cd /work && cd ./app && git push -q origin v1.2.0').action, 'allow');
  // Where the line starts is read the way a `cd` is, so one folder is one folder however the
  // session writes it: with a slash on the end here, with a drive letter in front on Windows.
  assert.equal(c.run('git push origin v1.2.0', { cwd: '/work/app/' }).action, 'allow');
});

test('the test machine and production of one version are one remote in one folder', () => {
  const c = conversation([said.typed('發版')]);
  assert.equal(c.run('git push origin app-rc1.2.0').action, 'allow');
  assert.equal(c.run('git push mirror app-v1.2.0').action, 'block');
  assert.equal(c.run('git push origin app-v1.2.0', { cwd: '/work/another' }).action, 'block');
  assert.equal(c.run('git push origin app-v1.2.0').action, 'allow');
});

for (const command of [
  'git push https://git.example.com/o/r.git v1.2.0',
  'git push git@git.example.com:o/r.git v1.2.0',
  'git push ../mirror v1.2.0',
  'git push /srv/git/r.git v1.2.0',
  'git push . v1.2.0',
]) {
  test(`asked, because where it goes has no name: ${command}`, () => {
    assert.equal(conversation([said.typed('發版')]).run(command).action, 'block');
  });
}

for (const command of [
  'cd "$REPO" && git push origin v1.2.0',
  'cd /srv/$NAME && git push origin v1.2.0',
  'cd - && git push origin v1.2.0',
  'cd ../other 2>/dev/null; git push origin v1.2.0',
  'pushd ../other && git push origin v1.2.0',
  '. ./env.sh; git push origin v1.2.0',
  'source env.sh && git push origin v1.2.0',
  'eval "$SETUP"; git push origin v1.2.0',
  '(cd ../other && git push origin v1.2.0)',
  // Where a bare name leads is up to $CDPATH.
  'cd /work && cd app && git push origin v1.2.0',
  // A `cd` that is not the first word of its command still moves the shell.
  'if true; then cd ../other; fi; git push origin v1.2.0',
  'true && { cd ../other; } ; git push origin v1.2.0',
  'X=1 cd ../other; git push origin v1.2.0',
  'for r in app other; do cd /work/$r && git push origin v1.2.0; done',
  'while read r; do cd "$r"; done < repos.txt; git push origin v1.2.0',
]) {
  test(`asked, because the folder cannot be followed: ${command}`, () => {
    assert.equal(conversation([said.typed('發版')]).run(command).action, 'block');
  });
}

// One go-ahead is one version from one folder to one remote, and the folder and the remote are read
// off the line. That reading holds only while nothing else on the line can move the shell or change
// what the remote's name stands for, so everything else on the line has to be something known to do
// neither.
for (const command of [
  'export GIT_DIR=/work/other/.git && git push origin v1.2.0',
  'GIT_DIR=/work/other/.git; git push origin v1.2.0',
  'PATH=/tmp/bin:$PATH; git push origin v1.2.0',
  'HOME=/tmp/elsewhere; git push origin v1.2.0',
  'git remote set-url origin git@git.example.com:o/other.git && git push origin v1.2.0',
  'git config remote.origin.pushurl ../other && git push origin v1.2.0',
  'git -C ../other tag v1.2.0 && git push origin v1.2.0',
  'git() { command git -C /work/other "$@"; }; git push origin v1.2.0',
  'function git { command git -C /work/other "$@"; }; git push origin v1.2.0',
  'alias git="git -C /work/other"; git push origin v1.2.0',
  'echo "$(git remote set-url origin ../other)" && git push origin v1.2.0',
  'echo `git remote rename origin old` && git push origin v1.2.0',
  'git log -1 <(git remote set-url origin ../other) ; git push origin v1.2.0',
  'echo "[remote \\"origin\\"]" > .git/config; git push origin v1.2.0',
  'git log -1 >> notes.txt; git push origin v1.2.0',
  'git status >.git/config; git push origin v1.2.0',
  './prepare.sh && git push origin v1.2.0',
  'make tag && git push origin v1.2.0',
  '$TOOL --check && git push origin v1.2.0',
  'gh repo fork --remote && git push origin v1.2.0',
  'git fetch origin; "$(echo git)" remote set-url origin ../other; git push origin v1.2.0',
]) {
  test(`asked, because something on the line could send it somewhere else: ${command}`, () => {
    assert.equal(conversation([said.typed('發版')]).run(command).action, 'block');
  });
}

test('a variable the shell or git reads for itself is not just a variable', () => {
  const told = () => conversation([said.typed('release')]);
  for (const name of ['GIT_DIR', 'GIT_SSH_COMMAND', 'SSH_AUTH_SOCK', 'XDG_CONFIG_HOME', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'PATH', 'HOME', 'CDPATH']) {
    assert.equal(told().run(`${name}=/tmp/x; git push origin v1.2.0`).action, 'block', name);
    assert.equal(told().run(`S=1 ${name}=/tmp/x; git push origin v1.2.0`).action, 'block', `${name}, after another`);
  }
  assert.equal(told().run('S=1 TAG_NOTE="for the record"; git push origin v1.2.0').action, 'allow');
});

test('what runs inside a command has to be readable as well', () => {
  const told = () => conversation([said.typed('release')]);
  assert.equal(told().run('echo "$(echo $\'x\')" && git push origin v1.2.0').action, 'block');
  assert.equal(told().run('echo "$(echo x)" && git push origin v1.2.0').action, 'allow');
});

// What stood next to the version pushes on the machine this was written from: looking, waiting,
// merging the pull request, and the tag itself.
for (const command of [
  'cd /work/app && git fetch origin && [ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] && git tag v1.2.0 && git push origin v1.2.0',
  'git fetch -q origin; S=$(git rev-parse origin/main); echo "tagging $S"; git tag v1.2.0 "$S" && git push origin v1.2.0 2>&1 | tail -2',
  'gh pr merge 12 --merge && git fetch origin && git tag v1.2.0 origin/main && git push origin v1.2.0',
  'git log --oneline -3 | head -3; git status --short | wc -l; git push origin v1.2.0; sleep 20; gh run list --limit 1',
  'git merge-base --is-ancestor v1.2.0 origin/main && git push origin v1.2.0 >/dev/null 2>&1; git ls-remote --tags origin v1.2.0 | grep -c v1.2.0',
  'test "$(git cat-file -t v1.2.0)" = tag && git push origin v1.2.0 >/dev/null; git fetch origin > /dev/null; gh run watch; gh pr view 12',
  'git switch -q main; git show -s --format=%h HEAD | tr a-f A-F; git describe --tags; git diff --stat HEAD~1; git rev-list --count v1.1.0..HEAD; gh pr checks 12; gh run view 99; git push origin v1.2.0',
  // What a look prints may be thrown away, however the redirect is written.
  'git fetch -q origin 2>/dev/null; git log -1 2>&1 | head -3; git status >/dev/null 2>&1; git push origin v1.2.0',
  // In there it moves a shell of its own.
  '[ "$(cd /work/elsewhere && git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] && git push origin v1.2.0',
]) {
  test(`looking, waiting and the tag itself send it nowhere else: ${command.slice(0, 70)}`, () => {
    assert.match(conversation([said.typed('發版')]).run(command).userLine ?? '', /push v1\.2\.0 to origin without asking/);
  });
}

const about = (applies_pattern) => ({ ...GUARD, id: 931, applies_pattern });
for (const [what, pattern, command] of [
  ['pushes to one remote', 'git\\s+push\\b.*\\bupstream\\b', 'git push upstream v1.2.0'],
  ['every push there is', 'git\\s+push\\b', 'git push origin v1.2.0'],
  ['pushes to production', 'git\\s+push\\s+(-\\S+\\s+)*prod(uction)?\\b', 'git push production v1.2.0'],
  ['pushes of main as well as versions', 'git\\s+push\\b.*\\bmain\\b|git\\s+push\\b.*\\sv\\d', 'git push origin main && git push origin v1.2.0'],
]) {
  test(`"release" does not answer a rule about ${what}`, () => {
    assert.equal(conversation([said.typed('release')], { guard: about(pattern) }).run(command).action, 'block');
  });
}

test('a rule with no pattern is about every push, and a version is one of them', () => {
  const every = { ...GUARD, id: 932, applies_pattern: '' };
  assert.equal(conversation([said.typed('發版')], { guard: every }).run('git push origin v1.2.0').action, 'allow');
  assert.equal(conversation([said.typed('發版')], { guard: every }).run('git push origin main && git push origin v1.2.0').action, 'block');
});

test('"the test machine" does not reach a remote called production, or a tag that only mentions a test', () => {
  const toTest = () => conversation([said.typed('合併並部署測試機')]);
  assert.equal(toTest().run('git push production app-rc1.2.0').action, 'block');
  assert.equal(toTest().run('git push prod-eu app-rc1.2.0').action, 'block');
  for (const tag of ['v1.2.0-test.passed', 'v1.2.0-dev-final', 'v1.2.0-pretty', 'v1.2.0-2', 'v1.2.0']) {
    assert.equal(toTest().run(`git push origin ${tag}`).action, 'block', tag);
  }
  for (const tag of ['app-rc1.2.0', 'rc1.2.0', 'v1.2.0-rc.1', 'v1.2.0-rc1', 'v1.2.0-beta', 'v1.2.0-beta.2', 'app-rc1.2.0-2', 'v1.2.0-staging']) {
    assert.equal(toTest().run(`git push origin ${tag}`).action, 'allow', tag);
  }
});

test('lines written into a file release nothing, and are asked about as they were', () => {
  const c = conversation([said.typed('發版')]);
  assert.equal(c.run('cat > notes.md <<EOF\ngit push origin v1.2.0\nEOF').action, 'block');
  assert.equal(c.run('git push origin v1.2.0').action, 'allow', 'and the words are still there for the release itself');
});

for (const command of [
  'git push origin v1.2.0 && gh release create v1.3.0 --generate-notes',
  'git push origin v1.2.0 && docker compose up -d',
  'git push origin v1.2.0; kubectl apply -f k8s/',
  // Nothing classifies these as a deploy. They are not looking or waiting either.
  'git push origin v1.2.0 && npm publish',
  'git push origin v1.2.0; ssh host ./deploy.sh',
  'git push origin v1.2.0 && make deploy',
  'git push origin v1.2.0; gh workflow run deploy.yml',
  'git push origin v1.2.0 && echo "$(./deploy.sh)"',
  'git push origin v1.2.0; cd "$(./deploy.sh)"',
  // The comment ends with its own line: what follows the backslash is a command.
  'git push origin v1.2.0 # tag first \\\ndocker compose up -d',
  'git push origin v1.2.0 # tag first \\\n./deploy.sh',
]) {
  test(`asked, because something else goes out on the same line: ${command}`, () => {
    assert.equal(conversation([said.typed('發版')]).run(command).action, 'block');
  });
}

// Every other command on these lines is one that only looks, so the list of those would let them
// through. They are held by the checks that read the text itself, kept for the day the reader of
// commands is wrong about a line.
for (const command of [
  'git push origin v1.2.0 && echo "push is done"',
  'git push origin v1.2.0 && echo "next: kubectl apply -f k8s/"',
  'git push origin v1.2.0 && echo "on the box: ssh box, then sudo docker build ."',
]) {
  test(`asked, because the rest of the line talks about sending something else: ${command}`, () => {
    assert.equal(conversation([said.typed('release')]).run(command).action, 'block');
  });
}

for (const command of [
  "echo $'done' ; git push origin v1.2.0",
  "echo 'one\\\ntwo' ; git push origin v1.2.0",
]) {
  test(`asked, because this reader says it cannot follow the line: ${JSON.stringify(command)}`, () => {
    assert.equal(conversation([said.typed('release')]).run(command).action, 'block');
  });
}

test('a tag cut off by a backslash is the tag the shell makes of it, not the one that was typed', () => {
  // The shell joins `v1.2.0\` and `2>&1` into v1.2.02 and sends that.
  assert.equal(conversation([said.typed('發版')]).run('git push origin v1.2.0\\\n2>&1').action, 'block');
  assert.equal(conversation([said.typed('發版')]).run('git push origin v1.2.0 \\\n  2>&1').action, 'allow');
  assert.equal(conversation([said.typed('發版')]).run('git push origin v1.\\\n2.0').action, 'allow', 'one tag on two lines is still that tag');
});

test('a version named in the message is the only one it covers', () => {
  assert.equal(conversation([said.typed('v1.2 發版')]).run('git push origin v1.2.0').action, 'allow');
  assert.equal(conversation([said.typed('v1.2 發版')]).run('git push origin v1.20.0').action, 'block');
});

test('a message is spent once, whichever conversation holds a copy of it', () => {
  const c = conversation([said.typed('發版')]);
  assert.equal(c.run('git push origin v1.2.0').action, 'allow');
  assert.equal(c.run('git push origin v1.3.0', { session: 'a-fork' }).action, 'block');
});

test('two hours later the question comes back', () => {
  assert.equal(conversation([said.typed('發版', 119)]).run('git push origin v1.2.0').action, 'allow');
  assert.equal(conversation([said.typed('發版', 121)]).run('git push origin v1.2.0').action, 'block');
});

test('a message dated after now has not been said yet', () => {
  // Two clocks may be half a minute apart. A message from the future is somebody's own writing.
  assert.equal(conversation([said.typed('發版', -0.5)]).run('git push origin v1.2.0').action, 'allow');
  assert.equal(conversation([said.typed('發版', -5)]).run('git push origin v1.2.0').action, 'block');
});

test('only the last thing the person said counts', () => {
  for (const later of ['先不要發版', '等一下', '順便看一下 #12', '好']) {
    assert.equal(conversation([said.typed('發版'), said.typed(later, 5)]).run('git push origin v1.2.0').action, 'block', later);
    assert.equal(conversation([said.typed('發版'), said.midTurn(later)]).run('git push origin v1.2.0').action, 'block', `${later} (while the AI worked)`);
    assert.equal(conversation([said.typed('發版'), said.waiting(later)]).run('git push origin v1.2.0').action, 'block', `${later} (typed, not read yet)`);
  }
});

for (const [what, make] of Object.entries(said).filter(([k]) => !['typed', 'midTurn', 'waiting'].includes(k))) {
  test(`asked again after: ${what}`, () => {
    assert.equal(conversation([said.typed('發版'), make()]).run('git push origin v1.2.0').action, 'block');
  });
}

for (const [what, make] of Object.entries(passing)) {
  test(`not a word from the person, so it changes nothing: ${what}`, () => {
    assert.equal(conversation([said.typed('發版'), make()]).run('git push origin v1.2.0').action, 'allow');
  });
}

test('a message with a picture in it is not only an instruction', () => {
  const m = said.typed('x');
  m.message.content = [{ type: 'image', source: {} }, { type: 'text', text: '發版' }];
  assert.equal(conversation([m]).run('git push origin v1.2.0').action, 'block');
  m.message.content = [{ type: 'text', text: '發版' }];
  assert.equal(conversation([m]).run('git push origin v1.2.0').action, 'allow');
});

const NOT_PLAIN = {
  'every tag at once': 'git push origin v1.2.0 && git push --tags',
  'a forced push': 'git push -f origin v1.2.0',
  'a forced tag': 'git push origin +refs/tags/v1.2.0 v1.2.0',
  'a deletion': 'git push --delete origin v1.2.0',
  'the checks switched off': 'git push --no-verify origin v1.2.0',
  'a branch in the same push': 'git push origin main v1.2.0',
  'a second push nobody can read': 'git push origin v1.2.0 && git push origin "$OTHER"',
  'a push inside a string': 'git push origin v1.2.0 && bash -c "git push origin v9.9.9"',
  'a push into another folder': 'git push origin v1.2.0 && git -C ../other push origin v9.9.9',
  'a tag made out of something else on the way': 'git push origin v1.2.0 && git push origin HEAD:refs/tags/v9.9.9',
  'one tag sent under the name of another': 'git push origin v1.2.0:refs/tags/v1.2.1',
  'a push as somebody else': 'sudo git push origin v1.2.0',
  'a push told where to go by a variable': 'GIT_SSH_COMMAND="ssh -i other" git push origin v1.2.0',
  'a build on the server in the same line': 'git push origin v1.2.0 && ssh host "docker compose build --no-cache api"',
  'a build on the server in the same command': 'ssh host "docker compose build api" git push origin v1.2.0',
};
for (const [what, command] of Object.entries(NOT_PLAIN)) {
  test(`asked, because the line does more than release one version: ${what}`, () => {
    assert.equal(conversation([said.typed('發版')]).run(command).action, 'block');
  });
}

// The ways releases were actually written on one machine in December 2026.
for (const command of [
  'git push origin main && git push origin refs/tags/v1.2.0',
  'git push -q origin HEAD:main && git tag v1.2.0 && git push -q origin v1.2.0 && git log --oneline -2',
  'cd ~/work && git tag v1.2.0 0a1b2c3 && timeout 150 git push origin v1.2.0 2>&1 | tail -2',
  'time git push origin v1.2.0',
]) {
  test(`one version, however it is written: ${command.slice(0, 60)}`, () => {
    assert.equal(conversation([said.typed('好')]).run(command).action, 'block', 'the rule is about this line');
    assert.match(conversation([said.typed('發版')]).run(command).userLine ?? '', /push v1\.2\.0 to origin without asking/);
  });
}

test('a release that went out on another approval uses the message up as well', () => {
  const c = conversation([said.typed('發版')]);
  const forced = 'git push -f origin v1.2.0';
  assert.equal(c.run(forced).action, 'block');
  assert.equal(approveActionVerbal(c.dir, 's1', GUARD.id), true);
  assert.match(c.run(forced).userLine, /The AI said you agreed/);
  assert.equal(c.run('git push origin v1.3.0').action, 'block');
});

test('an approval nobody needed in the end does not wait for the next version', () => {
  const c = conversation([said.typed('好', 9)]);
  assert.equal(c.run('git push origin v1.2.0').action, 'block');
  assert.equal(approveActionVerbal(c.dir, 's1', GUARD.id), true);
  c.write([said.typed('好', 9), said.typed('發版', 8)]);
  assert.match(c.run('git push origin v1.2.0').userLine, /You said 「發版」/);
  c.write([said.typed('好', 9), said.typed('發版', 8), said.typed('謝謝', 7)]);
  assert.equal(c.run('git push origin v1.3.0').action, 'block');
});

test('the AI is told that the approval and the retry are two commands', () => {
  for (const mode of ['verbal', 'code']) {
    const c = conversation([said.typed('好')], { guard: { ...GUARD, ask_mode: mode } });
    assert.match(c.run('git push origin v1.2.0').reason, /as a command of its own, and then retry the blocked one/, mode);
  }
});

for (const missing of ['hooks/lib/typed-release.js', 'shared/release-git.js']) {
  test(`a copy of the gate with half of ${path.basename(missing)} still stops the release and asks`, async () => {
    const tree = tempDir('gate-half-copied-');
    for (const file of ['hooks/lib/action-gate.js', 'hooks/lib/gate-receipt.js', 'hooks/lib/typed-release.js', 'shared/helpers.js', 'shared/release-git.js']) {
      fs.mkdirSync(path.dirname(path.join(tree, file)), { recursive: true });
      fs.copyFileSync(path.join(repoRoot, file), path.join(tree, file));
    }
    fs.writeFileSync(path.join(tree, missing), 'export function half(');
    const half = await import(pathToFileURL(path.join(tree, 'hooks/lib/action-gate.js')).href);
    const c = conversation([said.typed('發版')]);
    const r = c.run('git push origin v1.2.0', { evaluate: half.evaluateGate });
    assert.equal(r.action, 'block');
    assert.equal(r.kind, 'ask');
  });
}

test('a build on the server names no version, so it is asked every time', () => {
  assert.equal(conversation([said.typed('部署正式機')]).run('ssh host "docker compose build --no-cache api"').action, 'block');
});

test('a rule that wants the six-digit code still wants it', () => {
  const c = conversation([said.typed('發版')], { guard: { ...GUARD, ask_mode: 'code' } });
  const r = c.run('git push origin v1.2.0');
  assert.equal(r.action, 'block');
  assert.equal(r.code_issued, true);
});

test('the rule still has to be read first', () => {
  const c = conversation([said.typed('發版')], { guard: { ...GUARD, read_required: true } });
  assert.equal(c.run('git push origin v1.2.0').kind, 'read');
  assert.equal(c.run('git push origin v1.2.0').action, 'allow');
});

test('nothing to read, or nothing that can be read, means the question is asked', () => {
  const c = conversation([said.typed('發版')]);
  assert.equal(c.run('git push origin v1.2.0', { transcriptPath: undefined }).action, 'block');
  assert.equal(c.run('git push origin v1.2.0', { transcriptPath: path.join(c.dir, 'gone.jsonl') }).action, 'block');
  assert.equal(c.run('git push origin v1.2.0', { transcriptPath: c.dir }).action, 'block');
  fs.writeFileSync(c.transcriptPath, 'not json\n{"type":"user"\n');
  assert.equal(c.run('git push origin v1.2.0').action, 'block');
  c.write([{ ...said.typed('發版'), uuid: '../../escape' }]);
  assert.equal(c.run('git push origin v1.2.0').action, 'block');
  c.write([{ ...said.typed('發版'), timestamp: 'yesterday' }]);
  assert.equal(c.run('git push origin v1.2.0').action, 'block');
  c.write([{ ...said.typed('發版'), uuid: 7 }]);
  assert.equal(c.run('git push origin v1.2.0').action, 'block');
});

test('a record of use that is not what the gate wrote is not built on', () => {
  const junkRecords = [
    '{"tags":[]}', '{"uses":"v1.2.0 v1.3.0"}', '{"uses":[{"tag":"v1.2.0"}]}', '{"uses":[null]}', '[]', 'null', 'not json',
    // "Not used up" is written by leaving the word out, never as a no.
    '{"uses":[],"closed":false}', '{"uses":[],"closed":0}',
  ];
  for (const junk of junkRecords) {
    const message = said.typed('發版');
    const c = conversation([message]);
    fs.writeFileSync(path.join(c.dir, `gate-typed-${message.uuid}.json`), junk);
    assert.equal(c.run('git push origin v1.2.0').action, 'block', junk);
  }
});

test('two releases checked in the same instant do not both go out on one message', () => {
  const message = said.typed('發版');
  const c = conversation([message]);
  const lock = path.join(c.dir, `gate-typed-${message.uuid}.json.lock`);
  fs.writeFileSync(lock, '');
  assert.equal(c.run('git push origin v1.2.0').action, 'block', 'somebody else is in the middle of using it');
  const longAgo = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, longAgo, longAgo);
  assert.equal(c.run('git push origin v1.2.0').action, 'allow', 'a lock nobody came back for is not held for ever');
  assert.equal(fs.existsSync(lock), false);
  assert.equal(c.run('git push origin v1.3.0').action, 'block');
});

test('a go-ahead that cannot be written down is not used', () => {
  const message = said.typed('發版');
  const c = conversation([message]);
  // Nothing is on record, so the reading says "unused"; it is the writing that cannot be done. The
  // record is written beside itself first, and a folder is standing where that draft has to go.
  const draft = path.join(c.dir, `gate-typed-${message.uuid}.json.${process.pid}.tmp`);
  fs.mkdirSync(draft);
  assert.equal(c.run('git push origin v1.2.0').action, 'block');
  fs.rmdirSync(draft);
  assert.equal(c.run('git push origin v1.2.0').action, 'allow', 'and it was the writing that stopped it');
});

test('a record that cannot be read is not taken for an empty one', () => {
  const message = said.typed('發版');
  const c = conversation([message]);
  fs.mkdirSync(path.join(c.dir, `gate-typed-${message.uuid}.json`));
  assert.equal(c.run('git push origin v1.2.0').action, 'block');
});

test('a session whose folder is gone is asked, not let through', (t) => {
  const c = conversation([said.typed('發版')]);
  // What process.cwd() does once the folder the process started in has been deleted.
  t.mock.method(process, 'cwd', () => { throw Object.assign(new Error('ENOENT: no such file or directory, uv_cwd'), { code: 'ENOENT' }); });
  assert.equal(c.run('git push origin v1.2.0', { cwd: undefined }).action, 'block');
  assert.equal(c.run('cd /work/app && git push origin v1.2.0', { cwd: undefined }).action, 'block');
});

test('a reader that falls over has not read a yes', (t) => {
  const line = 'cd ~/app && git push origin v1.2.0';
  assert.equal(conversation([said.typed('release')]).run(line).action, 'allow', 'the line itself is one this gate lets through');
  // What os.homedir() does for a user with no home folder on record. Whatever is thrown out of the
  // gate lets the command run, so a line that trips the reader must end in a question instead.
  const c = conversation([said.typed('release')]);
  t.mock.method(os, 'homedir', () => { throw new Error('no home folder'); });
  assert.equal(c.run(line).action, 'block');
});

test('a long conversation is read from its end, and only so far back', () => {
  const noise = Array.from({ length: 40 }, () => entry({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'x'.repeat(1_000_000) }] } }, 3));
  assert.equal(conversation([said.typed('發版'), ...noise.slice(0, 8)]).run('git push origin v1.2.0').action, 'allow');
  assert.equal(conversation([said.typed('發版'), ...noise]).run('git push origin v1.2.0').action, 'block');
});

// --- through the hook every platform runs ---

const HOOK = path.join(repoRoot, 'hooks', 'ownmind-iron-rule-check.js');

/** A home folder holding the rule, and a conversation in which somebody has just typed "release". */
function hookHome() {
  const home = tempDir('gate-typed-home-');
  fs.mkdirSync(path.join(home, '.ownmind', 'cache'), { recursive: true });
  fs.writeFileSync(path.join(home, '.ownmind', 'cache', 'enforcement.json'), JSON.stringify({ selectors: [], guards: [GUARD], injectables: [] }));
  fs.writeFileSync(path.join(home, 'transcript.jsonl'), `${JSON.stringify({ ...said.typed('發版'), timestamp: new Date().toISOString() })}\n`);
  return home;
}

function hook(command, extra = {}, home = hookHome()) {
  const transcript = path.join(home, 'transcript.jsonl');
  const run = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ session_id: 's1', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, transcript_path: transcript, ...extra }),
    encoding: 'utf8',
    cwd: home,
    env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_PROJECT_DIR: home, OWNMIND_LOCALE_FORCE: 'en' },
  });
  return JSON.parse(run.stdout);
}

test('the hook reads the conversation it was called from', () => {
  const out = hook('git push origin v1.2.0');
  assert.equal(out.decision, undefined);
  assert.match(out.systemMessage, /You said 「發版」, so OwnMind let the AI push v1\.2\.0 to origin/);
});

test('the hook says which folder the line starts in', () => {
  const home = hookHome();
  assert.equal(hook('git push origin v1.2.0', { cwd: '/work/app' }, home).decision, undefined);
  assert.equal(hook('git push origin v1.2.0', { cwd: '/work/app' }, home).decision, undefined, 'the same release, tried again');
  assert.equal(hook('git push origin v1.2.0', { cwd: '/work/other' }, home).decision, 'block', 'the same tag out of another folder');
});

test('the hook asks when the folder it runs in is gone and nothing says where the line starts', { skip: process.platform === 'win32' && 'a folder in use cannot be removed there' }, () => {
  const home = hookHome();
  const gone = tempDir('gate-typed-gone-');
  const env = { ...process.env, HOME: home, USERPROFILE: home, OWNMIND_LOCALE_FORCE: 'en' };
  delete env.CLAUDE_PROJECT_DIR;
  const script = `process.chdir(${JSON.stringify(gone)}); (await import('node:fs')).rmdirSync(${JSON.stringify(gone)}); await import(${JSON.stringify(pathToFileURL(HOOK).href)});`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    input: JSON.stringify({ session_id: 's1', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git push origin v1.2.0' }, transcript_path: path.join(home, 'transcript.jsonl') }),
    encoding: 'utf8',
    env,
  });
  assert.equal(JSON.parse(run.stdout).decision, 'block', run.stderr);
});

test('a helper agent has not been told anything by the person, so it is asked', () => {
  assert.equal(hook('git push origin v1.2.0', { agent_id: 'a1', agent_type: 'general-purpose' }).decision, 'block');
});
