/**
 * A command in Claude Code that would write to the public repository (v1.33.26): the hook as it is
 * registered, with the payload Claude Code sends, as its own process against the real route.
 *
 * Read only from the outside: a denial is one JSON on stdout with both pairs of fields, and everything
 * else is the command going ahead.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { COLLEAGUE, publicCheckHome } from './helpers/public-check-home.js';

async function home(opts) {
  const h = await publicCheckHome(opts);
  h.remote('origin');
  h.commit('start', { 'post.md': `fine\nask ${COLLEAGUE}\n`, 'clean.md': 'fine\nalso fine\n' });
  /** What Claude Code would do with this command. */
  h.before = async (command, { said, ...more } = {}) => {
    const transcript = path.join(h.root, 'talk.jsonl');
    if (said) {
      fs.writeFileSync(transcript, `${JSON.stringify({
        type: 'user', uuid: 'a1b2c3d4-0000-4000-8000-000000000001', timestamp: new Date().toISOString(), origin: { kind: 'human' }, message: { role: 'user', content: said },
      })}\n`);
    }
    const r = await h.run(process.execPath, [path.join(h.installed, 'hooks/ownmind-iron-rule-check.js')], {
      input: JSON.stringify({
        session_id: 's-1', transcript_path: transcript, cwd: h.repo, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, ...more,
      }),
    });
    assert.equal(r.status, 0, r.stderr);
    const answer = r.stdout.trim() ? JSON.parse(r.stdout) : {};
    const out = answer.hookSpecificOutput ?? {};
    if (out.permissionDecision !== 'deny') return { goes: true, said: answer.systemMessage ?? '' };
    assert.deepEqual([answer.decision, answer.reason], ['block', out.permissionDecisionReason]);
    return { goes: false, person: answer.systemMessage, ai: answer.reason };
  };
  return h;
}

