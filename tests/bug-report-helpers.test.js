import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  validateConfirmString,
  withReportSuggestion,
  isUserInSpamBlock,
  hasDeclinedRecently,
  countSameFingerprintInLastHour,
  shouldRejectByFingerprintRateLimit,
  maskReportSecrets,
  maskedFields,
} from '../src/utils/bug-report-helpers.js';

// ============================================================
// validateConfirmString — verify confirm_string="送出"
// ============================================================

test('confirm_string with the correct value "送出" passes', () => {
  assert.equal(validateConfirmString('送出').ok, true);
});

test('confirm_string missing → fails with an error message', () => {
  const r = validateConfirmString(undefined);
  assert.equal(r.ok, false);
  assert.match(r.error, /送出/);
});

test('confirm_string with any other string → fails', () => {
  assert.equal(validateConfirmString('yes').ok, false);
  assert.equal(validateConfirmString('').ok, false);
  assert.equal(validateConfirmString('送出aaa').ok, false);
});

test('confirm_string with a non-string type → fails', () => {
  assert.equal(validateConfirmString(123).ok, false);
  assert.equal(validateConfirmString(null).ok, false);
});

// ============================================================
// withReportSuggestion — adds the suggest_report flag to an error body
// ============================================================

test('withReportSuggestion adds the flag to the body', () => {
  const result = withReportSuggestion(
    { error: '寫入失敗' },
    'mem_blocked_secret_keyword'
  );
  assert.equal(result.suggest_report, true);
  assert.equal(result.bug_fingerprint, 'mem_blocked_secret_keyword');
  assert.match(result.report_hint, /回報/);
  // Original field preserved
  assert.equal(result.error, '寫入失敗');
});

test('withReportSuggestion throws on an unregistered fingerprint (defensive)', () => {
  assert.throws(
    () => withReportSuggestion({ error: 'x' }, 'not_a_registered_fingerprint'),
    /未註冊|invalid/i
  );
});

test('withReportSuggestion default hint can be overridden by an option', () => {
  const r = withReportSuggestion({ error: 'x' }, 'mem_blocked_secret_keyword', {
    hint: '客製提示文字',
  });
  assert.equal(r.report_hint, '客製提示文字');
});

// v1.26.1: free-form escape hatch fingerprint usable by withReportSuggestion.
test('v1.26.1: withReportSuggestion accepts clt_user_reported_other', () => {
  const r = withReportSuggestion({ error: 'x' }, 'clt_user_reported_other');
  assert.equal(r.suggest_report, true);
  assert.equal(r.bug_fingerprint, 'clt_user_reported_other');
});

// ============================================================
// isUserInSpamBlock — check whether a user is in the 24h block window
// ============================================================

test('isUserInSpamBlock: DB returns an un-expired record → true', async () => {
  const mockQuery = async () => ({
    rows: [{ blocked_until: new Date(Date.now() + 3600 * 1000) }],
  });
  assert.equal(await isUserInSpamBlock(mockQuery, 1), true);
});

test('isUserInSpamBlock: DB has no record → false', async () => {
  const mockQuery = async () => ({ rows: [] });
  assert.equal(await isUserInSpamBlock(mockQuery, 1), false);
});

// ============================================================
// hasDeclinedRecently — has the user declined this fingerprint in the last 24h?
// ============================================================

test('hasDeclinedRecently: decline record within 24h → true', async () => {
  const mockQuery = async () => ({
    rows: [{ declined_at: new Date(Date.now() - 3600 * 1000) }],
  });
  assert.equal(
    await hasDeclinedRecently(mockQuery, 1, 'mem_blocked_secret_keyword'),
    true
  );
});

test('hasDeclinedRecently: no record → false', async () => {
  const mockQuery = async () => ({ rows: [] });
  assert.equal(
    await hasDeclinedRecently(mockQuery, 1, 'mem_blocked_secret_keyword'),
    false
  );
});

// ============================================================
// countSameFingerprintInLastHour — count same user + same fingerprint in the last 1h
// ============================================================

test('countSameFingerprintInLastHour: returns DB count', async () => {
  const mockQuery = async () => ({ rows: [{ count: '4' }] });
  const n = await countSameFingerprintInLastHour(mockQuery, 1, 'fp_x');
  assert.equal(n, 4);
});

test('countSameFingerprintInLastHour: no records returns 0', async () => {
  const mockQuery = async () => ({ rows: [{ count: '0' }] });
  assert.equal(await countSameFingerprintInLastHour(mockQuery, 1, 'fp_x'), 0);
});

