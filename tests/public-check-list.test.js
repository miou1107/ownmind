/**
 * The list a computer compares against before anything goes to the public repository, and how a
 * text is cut into the words that are compared (v1.33.26).
 *
 * Every name, address, host and key in here is invented.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { buildList, checkLines, digest, newSalt, prepareList } from '../shared/public-check.js';

const KEY = '5b1f0c2e-7a94-4d36-9e08-c3a1f27b6d58';
/** A Chinese name of three characters. */
const HAN_NAME = '\u6797\u5c0f\u96e8';
const accounts = [
  { name: 'Amelia Stone', email: 'amelia.s@acme-tours.example', api_key: KEY },
  { name: 'Ada', email: 'ada@acme-tours.example', api_key: '0f6d3a9c-21be-47c5-8d70-e94b5a1c6f32' },
  { name: HAN_NAME, email: ['rain', 'gmail.com'].join('@'), api_key: '9c47e1b0-6d2f-4a83-b5e9-1f80c7d3a264' },
];
const build = (over = {}) => buildList({
  accounts, storedValues: ['Tr0mbone-91!kettle'], machines: ['AMELIA-NB01'], ownHost: 'mind.acme-tours.example', ...over,
});
const find = (text, over) => checkLines([{ file: 'a.txt', line: 1, text }], { list: prepareList(build(over)) });
const kinds = (text, over) => find(text, over).map((f) => f.kind);

describe('what the server hands out', () => {
  it('holds digests and nothing that can be read', () => {
    const answer = JSON.stringify(build());
    for (const plain of [KEY, 'Amelia', 'amelia', 'Stone', 'Ada', HAN_NAME, 'Tr0mbone', 'AMELIA-NB01', 'acme-tours']) {
      assert.equal(answer.includes(plain), false, `${plain} is in the answer`);
    }
    assert.match(build().salt, /^[0-9a-f]{32}$/);
  });

  it('is different every time, so two answers cannot be laid side by side', () => {
    const [a, b] = [build(), build()];
    assert.notEqual(a.salt, b.salt);
    assert.equal(a.exact.account_key.some((d) => b.exact.account_key.includes(d)), false);
    assert.notEqual(digest(newSalt(), KEY), digest(newSalt(), KEY));
  });

  it('leaves out words that would stop everything: common computer names, mail providers, plain stored words', () => {
    const list = build({
      machines: ['MacBook-Pro.local', 'MacBook-Pro-2.local', 'Mac.local', 'localhost', 'ubuntu', 'Mac', 'DESKTOP'],
      storedValues: ['postgres', 'admin', '12345678', 'ab1'],
      accounts: [{ name: 'QA', email: ['x', 'gmail.com'].join('@'), api_key: KEY }],
      ownHost: 'localhost',
    });
    assert.deepEqual(list.folded.machine, []);
    assert.deepEqual(list.exact.stored_secret, []);
    assert.deepEqual(list.folded.host, []);
    assert.deepEqual([...list.exact.person, ...list.folded.person], []);
  });
});

describe('a key, wherever it stands', () => {
  for (const text of [
    `const uuid = '${KEY}';`, `Authorization: Bearer ${KEY}`, `OWNMIND_API_KEY=${KEY}`, `"api_key": "${KEY}",`,
    `curl https://mind.example.com/api?key=${KEY}&x=1`, `key:${KEY}.`,
    // Chinese on both sides and no space: "the key is ..., do not change it yet".
    `\u9470\u5319\u662f${KEY}\uff0c\u5148\u4e0d\u8981\u63db`,
  ]) {
    it(text.replace(KEY, '<key>'), () => assert.ok(kinds(text).includes('account_key')));
  }

  it('an id that is nobody\'s key passes', () => {
    assert.deepEqual(kinds("const session = '2fc0ce05-1111-4222-8333-444455556666';"), []);
  });
});