describe('a command', { concurrency: 2 }, () => {

describe('a post to the public repository', () => {
  it('goes ahead when nothing is found, and the AI has read it', async () => {
    const h = await home();
    assert.equal((await h.before('gh pr create --title "a change" --body-file clean.md')).goes, true);
    assert.equal(h.aiRead(), '=== gh pr create --title\n[1] a change\n=== clean.md\n[2] fine\n[3] also fine');
  });

  it('is stopped by a colleague\'s name, with the place and the way on, and without the name', async () => {
    const h = await home();
    const r = await h.before('gh pr create --title "a change" --body-file post.md');
    assert.equal(r.goes, false);
    assert.match(r.person, /a colleague's name: post\.md:2/);
    assert.match(r.person, /reply "yes"/);
    assert.match(r.ai, /--allow [0-9a-f]{8}/);
    assert.doesNotMatch(r.person + r.ai + h.aiRead(), new RegExp(COLLEAGUE, 'i'));
  });

  it('is stopped by what the AI marks', async () => {
    const h = await home({ says: '{"findings":[{"line":2,"what":"customer"}]}' });
    const r = await h.before('gh issue comment 5 --body-file clean.md');
    assert.match(r.person, /something about a customer or partner: clean\.md:2/);
  });

  it('waits for a text that is not settled, and says what to do instead', async () => {
    const h = await home();
    const r = await h.before('gh pr create --title x --body "$BODY"');
    assert.match(r.person, /cannot be read beforehand/);
    assert.match(r.ai, /Write the text to a file first/);
  });

  it('is stopped when the list or the AI cannot be had', async () => {
    const h = await home({ says: 'Looks fine!' });
    assert.match((await h.before('gh issue comment 5 --body-file clean.md')).person, /text the AI has not read: clean\.md:1/);
    h.server.status = 500;
    assert.match((await h.before('gh label create odd')).person, /names, keys and passwords that were not compared/);
  });

  it('from an account without a list: shapes are looked at, and no AI is spent', async () => {
    const h = await home({ role: 'user' });
    assert.equal((await h.before('gh issue create --title "it breaks" --body-file post.md')).goes, true);
    assert.equal(h.aiRead(), null);
    fs.writeFileSync(path.join(h.repo, 'mail.md'), `write to ${['jo', 'corp-mail.dev'].join('@')}\n`);
    assert.match((await h.before('gh issue create --title "it breaks" --body-file mail.md')).person, /an e-mail address: mail\.md:1/);
  });
});

describe('a command that is none of its business', () => {
  it('goes ahead, and the server is not asked', async () => {
    const h = await home();
    h.git('remote', 'set-url', 'origin', 'https://github.com/acme/app.git');
    for (const command of ['ls', 'gh pr view 5', `gh pr comment 5 -b "ask ${COLLEAGUE}"`, 'git push --no-verify']) assert.equal((await h.before(command)).goes, true, command);
    assert.equal(h.server.asked, 0);
  });
});

describe('around the check', () => {
  it('git push --no-verify is stopped, and the usual push is not', async () => {
    const h = await home();
    const r = await h.before('git push --no-verify origin main');
    assert.match(r.person, /without the check/);
    assert.match(r.ai, /without --no-verify/);
    assert.equal((await h.before('git push origin main')).goes, true);
    assert.equal((await h.before('git -c core.hooksPath=/dev/null push origin main')).goes, false);
  });
});

describe('ahead of every other way out', () => {
  it('a rule that lets the command pass does not let it past the check', async () => {
    const h = await home();
    const text = 'Comments are written in plain words.';
    const guard = {
      id: 7, kind: 'action', title: 'comments', triggers: ['send'], applies_pattern: 'gh\\s+pr\\s+comment', checks: [],
      read_required: false, ask_first: false, rule_text: text, rules_hash: createHash('sha256').update(text).digest('hex'),
    };
    fs.mkdirSync(path.join(h.home, '.ownmind/cache'), { recursive: true });
    fs.writeFileSync(path.join(h.home, '.ownmind/cache/enforcement.json'), JSON.stringify({ selectors: [], guards: [guard], injectables: [] }));
    assert.equal((await h.before('gh pr comment 5 --body-file post.md')).goes, false);
    assert.equal((await h.before('gh pr comment 5 --body-file clean.md')).goes, true);
  });
  it('a computer that lost its account still checks', async () => {
    const h = await home();
    fs.rmSync(path.join(h.home, '.claude.json'));
    const r = await h.before('gh issue comment 5 --body-file clean.md');
    assert.equal(r.goes, false);
    assert.match(r.person, /names, keys and passwords that were not compared/);
  });
});

describe('when the check is broken', () => {
  const without = async (...files) => { const h = await home(); for (const f of files) fs.rmSync(path.join(h.installed, f)); return h; };
  it('what goes to the public repository is stopped, and says why', async () => {
    await Promise.all(['shared/public-check.js', 'hooks/lib/public-check-report.js', 'hooks/lib/public-check-gh.js', 'hooks/lib/public-check-command.js'].map(async (file) => {
      const h = await without(file);
      const r = await h.before('gh pr comment 5 -b "two words"');
      assert.equal(r.goes, false, file);
      assert.match(r.person, /could not finish checking/, file);
      assert.equal((await h.before('gh pr view 5 && gh pr comment 5 -b "two words"')).goes, false, 'looking first changes nothing');
    }));
  });
  it('where the command runs is known from the session when the command does not say it', async () => {
    const h = await without('hooks/lib/public-check-command.js');
    h.env.CLAUDE_PROJECT_DIR = h.repo;
    assert.equal((await h.before('gh pr comment 5 -b "two words"', { cwd: '' })).goes, false);
  });
  it('everything else goes on', async () => {
    const h = await without('hooks/lib/public-check-command.js');
    assert.equal((await h.before('gh pr view 5')).goes, true);
    h.git('remote', 'set-url', 'origin', 'https://github.com/acme/app.git');
    assert.equal((await h.before('gh pr comment 5 -b "two words"')).goes, true);
  });
});

describe('a yes', () => {
  /** A push that was stopped: the question it left behind, and what is typed to let it through. */
  async function stoppedPush() {
    const h = await home();
    h.commit(`thanks ${COLLEAGUE}`);
    const { status, stderr } = await h.push('-q', 'origin', 'main');
    assert.notEqual(status, 0);
    const command = stderr.match(/node \S+ --allow [0-9a-f]{8}/)[0];
    return { h, command, runIt: () => h.run('sh', ['-c', command]) };
  }

  it('of a person lets this through, and the push goes out', async () => {
    const { h, command, runIt } = await stoppedPush();
    assert.equal((await h.before(command, { said: 'yes' })).goes, true);
    const allowed = await runIt();
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.match(allowed.stderr, /You agreed that/);
    const pushed = await h.push('-q', 'origin', 'main');
    assert.equal(pushed.status, 0, pushed.stderr);
  });

  it('is not made up by the AI, given to something else, or passed on to a helper agent', async () => {
    const { h, command, runIt } = await stoppedPush();
    for (const [why, more] of [['nobody spoke', {}], ['a question', { said: 'why?' }], ['a helper agent', { said: 'yes', agent_id: 'a-1' }]]) {
      const r = await h.before(command, more);
      assert.equal(r.goes, false, why);
      assert.match(r.person, /You have not said yes/, why);
    }
    assert.equal((await runIt()).status, 1);
    assert.notEqual((await h.push('-q', 'origin', 'main')).status, 0);
  });

  it('answers one question, not the next one as well', async () => {
    const h = await home();
    const toAllow = async (post) => (await h.before(post)).ai.match(/node \S+ --allow [0-9a-f]{8}/)[0];
    const [first, second] = [await toAllow('gh issue comment 5 --body-file post.md'), await toAllow(`gh issue comment 5 -b "ask ${COLLEAGUE}, ${['jo', 'corp-mail.dev'].join('@')}"`)];
    assert.notEqual(first, second);
    assert.equal((await h.before(first, { said: 'yes' })).goes, true);
    assert.equal((await h.before(second)).goes, false);
  });

  it('works for a post as well', async () => {
    const h = await home();
    const post = 'gh issue comment 5 --body-file post.md';
    const command = (await h.before(post)).ai.match(/node \S+ --allow [0-9a-f]{8}/)[0];
    assert.equal((await h.before(command, { said: '\u53ef\u4ee5' })).goes, true);
    assert.equal((await h.run('sh', ['-c', command])).status, 0);
    assert.equal((await h.before(post)).goes, true);
  });
});

});
