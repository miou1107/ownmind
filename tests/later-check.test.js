/**
 * Issue #242, part 2, second half: which reply sentences say something can only be checked after
 * a later time, and whether the turn left a card or a schedule for it.
 *
 * The sentences are invented, modelled on one requester's DaaS replies replayed on 2026-12-31
 * (openspec/changes/later-check/proposal.md) and on the cases an independent review found. The
 * false alarms are pinned as negatives so a later change to the rules cannot bring them back
 * unnoticed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LATER_CHECK_PROJECTS, coverOf, findLaterChecks, isLaterCheckProject } from '../shared/later-check.js';
import { LATER_CHECK_PROJECTS as FROM_DESCRIPTION } from '../mcp/lib/task-create-description.js';

const LATER = [
  '1/5 10:40 之後再查 Instagram 有沒有恢復。',
  '- **12/01 之後**：確認每月重算的工作都成功。',
  '明天 05:10 之後，再確認每天的自動匯入沒有被擋到。',
  '今天部署的版本要等今晚跑過一輪，明天再看結束時間。',
  '到期日延到 12/23，到時再查一次正式機數字。',
  '驗收要等 12/16 以後。',
  '3. 12/16 以後驗收：拿得到 11 月搜量的字，這邊也要查得到。',
  '部署後隔天早上，主班跑完之後檢查三件事：',
  '2026-01-12 之後再回看一次比較的結果。',
  '三天後再觀察一次排隊的數量。',
  'Tonight after 23:30 check the anomaly run, then check the end times tomorrow.',
  // An earlier clause about the past does not take the later check with it.
  '卡已經建好了，1/5 10:40 之後再查 Instagram。',
  '我已經把到期日延到 1/5，到時再查。',
  '等 1/5 過了再查 Instagram 有沒有恢復。',
  '明天測試機驗收通過後再確認正式機。',
  '明天再看是不是一直失敗。',
  // Other ways to write a date or a time.
  '12-18 之後再看比較結果。',
  '1／5 之後再查。',
  '15 點後再看結果。',
  '下午 3 點後再查。',
  '2026/01/05 之後再查。',
  // A question or an address inside the sentence does not end it.
  '1/5 10:40 之後再查（Instagram 有沒有恢復？）。',
  '1/5 10:40 之後再查：Instagram 恢復了嗎？',
  '明天 10:00 之後再看 https://example.com/admin?tab=runs 的結果。',
];

for (const sentence of LATER) {
  test(`a later check: ${sentence}`, () => {
    assert.equal(findLaterChecks(`前面一句。\n${sentence}\n後面一句。`).length, 1);
  });
}

test('an exclamation mark inside a name does not cut the sentence', () => {
  assert.deepEqual(findLaterChecks('MR !723 合併後，明天再確認正式機。'), ['MR !723 合併後，明天再確認正式機。']);
});

test('an issue number at the start is kept as written', () => {
  assert.deepEqual(findLaterChecks('#242 的試跑卡 1/5 之後再查。'), ['#242 的試跑卡 1/5 之後再查。']);
});

const NOT_LATER = {
  'a date with nothing to check (the maintainer\'s example)': '12/18 發版。',
  'something that has happened': '我在網站上確認過了：#148 在 11/26 18:11 驗收通過後關閉。',
  'a state since a past date': '從 11/26 之後就沒有資料，建議檢查寫法。',
  'a state that has held since then': '10/14 之後它一直紅著，所以檢查沒有通過。',
  'a question': '要我在 12:00 左右再幫你查一次嗎？',
  'a condition': '如果明天還是印兩份，跟我說，我再查。',
  'a heading': '## 明天要驗收的三件事',
  'a table row': '| 12/1 之後 | 驗收 | 等月檢驗跑完 |',
  'a quotation': '> 12/18 11:00 之後，看比較結果有沒有通過檢查。',
  'code': '```\n12/18 之後再檢查一次\n```',
  'a file name in a link': '報告在 [2026-09-04-搬遷後驗收報告.md](docs/2026-09-04-搬遷後驗收報告.md)。',
  'a link whose text is a checklist': '你今晚就可以照[檢查清單](docs/清單.md)部署。',
  'a time with no check': '它的額度要到明天下午才恢復。',
  'a step number is not a date': '4-3 遷移後，確認版本。',
  'an item number is not an hour': '下面第 1 點可以再確認一次。',
  '一起 is not 起': '跟 10-02 的檢查紀錄一樣，等 10-08 一起提交。',
  'a condition in the middle of a sentence': '真正的排程還沒用新指令跑過，如果明天還是印兩份，跟我說，我再查。',
  'a condition governs what follows it': '今天如果又判壞，要到明天的盤查才看得到。',
  'a check that was done at that time': '這版已經上線，今天早上也通過隔天驗收了。',
  'an empty reply': '',
};

for (const [name, text] of Object.entries(NOT_LATER)) {
  test(`not a later check: ${name}`, () => {
    assert.deepEqual(findLaterChecks(text), []);
  });
}

test('a long reply gives at most five sentences, each as written', () => {
  const text = Array.from({ length: 8 }, (_, i) => `${i + 1}/20 之後再查第 ${i + 1} 項。`).join('\n');
  const found = findLaterChecks(text);
  assert.equal(found.length, 5);
  assert.equal(found[0], '1/20 之後再查第 1 項。');
});

test('a line of brackets costs nothing', () => {
  const started = Date.now();
  findLaterChecks(`${'['.repeat(100_000)} 明天再查。`);
  findLaterChecks(`${'（'.repeat(50_000)}？ 明天再查。`);
  assert.ok(Date.now() - started < 1000, `${Date.now() - started} ms`);
});

test('not a string is not a later check', () => {
  assert.deepEqual(findLaterChecks(null), []);
  assert.deepEqual(findLaterChecks({ text: '1/5 之後再查。' }), []);
});

const call = (name, input, extra = {}) => ({ name, input: JSON.stringify(input), result: 'ok', isError: false, ...extra });
const card = (input, extra) => call('mcp__ownmind__ownmind_task_create', input, extra);
const record = (calls = [], earlier = []) => ({ complete: true, promptKey: 'p1', current: { prompt: 'x', calls }, earlier });
const SENTENCES = ['1/5 10:40 之後再查 Instagram 有沒有恢復。'];
const TIME = '2027-01-05T10:40:00+08:00';

test('a card with a time written in this turn covers it', () => {
  assert.equal(coverOf({ sentences: SENTENCES, record: record([card({ title: 't', not_before: TIME })]) }).action, 'card-this-turn');
});

test('moving a card\'s time, or handing it back for later, in this turn covers it', () => {
  const moved = call('mcp__ownmind__ownmind_task_reschedule', { id: 7, not_before: TIME });
  const handedBack = call('mcp__ownmind__ownmind_task_drop', { id: 7, reason: 'not yet', retry_at: TIME });
  assert.equal(coverOf({ sentences: SENTENCES, record: record([moved]) }).action, 'card-this-turn');
  assert.equal(coverOf({ sentences: SENTENCES, record: record([handedBack]) }).action, 'card-this-turn');
});

test('a card written in one of the turns before covers it', () => {
  const earlier = [{ prompt: 'y', calls: [card({ title: 't', not_before: TIME })] }];
  assert.equal(coverOf({ sentences: SENTENCES, record: record([], earlier) }).action, 'card-earlier');
});

test('a card the tool refused does not cover it', () => {
  assert.equal(coverOf({ sentences: SENTENCES, record: record([card({ not_before: TIME }, { isError: true })]) }).action, 'missed');
});

test('a card with no time is told apart from no card at all', () => {
  assert.equal(coverOf({ sentences: SENTENCES, record: record([card({ title: 't' })]) }).action, 'card-no-time');
  assert.equal(coverOf({ sentences: SENTENCES, record: record([card({ title: 't', not_before: '' })]) }).action, 'card-no-time');
});

test('a sentence that names its card is covered', () => {
  assert.equal(coverOf({ sentences: ['12/1 之後驗收任務卡 #128。'], record: record() }).action, 'card-named');
});

test('a schedule made in this turn is told apart from a sentence that says one was set', () => {
  const made = call('mcp__scheduled-tasks__create_scheduled_task', { taskId: 'x' });
  assert.equal(coverOf({ sentences: SENTENCES, record: record([made]) }).action, 'schedule');
  assert.equal(coverOf({ sentences: ['明早的驗收排程已排好，明天 09:00 會再看一次。'], record: record() }).action, 'schedule-named');
});

test('the platform\'s own schedule is not one the AI set', () => {
  const [sentence] = findLaterChecks('明天的排程跑完後再查一次 Instagram。');
  assert.equal(coverOf({ sentences: [sentence], record: record() }).action, 'missed');
});

test('nothing for it is missed', () => {
  assert.equal(coverOf({ sentences: SENTENCES, record: record([call('Bash', {})]) }).action, 'missed');
});

test('a record without the start of the turn says nothing either way, unless a card was seen', () => {
  assert.equal(coverOf({ sentences: SENTENCES, record: { ...record(), complete: false } }).action, 'unknown');
  assert.equal(coverOf({ sentences: SENTENCES, record: { ...record([card({ not_before: TIME })]), complete: false } }).action, 'card-this-turn');
  assert.equal(coverOf({ sentences: SENTENCES, record: null }).action, 'unknown');
});

test('the trial is DaaS only, the same list the tool description uses', () => {
  assert.deepEqual(LATER_CHECK_PROJECTS, ['daas']);
  assert.equal(FROM_DESCRIPTION, LATER_CHECK_PROJECTS);
  assert.equal(isLaterCheckProject('DaaS'), true);
  assert.equal(isLaterCheckProject('ownmind'), false);
  assert.equal(isLaterCheckProject(null), false);
});