describe('what the person pushing has stored', () => {
  for (const text of [
    'the password is Tr0mbone-91!kettle.', 'postgres://user:Tr0mbone-91!kettle@db.example/app', "pw='Tr0mbone-91!kettle'",
    // "password: ... (test machine)", with full-width signs.
    '\u5bc6\u78bc\uff1aTr0mbone-91!kettle\uff08\u6e2c\u8a66\u6a5f\uff09',
  ]) {
    it(text.replace('Tr0mbone-91!kettle', '<password>'), () => assert.ok(kinds(text).includes('stored_secret')));
  }

  it('is found in pieces of a longer note, by the words that look like a secret', () => {
    const storedValues = ['host: db1\nuser: reader\npassword: gT7#vLq2xZ9w\nnote: ask before use'];
    assert.deepEqual(kinds('x = "gT7#vLq2xZ9w"', { storedValues }), ['stored_secret']);
    assert.deepEqual(kinds('the user is reader, ask before use', { storedValues }), []);
  });

  it('is found however long it is, and however many signs it has', () => {
    for (const secret of ['k9!m#p2$q7%r4^t8.w1*x3-y5+z6~a7_b8$c9%d1', `Zq7${'vK2nR9tL4wX8'.repeat(25)}`]) {
      for (const text of [secret, `password: "${secret}"`, `TOKEN=${secret}`]) assert.deepEqual(kinds(text, { storedValues: [secret] }), ['stored_secret'], text.slice(0, 40));
    }
  });

  it('is found when Chinese stands right in front of it, here or in the note it is kept in', () => {
    const [label, secret] = ['\u5bc6\u78bc', 'Abc12345xyz'];
    for (const stored of [secret, `${label}${secret}`]) {
      for (const text of [secret, `${label}${secret}`]) assert.deepEqual(kinds(text, { storedValues: [stored] }), ['stored_secret'], `${stored} in ${text}`);
    }
  });

  it('is found by the lines of a key file', () => {
    const line = 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW';
    assert.deepEqual(kinds(`  ${line}`, { storedValues: [`-----BEGIN KEY-----\n${line}\n-----END KEY-----`] }), ['stored_secret']);
  });
});

describe('people', () => {
  for (const text of ["Amelia's machine", 'reported by amelia on Monday', '/srv/amelia/notes', 'amelia-nb', 'AMELIA:',
    // "please let Amelia look", Chinese on both sides.
    '\u8acbAmelia\u770b\u4e00\u4e0b']) {
    it(text, () => assert.ok(kinds(text).includes('person')));
  }

  it('a dash, an arrow or a bullet right beside it is no letter', () => {
    for (const text of ['Amelia\u2014who said so', '\u2022Amelia', 'to\u2192Amelia', '\u2713Amelia\u2026', 'Ren\u00e9\u00b7Amelia']) assert.deepEqual(kinds(text), ['person'], text);
    assert.deepEqual(kinds(`key\u2192${KEY}`), ['account_key']);
    assert.deepEqual(kinds('Am\u00e9lia and \u00dfamelia', { accounts: [{ name: 'Amelia', email: '', api_key: KEY }] }), [], 'letters outside ASCII are letters');
  });

  it('a Chinese name is found inside a sentence, which has no spaces', () => {
    assert.deepEqual(kinds(`\u9019\u500b\u554f\u984c\u662f${HAN_NAME}\u56de\u5831\u7684`), ['person']);
  });

  it('is not found inside another word', () => {
    assert.deepEqual(kinds('Stonewall and Adapter, a milestone'), []);
  });

  it('three letters count only as the name is written: "ada" is in too much code', () => {
    assert.deepEqual(kinds('asked Ada'), ['person']);
    assert.deepEqual(kinds('const ada = 1; ADA compliance'), []);
  });

  it('a name that is an everyday word counts as it is written, not in every "mark" of the code', () => {
    const accounts = [{ name: 'Mark', email: 'q@acme-tours.example', api_key: KEY }];
    assert.deepEqual(kinds('Mark said so', { accounts }), ['person']);
    assert.deepEqual(kinds('mark the page, bookmark it', { accounts }), []);
  });

  const called = (name, email = 'q@acme-tours.example') => ({ accounts: [{ name, email, api_key: KEY }] });
  it('the mailbox name counts too, and its parts', () => {
    assert.ok(kinds('~/amelia.s/work').includes('person'));
    assert.deepEqual(kinds('login amelia.s', called('Q', 'amelia.s@acme-tours.example')), ['person']);
    assert.deepEqual(kinds('Zora said so', called('Q', 'zora.k@acme-tours.example')), ['person']);
    for (const box of ['info', 'mail', 'hr.data', 'zora.marketing']) assert.deepEqual(kinds('more info in the mail, with data for marketing', called('Q', `${box}@acme-tours.example`)), [], box);
    assert.deepEqual(kinds('a max of one mark, kept in the box', called('Q', 'max.mark@acme-tours.example')), [], 'in lower case a short or everyday word is only a word');
  });

  it('a name in two scripts, or of two parts, is found by each of them', () => {
    const both = called(`${HAN_NAME}Zora`);
    assert.deepEqual(kinds(`\u8acb${HAN_NAME}\u770b`, both), ['person']);
    assert.deepEqual(kinds('ask Zora', both), ['person']);
    for (const text of ['ask Zora', 'ask Quill', 'ask Zora-Quill']) assert.deepEqual(kinds(text, called('Zora-Quill')), ['person'], text);
  });

  it('what somebody works on is no name, when an account is called after it', () => {
    for (const thing of ['Laptop', 'Desktop', 'MacBook', 'Mac', 'Dev', 'Office', 'Home', 'Linux']) {
      assert.deepEqual(kinds(`on my ${thing}, ${thing.toLowerCase()} and all`, called(`Zora ${thing}`)), [], thing);
    }
    assert.deepEqual(kinds('ask Zora', called('Zora Laptop')), ['person']);
  });
});

