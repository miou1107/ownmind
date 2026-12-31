/**
 * Bug report 34 — a name such as `daily-task-…` was taken for an OpenAI key.
 *
 * `task`, `disk`, `desk`, `risk` and `mask` end in `sk`. Followed by a hyphen and twenty more
 * characters, which is what the name of a scheduled job or a file looks like, the tail matched
 * the `sk-` rule: the memory was refused, the commit was blocked, and the reply was masked as
 * `ta[REDACTED]`. A key starts where a word starts, so the rule now asks for that.
 *
 * The second half matters as much as the first: what stands in front of a real key is not always
 * a space, and each form below is one a naive "no letter in front" would have let through.
 *
 * Samples are assembled at run time, and never cut right in front of the `s`: a literal, or a
 * piece that begins with `sk-`, would block the commit that adds this file.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { detectSecretLike } from '../shared/secret-detect.js';
import { redact } from '../hooks/lib/redact.js';

const j = (...parts) => parts.join('');

const NAMES = [
  j('daas-tas', 'k-251-ig-recovery-0105'),
  j('tas', 'k-check-instagram-recovery'),
  j('dis', 'k-cleanup-weekly-2026-12'),
  j('ris', 'k-ant-colony-optimisation-notes'),
  j('docs/tas', 'k-runner-for-the-nightly-build.md'),
];

const KEYS = {
  openai: j('s', 'k-', 'Rk2Vw9Xt4Yb6Nc8Md1Pf3Gh5'),
  openaiProject: j('s', 'k-proj-', 'Rk2Vw9Xt4Yb6Nc8Md1Pf3Gh5'),
  anthropic: j('s', 'k-ant-', 'api03-Rk2Vw9Xt4Yb6Nc8Md1Pf3Gh5'),
};

/** What can stand right in front of a key without being part of a word. */
const IN_FRONT = {
  'nothing': '',
  'a space': 'use ',
  'an equals sign': 'KEY=',
  'a quote': '"key":"',
  'an underscore': 'prod_',
  'a hyphen': 'x-',
  'Chinese': '金鑰',
  'a line break written as \\n': 'use\\n',
  'a URL-encoded =': '?key%3D',
  'an = written as \\u003d': 'key\\u003d',
  'an = written as \\x3d': 'key\\x3d',
  'a return written as \\r': 'use\\r',
  'a tab written as \\t': 'use\\t',
  'a line break written the PowerShell way': 'use`n',
  'an = encoded twice for a URL': '?key%253D',
  'an = in the source of a mail': 'key=3D',
  'a digit': 'key1',
  'a terminal colour': '\u001b[32m',
  'a terminal colour with two codes': '\u001b[1;32m',
  'a terminal colour written as text': '\\u001b[32m',
  'the end of a terminal colour': '\u001b[m',
  'a 24-bit terminal colour': '\u001b[38;2;255;121;198m',
  'what grep --color prints': '\u001b[01;31m\u001b[K',
};

describe('a word that ends in sk is not the start of a key', () => {
  for (const name of NAMES) {
    it(`stores and commits ${name.slice(0, 12)}…`, () => {
      assert.equal(detectSecretLike(`The job is called ${name}, see the card.`, { skip_keyword: true }).detected, false);
    });
    it(`leaves ${name.slice(0, 12)}… readable in a reply`, () => {
      const text = `The job is called ${name}, see the card.`;
      assert.equal(redact(text), text);
    });
  }
});

describe('a real key is still caught, whatever stands in front of it', () => {
  for (const [vendor, key] of Object.entries(KEYS)) {
    for (const [what, before] of Object.entries(IN_FRONT)) {
      it(`${vendor} after ${what}`, () => {
        const found = detectSecretLike(`${before}${key}`, { skip_keyword: true });
        assert.equal(found.rule, vendor === 'anthropic' ? 'regex:anthropic_api_key' : 'regex:openai_api_key');
        assert.equal(found.matched_text, key, 'only the key itself is reported');
        assert.ok(!redact(`${before}${key}`).includes(key), 'masked in a reply');
      });
    }
  }

  it('in the same line as a name that is not one', () => {
    const found = detectSecretLike(`${NAMES[0]} uses ${KEYS.openai}`, { skip_keyword: true });
    assert.equal(found.matched_text, KEYS.openai);
  });
});