// ============================================================
// shouldRejectByFingerprintRateLimit — return 429 on the 3rd same-fingerprint hit
// ============================================================

test('shouldRejectByFingerprintRateLimit: 2 in 1h → not blocked (allow the 3rd)', async () => {
  const mockQuery = async () => ({ rows: [{ count: '2' }] });
  const r = await shouldRejectByFingerprintRateLimit(mockQuery, 1, 'fp_x');
  assert.equal(r.reject, false);
});

test('shouldRejectByFingerprintRateLimit: already 3 in 1h → block the 4th', async () => {
  const mockQuery = async () => ({ rows: [{ count: '3' }] });
  const r = await shouldRejectByFingerprintRateLimit(mockQuery, 1, 'fp_x');
  assert.equal(r.reject, true);
  assert.match(r.message, /同類|429|頻繁/);
});

test('shouldRejectByFingerprintRateLimit: 10 in 1h (over limit) → still blocks', async () => {
  const mockQuery = async () => ({ rows: [{ count: '10' }] });
  const r = await shouldRejectByFingerprintRateLimit(mockQuery, 1, 'fp_x');
  assert.equal(r.reject, true);
});

// ============================================================
// maskReportSecrets — keys and passwords leave a report before it is stored
// ============================================================

// Assembled at run time: this repository's own commit scan would block a literal sample.
const GITHUB_KEY = 'gh' + 'p_' + 'aB3'.repeat(12);
const PASSWORD = 'Zx9-' + 'qW7'.repeat(5);

test('maskReportSecrets: every field a person or an AI writes into, not only the conversation', () => {
  const out = maskReportSecrets({
    title: `login fails with ${GITHUB_KEY}`,
    description: `ran: curl -H "Authorization: Bearer ${GITHUB_KEY}" and got 401`,
    component: `mcp password=${PASSWORD}`,
    reproduce_input: `{"api_key": "${PASSWORD}"}`,
    context_blob: {
      conversation_snippets: [
        `my password: ${PASSWORD}`,
        { truncated: true, original_size: 9000, head: `token=${PASSWORD}`, tail: `end ${GITHUB_KEY}` },
        { truncated_messages: 4, summary: `dropped, one held ${GITHUB_KEY}` },
      ],
      config: { env: { OWNMIND_API_KEY: PASSWORD, 密碼: PASSWORD, note: 'plain text' }, args: ['--token', `x ${GITHUB_KEY}`] },
      env: { os: 'darwin', node: 'v24.15.0', client_version: '1.33.25', retries: 3, ok: true, last: null },
    },
  });
  const text = JSON.stringify(out);
  assert.ok(!text.includes(GITHUB_KEY), text);
  assert.ok(!text.includes(PASSWORD), text);
  assert.match(out.title, /^login fails with \[REDACTED\]$/, 'the words around it stay');
  assert.equal(out.context_blob.config.env.note, 'plain text');
  assert.deepEqual(out.context_blob.env, { os: 'darwin', node: 'v24.15.0', client_version: '1.33.25', retries: 3, ok: true, last: null });
});

test('maskReportSecrets: the name in front of a value says it is a secret, when the value alone does not', () => {
  const blob = maskReportSecrets({ title: 't', description: 'd', context_blob: {
    servers: [{ command: 'npx', args: ['some-mcp', '--api-key', 'hunter2', '--port', '8080'] }],
    headers: { Authorization: 'Basic bWVtYmVyOmh1bnRlcjI=', 'X-Api-Key': 'hunter2', Accept: 'application/json' },
    db: { password: 'correct horse, battery', user: 'app', password_set: true, port: 5432, passphrase: '' },
    credentials: { login: 'app', value: 'hunter2', tries: 2 },
  } }).context_blob;
  assert.deepEqual(blob.servers[0].args, ['some-mcp', '--api-key', '[REDACTED]', '--port', '8080']);
  assert.deepEqual(blob.headers, { Authorization: '[REDACTED]', 'X-Api-Key': '[REDACTED]', Accept: 'application/json' });
  // Whole, not up to the first space or comma; an empty value and a flag say nothing to hide.
  assert.deepEqual(blob.db, { password: '[REDACTED]', user: 'app', password_set: true, port: 5432, passphrase: '' });
  // Everything under such a name goes, since which part of it is the secret is not known.
  assert.deepEqual(blob.credentials, { login: '[REDACTED]', value: '[REDACTED]', tries: 2 });
});