describe('machines and hosts', () => {
  it('a computer name, in any case', () => {
    assert.ok(kinds('seen on amelia-nb01 yesterday').includes('machine'));
  });

  it('as a prompt shows it, without the ending the network gives it', () => {
    for (const machine of ['Amelias-MacBook-Pro.local', 'amelias-macbook-pro.corp.lan', 'Amelias-MacBook-Pro']) {
      for (const text of ['me@Amelias-MacBook-Pro ~ %', 'ssh amelias-macbook-pro', 'Amelias-MacBook-Pro.local']) assert.deepEqual(kinds(text, { accounts: [], machines: [machine] }), ['machine'], `${machine}: ${text}`);
    }
    assert.deepEqual(kinds('an ordinary notebook', { machines: ['Notebook.local'] }), [], 'and then it may be an ordinary word');
  });

  it('the server\'s own domain and everything under it', () => {
    for (const text of ['https://mind.acme-tours.example/x', 'git@git.acme-tours.example:a/b.git', 'ACME-TOURS.example']) {
      assert.ok(kinds(text).includes('host'), text);
    }
    assert.deepEqual(kinds('https://acme-tours-fan.example/'), []);
    assert.deepEqual(kinds('https://mind.harborline.example/x', { ownHost: 'mind.harborline.example' }), ['host'], 'not only the domain the mail goes to');
  });
});

describe('names that are here on purpose', () => {
  it('are taken off the list, and only they', () => {
    const list = prepareList(build(), { publicWords: ['Amelia'] });
    const found = checkLines([{ file: 'a', line: 1, text: 'Amelia Stone, amelia' }], { list });
    assert.deepEqual(found.map((f) => f.value), ['Stone']);
  });
});

describe('what is found is told by kind and place', () => {
  it('one finding per kind and value on a line, with file and line', () => {
    const list = prepareList(build());
    const lines = [{ file: 'x.js', line: 7, text: `// Amelia: ${KEY} ${KEY}` }];
    const found = checkLines(lines, { list });
    assert.deepEqual(found.map(({ kind, file, line }) => ({ kind, file, line })), [
      { kind: 'account_key', file: 'x.js', line: 7 },
      { kind: 'person', file: 'x.js', line: 7 },
    ]);
  });

  it('a list from a newer server than this reads is refused, not half used', () => {
    assert.throws(() => prepareList({ ...build(), version: 2 }), /version/);
    assert.throws(() => prepareList({}), /list/);
  });
});
