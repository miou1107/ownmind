/**
 * The check in front of the public repository, for the commands an AI runs (v1.33.26).
 *
 * ownmind-iron-rule-check.js calls this before anything else it does with a command. Three kinds of
 * command concern it: a post with `gh`, whose text is checked like that of a push; a push that would go
 * around the check; and the command that lets something through, which goes ahead only when a person has
 * said yes in this conversation. Every other command is none of its business.
 *
 * What does the checking is loaded once it is certain that a text goes to the public repository. From
 * there on an error stops the command.
 */

import { readCredentials } from '../../shared/helpers.js';
import { t } from './i18n.js';
import { approvalsIn, personSaidYes } from './public-check-approval.js';
import { skipsTheCheck, whatGhPosts } from './public-check-gh.js';
import { repositoryName } from './public-check-git.js';

/** Claude Code runs the command anyway once its hook has taken ten minutes. */
const LONGEST_MS = 5 * 60 * 1000;

function inTime(work, ms) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`it was not done after ${Math.round(ms / 60_000)} minutes`)), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

const LETS_THROUGH = /ownmind-public-check\.js["']?\s+--allow[\s=]+["']?([0-9a-f]{8})\b/g;

/**
 * @param {object} opts
 * @param {string} opts.command
 * @param {string} opts.cwd where the command starts
 * @param {string} [opts.transcriptPath] of the conversation a person takes part in; a helper agent has none
 * @param {string} opts.stateDir
 * @returns {Promise<null|{ userLine: string, reason: string }>} null: go on. Otherwise the command is not
 *   to run, with what the person and what the AI is told.
 */
export async function beforeCommand({ command, cwd, transcriptPath, stateDir, longestMs = LONGEST_MS }) {
  for (const [, id] of command.matchAll(LETS_THROUGH)) {
    const approvals = approvalsIn(stateDir);
    const asked = approvals.question(id);
    // The command itself says when there is no such question.
    if (!asked) continue;
    const message = personSaidYes({ transcriptPath, askedAt: asked.askedAt });
    if (!message || !approvals.confirm(id, { message })) {
      return {
        userLine: t('public.allow.notYet'),
        reason: '[OwnMind] Only a person can let this through, and nobody has said yes to it yet; a yes to one question does not count for another. Tell them what kind of thing was found and where, ask whether it may be public, and run this command after they have typed their answer; what they pick in a question box does not count. If they are not in this conversation, they can run it in a terminal.',
      };
    }
  }

  const name = repositoryName();
  if (skipsTheCheck({ command, cwd, name })) {
    return {
      userLine: t('public.skipsTheCheck'),
      reason: '[OwnMind] This push would go to the public repository without the check in front of it. Push without --no-verify and without setting core.hooksPath. When the check stops something, it says what to do.',
    };
  }

  const post = whatGhPosts({ command, cwd, name });
  if (!post) return null;
  if (post.refused) return { userLine: t('public.cannotRead'), reason: `[OwnMind] This goes to a public repository, so its text is read before it is posted. ${post.refused}` };

  try {
    const { checkPublic } = await import('./public-check.js');
    const { forTheAi, forThePerson } = await import('./public-check-report.js');
    const { stopped, id } = await inTime(checkPublic({
      pieces: post.pieces, stateDir, credentials: readCredentials(), listRequired: false,
    }), longestMs);
    if (!stopped.length) return null;
    const userLine = forThePerson(stopped, { id });
    return { userLine, reason: `${userLine}\n\n${forTheAi(stopped, { id, how: 'post' })}` };
  } catch (err) {
    const userLine = t('public.broken', { reason: String(err?.message || err).split('\n')[0] });
    return { userLine, reason: `${userLine}\nThe command did not run. Nothing was posted.` };
  }
}
