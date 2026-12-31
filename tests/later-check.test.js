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
  '2/14 10:40 之後再查匯入有沒有恢復。',
  '- **3/01 之後**：確認月底結算的工作都成功。',
  '後天 06:20 之後，再確認夜間的備份沒有被擋到。',
  '這次換上去的設定要等今晚跑過一輪，明天再看花了多久。',
  '交付日改到 3/14，到時再看一次報表的筆數。',
  '驗收要等 4/20 以後。',
  '2. 4/20 以後驗收：上個月有資料的項目，這邊也要看得到。',
  '換版後隔天早上，第一班跑完之後檢查兩件事：',
  '2027-03-08 之後再回看一次比較的結果。',
  '三天後再觀察一次排隊的數量。',
  'Tonight after 22:00 check the import run, then check the totals tomorrow.',
  // An earlier clause about the past does not take the later check with it.
  '卡已經建好了，2/14 10:40 之後再查匯入。',
  '我已經把交付日延到 2/14，到時再查。',
  '等 2/14 過了再查匯入有沒有恢復。',
  '明天測試機驗收通過後再確認正式機。',
  '明天再看是不是一直失敗。',
  // Other ways to write a date or a time.
  '12-18 之後再看比較結果。',
  '1／5 之後再查。',
  '15 點後再看結果。',
  '下午 3 點後再查。',
  '2026/01/05 之後再查。',
  // A question or an address inside the sentence does not end it.
  '2/14 10:40 之後再查（匯入有沒有恢復？）。',
  '2/14 10:40 之後再查：匯入恢復了嗎？',
  '明天 10:00 之後再看 https://example.com/admin?tab=runs 的結果。',
];

for (const sentence of LATER) {
  test(`a later check: ${sentence}`, () => {
    assert.equal(findLaterChecks(`前面一句。\n${sentence}\n後面一句。`).length, 1);
  });
}

test('an exclamation mark inside a name does not cut the sentence', () => {
  assert.deepEqual(findLaterChecks('MR !58 合併後，明天再確認正式機。'), ['MR !58 合併後，明天再確認正式機。']);
});

test('an issue number at the start is kept as written', () => {
  assert.deepEqual(findLaterChecks('#17 的試跑卡 2/14 之後再查。'), ['#17 的試跑卡 2/14 之後再查。']);
});

const NOT_LATER = {
  'a date with nothing to check (the maintainer\'s example)': '12/18 發版。',
  'something that has happened': '我在頁面上核對過了：#57 在 4/9 15:20 驗收通過後就收掉了。',
  'a state since a past date': '從 3/2 之後就收不到檔案，建議檢查設定。',
  'a state that has held since then': '3/3 之後它一直是黃燈，所以檢查沒有通過。',
  'a question': '要不要我 15:30 以後再看一次佇列？',
  'a condition': '萬一後天還是沒收到信，告訴我，我再查。',
  'a heading': '## 明天要驗收的三件事',
  'a table row': '| 7/1 之後 | 驗收 | 等月底結算跑完 |',
  'a quotation': '> 8/8 09:00 之後，看匯出的檔案有沒有通過檢查。',
  'code': '```\n9/9 之後再檢查一次\n```',
  'a file name in a link': '報告在 [2027-02-03-換機後檢查報告.md](docs/2027-02-03-換機後檢查報告.md)。',
  'a link whose text is a checklist': '你明晚就能照[核對步驟](docs/步驟.md)換上去。',
  'a time with no check': '那個帳號的用量要到下週一才會重算。',
  'a step number is not a date': '2-4 安裝後，確認版本。',
  'an item number is not an hour': '下面第 3 點也可以再核對一下。',
  '一起 is not 起': '跟 05-03 的檢查表一樣，等 05-11 一起送出。',
  'a condition in the middle of a sentence': '新設定還沒真的跑過一輪，要是後天的報表還是空的，告訴我，我再查。',
  'a condition governs what follows it': '這次假如又失敗，要到下週的巡檢才看得到。',
  'a check that was done at that time': '新版已經裝好，今天中午也通過隔天的檢查了。',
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
const SENTENCES = ['2/14 10:40 之後再查匯入有沒有恢復。'];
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
  assert.equal(coverOf({ sentences: ['6/1 之後驗收任務卡 #42。'], record: record() }).action, 'card-named');
});

test('a schedule made in this turn is told apart from a sentence that says one was set', () => {
  const made = call('mcp__scheduled-tasks__create_scheduled_task', { taskId: 'x' });
  assert.equal(coverOf({ sentences: SENTENCES, record: record([made]) }).action, 'schedule');
  assert.equal(coverOf({ sentences: ['後天早上的提醒已經設好，後天 08:30 會再看一次。'], record: record() }).action, 'schedule-named');
});

test('the platform\'s own schedule is not one the AI set', () => {
  const [sentence] = findLaterChecks('明天的排程跑完後再查一次匯入。');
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