test('maskReportSecrets: the key the report was sent with is gone wherever it is, named or not', () => {
  // A plain UUID in the middle of a sentence looks like any other id. The route knows this one.
  const key = '11111111-2222-4333-8444-555555555555';
  const other = '99999999-8888-4777-8666-555555555555';
  const out = maskReportSecrets({
    title: `the key ${key} is refused`,
    description: `I pasted ${key} into the box; the session was ${other}`,
    context_blob: { conversation_snippets: [`it said ${key}`], tried: { [key]: 'yes' } },
  }, { secrets: [key] });
  assert.ok(!JSON.stringify(out).includes(key), JSON.stringify(out));
  assert.equal(out.title, 'the key [REDACTED] is refused');
  assert.ok(out.description.endsWith(`the session was ${other}`), 'an id that is not the key stays readable');
});

test('the route stores nothing when masking fails, and never falls back to what was sent', () => {
  const route = fs.readFileSync(new URL('../src/routes/bug-reports.js', import.meta.url), 'utf8');
  const start = route.indexOf('safe = maskReportSecrets(');
  const insert = route.indexOf('INSERT INTO bug_reports', start);
  assert.ok(start > 0 && insert > start, 'masking comes before the row is written');
  assert.match(route.slice(route.indexOf('} catch', start), insert), /return res\.status\(500\)/);
  assert.doesNotMatch(route.slice(start, insert), /safe = (?!maskReportSecrets)/);
});

test('maskReportSecrets: a masked component still fits its column', () => {
  // bug_reports.component is VARCHAR(64); a mask longer than what it covers would turn a report
  // that used to be accepted into a 500.
  const component = `${'c'.repeat(52)} password=x`;
  assert.equal(component.length, 63);
  const masked = maskReportSecrets({ title: 't', description: 'd', component }).component;
  assert.ok(masked.length <= 64, masked);
  assert.doesNotMatch(masked, /=x/);
});

test('maskReportSecrets: a report without one is stored as written, and an absent field stays absent', () => {
  const report = {
    title: '收工面板打開之後不能捲動',
    description: '在 v1.33.22 點過面板，滑鼠滾輪就沒有反應。',
    component: null,
    reproduce_input: null,
    context_blob: { conversation_snippets: ['面板點過以後不能捲'], env: { os: 'win32' } },
  };
  assert.deepEqual(maskReportSecrets(report), report);
  assert.equal(maskReportSecrets({ title: 't', description: 'd', context_blob: null }).context_blob, null);
  assert.equal(maskReportSecrets({ title: 't', description: 'd' }).context_blob, undefined);
});

test('maskedFields: names what is stored otherwise than it was sent, and nothing else', () => {
  const report = {
    title: 'login fails',
    description: `ran it with ${GITHUB_KEY}`,
    component: undefined,
    reproduce_input: null,
    context_blob: { conversation_snippets: ['call 0912345678'], env: { os: 'darwin' } },
  };
  assert.deepEqual(maskedFields(report, maskReportSecrets(report)), ['description', 'context_blob']);
  const plain = { title: 't', description: 'd', component: undefined, reproduce_input: null, context_blob: { env: { os: 'darwin' } } };
  assert.deepEqual(maskedFields(plain, maskReportSecrets(plain)), []);
});

test('the tool says what the server does to a report, and what to tell the person about it', () => {
  const mcp = fs.readFileSync(new URL('../mcp/index.js', import.meta.url), 'utf8');
  const start = mcp.indexOf('name: "ownmind_report_bug"');
  const description = mcp.slice(start, mcp.indexOf('inputSchema', start));
  assert.match(description, /masked_fields/);
  assert.match(description, /tell the user/i);
});

test('maskReportSecrets: e-mail addresses, phone numbers and IDs in the conversation still become labels', () => {
  const out = maskReportSecrets({ title: 't', description: 'd', context_blob: { conversation_snippets: [
    'write to member-1@mail.example',
    { truncated: true, original_size: 9000, head: 'call 0912345678', tail: 'end' },
  ] } });
  assert.deepEqual(out.context_blob.conversation_snippets[0], 'write to <信箱-001>');
  assert.equal(out.context_blob.conversation_snippets[1].head, 'call <手機-001>');
});

test('maskReportSecrets: a password in a URL is gone whole, not cut at what looks like an e-mail address', () => {
  // Labels first would read "w@db.example" as an address and leave the start of the password.
  const out = maskReportSecrets({ title: 't', description: 'd', context_blob: { conversation_snippets: [
    'postgres://app:s3cr#t.w@db.example/x',
  ] } });
  assert.ok(!/s3cr/.test(out.context_blob.conversation_snippets[0]), out.context_blob.conversation_snippets[0]);
});
