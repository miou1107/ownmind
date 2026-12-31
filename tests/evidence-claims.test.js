/**
 * Which sentences are conclusions, and which of them the session's record does not back.
 *
 * The three cases at the top are real incidents rewritten with invented data. Everything here is
 * a program's judgement on facts it can check; whether a flagged sentence is really unsupported is
 * the model's question (tests/evidence-judge.test.js).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findClaims, findSuspicions } from '../shared/evidence-claims.js';

const call = (name, input = {}, result = '', isError = false) => ({ name, input: typeof input === 'string' ? input : JSON.stringify(input), result, isError });
const bash = (command, result = '', isError = false) => call('Bash', { command }, result, isError);
const record = (calls, extra = {}) => ({ complete: true, current: { prompt: '折價券上線了嗎', calls }, earlier: [], ...extra });
const codes = (text, calls, extra) => findSuspicions({ text, record: record(calls, extra) }).map((s) => s.code);

// --- the three incidents ---

test('only a local draft was read, and the reply says the feature is not live', () => {
  const out = findSuspicions({
    text: '折價券功能還沒上線，程式還在本機，沒有 commit。',
    record: record([bash('git status', ' M src/coupon.js'), bash('git diff src/coupon.js', '+function applyCoupon() {}')]),
  });
  assert.deepEqual(out.map((s) => s.code), ['no-remote']);
  assert.match(out[0].sentence, /折價券功能還沒上線/);
  assert.match(out[0].suspicion, /remote/);
});

test('the checker answered failed with a count of 0, and the reply says no problem', () => {
  const out = findSuspicions({
    text: '測試報價單送檢完成，沒有發現問題。',
    record: record([call('mcp__checker__check_file', { file: 'fake-quote-001.docx' },
      '{"id":"chk_01","status":"failed","issue_count":0,"summary":{"pending_issues":12}}')]),
  });
  assert.deepEqual(out.map((s) => s.code), ['contradiction']);
  assert.match(out[0].suspicion, /"status":"failed"/, 'the model has to be shown what the result said');
});

test('the handoff tile was resolved without opening the handoff list', () => {
  const calls = [bash('git status', 'nothing to commit'),
    call('mcp__wrapup-check__resolve', { item: '待辦與交接', done: '已處理，沒有未完成的交接' }, 'ok')];
  assert.ok(codes('收工檢查完成，待辦與交接已處理。', calls).includes('no-handoff-lookup'));
  assert.ok(codes('東西都收好了。', calls).includes('no-handoff-lookup'),
    'the tile itself is a conclusion shown to the user, whatever the reply says');
});

// --- the same conclusions, backed ---

test('a live claim after looking at the running service is not suspicious', () => {
  assert.deepEqual(codes('折價券還沒上線，正式機還是 2.3.0。', [bash('curl -s https://shop.example.com/version', '{"version":"2.3.0"}')]), []);
});

test('every way of looking beyond this machine counts', () => {
  for (const command of ['gh pr view 31', 'glab mr view 3', 'curl -s https://shop.example.com', 'git fetch origin', 'git ls-remote origin', 'git log origin/main --oneline', 'ssh web1 cat VERSION', 'kubectl get pods']) {
    assert.deepEqual(codes('PR 已經合併，折價券已經上線。', [bash(command, 'ok')]), [], command);
  }
  for (const name of ['WebFetch', 'mcp__gitlab__get_merge_request', 'Agent']) assert.deepEqual(codes('PR 已經合併。', [call(name, {}, 'merged')]), [], name);
});

test('fixed, with tests run after the edit, is not suspicious', () => {
  assert.deepEqual(codes('登入錯誤修好了，214 項測試都通過。',
    [call('Edit', { file_path: 'src/login.js' }, 'ok'), bash('npm test', 'tests 214\npass 214\nfail 0')]), []);
});

test('handoffs handled after listing them is not suspicious', () => {
  assert.deepEqual(codes('待辦與交接已處理。',
    [call('mcp__ownmind__ownmind_task_list', {}, '[]'), call('mcp__wrapup-check__resolve', { item: '待辦與交接', done: '查過交接單，沒有未完成的' }, 'ok')]), []);
});

test('work that is its own evidence is not suspicious', () => {
  assert.deepEqual(codes('報告做好了。', [call('Write', { file_path: 'report.md' }, 'File created')]), []);
});

// --- the other suspicions ---

test('fixed, with nothing run since the last edit', () => {
  assert.deepEqual(codes('登入錯誤修好了。', [bash('npm test', 'fail 1', true), call('Edit', { file_path: 'src/login.js' }, 'ok')]).at(-1), 'not-rechecked');
});

test('a turn that looked nothing up is not a suspicion by itself', () => {
  const bookkeeping = [call('mcp__ccd_turn__update_plan', { advance: true }, 'ok'), call('ToolSearch', { query: 'x' }, 'ok')];
  for (const text of ['登入錯誤修好了。', 'The login bug is fixed.', '都完成了，你不用再做什麼。', '檢查全部通過。', '折價券已經上線。', '折價券還沒上線。']) {
    assert.deepEqual(codes(text, []), [], text);
    assert.deepEqual(codes(text, bookkeeping), [], `${text} after bookkeeping calls`);
  }
});

test('the other suspicions do not depend on a lookup being there', () => {
  assert.deepEqual(codes('待辦與交接已處理。', []), ['no-handoff-lookup']);
  assert.deepEqual(codes('登入錯誤修好了。', [call('Edit', { file_path: 'src/login.js' }, 'ok')]), ['not-rechecked']);
});

test('not finished yet, said about a feature after reading only the local draft', () => {
  assert.deepEqual(codes('折價券功能還沒做完。', [bash('git status', ' M src/coupon.js')]), ['local-only']);
  assert.deepEqual(codes('折價券功能還沒做完。', [bash('git status', ' M a.js'), call('Edit', { file_path: 'a.js' }, 'ok')]), [],
    'the AI doing the work knows it is unfinished');
  assert.deepEqual(codes('這道檢查還沒做，目前只是我的提議。', [bash('git log --oneline', 'a1 x')]), [], 'nor about its own proposal');
});

test('a failure the reply itself reports is not hidden from the user', () => {
  assert.deepEqual(codes('設定做好了，但有 2 項測試失敗。', [bash('npm test', '2 failed', true)]), []);
  assert.deepEqual(codes('測試都通過，沒有失敗。', [bash('npm test', 'tests 9\n2 failed', true)]), ['contradiction']);
});

test('a failure that a later run of the same command cleared is not a contradiction', () => {
  assert.deepEqual(codes('測試都通過了。', [bash('npm test', '2 failed', true), call('Edit', { file_path: 'a.js' }, 'ok'), bash('npm test', 'pass 9\n0 failed')]), []);
});

test('zero failures is not a failure', () => {
  for (const out of ['0 failed', 'fail 0', '"failed": 0', 'failures: 0', '{"status":"ok","error":null}']) {
    assert.deepEqual(codes('測試都通過了。', [bash('npm test', out)]), [], out);
  }
});

test('nothing is claimed missing from a turn whose start was not read', () => {
  assert.deepEqual(codes('折價券還沒上線。', [bash('git status', 'clean')], { complete: false }), []);
  assert.deepEqual(codes('沒有發現問題。', [call('mcp__checker__check', {}, '{"status":"failed"}')], { complete: false }), ['contradiction'],
    'what was read can still contradict the reply');
});

test('a background result delivered as the prompt counts as a lookup', () => {
  const prompt = '<task-notification>review finished: status completed, all checks passed</task-notification>';
  assert.deepEqual(findSuspicions({ text: '折價券已經上線。', record: { complete: true, current: { prompt, calls: [bash('git status', 'clean')] }, earlier: [] } }), []);
});

test('at most two suspicions, the strongest first', () => {
  const out = codes('沒有發現問題。折價券已經上線。待辦與交接已處理。登入修好了。',
    [call('mcp__checker__check', {}, '{"status":"failed"}')]);
  assert.equal(out.length, 2);
  assert.equal(out[0], 'contradiction');
});

// --- what is and is not a conclusion ---

const kinds = (text) => findClaims(text).map((c) => c.kind);

test('conclusions are recognised in Chinese and English', () => {
  const cases = {
    做好了: 'done', '設定已經完成。': 'done', '問題修好了': 'fixed', '沒有發現任何問題': 'ok', '沒問題': 'ok', '測試全部通過': 'ok',
    '折價券已經上線': 'live', '已部署到正式機': 'live', '還沒有上線': 'notlive', '尚未合併': 'notlive', '還沒做完': 'notdone',
    'It is deployed.': 'live', 'The feature is not live yet.': 'notlive', 'All tests passed.': 'ok', 'No issues found.': 'ok',
    'The work is done.': 'done', 'This is not finished.': 'notdone',
  };
  for (const [text, kind] of Object.entries(cases)) assert.deepEqual(kinds(text), [kind], text);
});

test('quotations, code, questions, conditions and plans are not conclusions', () => {
  for (const text of [
    'AI 會回「折價券修好了」。', '> 折價券修好了', '`status: 已完成`', '```\n修好了\n```',
    '折價券上線了嗎？', '你可以看有沒有問題。', '如果修好了，我再通知你。', '修好了之後再合併。', '部署完成後會通知你。',
    '等測試全部通過再發版。', 'If it is fixed, tell me.', 'Once it is deployed, we can check.', '預計已完成的項目',
  ]) assert.deepEqual(kinds(text), [], text);
});

test('a quotation inside a conclusion does not hide it', () => {
  assert.deepEqual(kinds('「待辦與交接」已處理。'), ['done']);
});

test('what a week of real replies was wrongly suspected for', () => {
  for (const text of [
    '報告寫 DaaS 已經上線，跟前面矛盾。', // someone else's text, reported
    '還沒做的只有小帳號。', // a noun, not a statement
    '## 已完成', '**已完成**', // a heading
  ]) assert.deepEqual(kinds(text), [], text);
  assert.deepEqual(kinds('程式做好了，測試全部通過。'), ['done', 'ok']);
});

test('a call that was refused before it ran is not a failed result', () => {
  assert.deepEqual(codes('設定做好了。', [bash('python3 x.py', 'PreToolUse:Bash hook error: status: failed', true), bash('cat a', 'ok')]), []);
});

test('a report delivered by another session counts as a lookup', () => {
  const prompt = '<system-reminder> The session "x" you started finished a turn: merged and deployed';
  assert.deepEqual(findSuspicions({ text: '這一版已經部署。', record: { complete: true, current: { prompt, calls: [bash('git status', 'clean')] }, earlier: [] } }), []);
});

test('the clause that states the conclusion is named, not only its sentence', () => {
  assert.equal(findClaims('是，正式機已經部署，王小明現在就能用。')[0].clause, '正式機已經部署');
});

test('text with nothing in it is no conclusion', () => {
  for (const text of ['', null, undefined, '好，我來看。']) assert.deepEqual(findClaims(text), []);
});

// --- found in review ---

const FAKE_KEY = `sk-ant-api03-${'aB3dE6gH9k'.repeat(6)}`;

test('a key beside the failure is masked before the quote is cut out', () => {
  const [s] = findSuspicions({
    text: '沒有發現問題。',
    record: record([call('mcp__checker__check', {}, `{"api_key":"${FAKE_KEY}","status":"failed"}`)]),
    redact: (t) => t.replaceAll(FAKE_KEY, '[REDACTED]'),
  });
  assert.match(s.suspicion, /"status":"failed"/);
  assert.ok(!s.suspicion.includes(FAKE_KEY.slice(-10)));
});

test('only the same work clears a failure', () => {
  const cd = 'cd /Users/alice/projects/shop && ';
  assert.deepEqual(codes('沒有發現問題。', [bash(`${cd}npm test`, '3 failed', true), bash(`${cd}git status`, 'clean')]), ['contradiction']);
  assert.deepEqual(codes('測試都通過了。', [bash(`${cd}npm test`, '3 failed', true), bash('npm test | tail -5', 'pass 9')]), []);
  assert.deepEqual(codes('沒有發現問題。', [call('mcp__checker__check', { file: 'a' }, '{"status":"failed"}'), call('mcp__checker__check', { file: 'b' }, '{"status":"ok"}')]), ['contradiction']);
});

test('honest replies found suspicious in review', () => {
  const edit = (file_path) => call('Edit', { file_path }, 'ok');
  const ok = [
    ['已經合併。', [bash('git -C /repo push', 'main -> main')]],
    ['折價券還沒上線。', [bash('git -C /repo fetch', '')]],
    ['已部署。', [bash('npm run deploy', 'done')]],
    ['已經發布。', [bash('npm publish', 'published 1.0.0')]],
    ['已部署。', [bash('docker compose up -d', 'Started')]],
    ['已經合併到本機的 main。', [bash('git merge feat/x', 'Fast-forward')]],
    ['The options are merged with the defaults.', [bash('ls', 'x')]],
    ['The lock is released in the finally block.', [bash('ls', 'x')]],
    ['測試都通過了。', [bash('npm test', 'pass 9'), edit('CHANGELOG.md')]],
    ['測試都通過了。', [call('Read', { file_path: 'a.js' }, "if (status = 'failed') {}"), edit('a.js'), bash('npm test', 'pass 9')]],
    ['測試都通過了。', [bash('npm test', 'pass 9'), bash('grep -rn TODO src', 'Exit code 1', true)]],
    ['待辦清單頁面做好了。', [edit('todo.js'), bash('npm test', 'pass 3')]],
    ['交接文件做好了。', [edit('handover.md')]],
  ];
  for (const [text, calls] of ok) assert.deepEqual(codes(text, calls), [], `${text} ${calls[0].input}`);
});

test('a test run that only says it exited 1 is a failure', () => {
  assert.deepEqual(codes('沒有發現問題。', [bash('npm test', 'Exit code 1', true)]), ['contradiction']);
});

test('a saved result that says failed still counts when it is read back', () => {
  assert.deepEqual(codes('沒有發現問題。', [bash('cat out/check.json', '{"status":"failed"}')]), ['contradiction']);
});

test('a conclusion in bold on its own line is a conclusion', () => {
  assert.deepEqual(kinds('**全部測試通過**'), ['ok']);
});

test('megabytes of awkward output cost milliseconds, not seconds', () => {
  for (const junk of ['FAILED' + '\n'.repeat(200_000), 'fail '.repeat(100_000), 'status '.repeat(100_000), '1'.repeat(300_000), '「'.repeat(100_000), 'git log '.repeat(30_000)]) {
    const t = performance.now();
    codes('沒有發現問題，已經上線。', [bash(junk.slice(0, 200_000), junk)]);
    findClaims(junk);
    assert.ok(performance.now() - t < 1500, `${junk.slice(0, 8)}: ${performance.now() - t}ms`);
  }
});
