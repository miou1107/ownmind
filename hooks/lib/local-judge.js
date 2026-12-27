/**
 * The judge, run on this machine against the user's own Claude Code subscription.
 *
 * WHY IT IS HERE AND NOT ON THE SERVER. The owner's standing instruction is that anything
 * OwnMind asks a model to decide is spent from the user's own subscription, never the llm
 * switch. A subscription lives on the machine that holds its credentials, so the judging has
 * to live there too. The switch path was also failing about half the time — 474 of 1006
 * checks, and 6 of 12 direct gateway calls came back `502 All 2 provider attempts failed`.
 *
 * WHAT WAS MEASURED before this was written:
 *
 *   - `claude -p` answers headlessly and spends the subscription
 *   - a bare "reply OK" takes 10.5s, so roughly ten seconds of any run is startup
 *   - a REAL turn, measured against production on 2026-08-16: 9 rules, a 12,349-character
 *     prompt, 150 seconds on haiku. An earlier bench said 18s for "8 rules and a long reply",
 *     and that number was wrong by an order of magnitude — its rule bodies were a fifteenth
 *     the size of the ones this account actually has. It set a 90s ceiling, and the first
 *     live turn after release timed out on it.
 *   - a prompt beginning `---` is parsed as a FLAG. That is not a style preference — it is
 *     how the first probe of this died, with `error: unknown option '--- RULE 795: …'`
 *
 * WHICH IS WHY the prompt goes on stdin, and there is a test that fails if it moves to argv.
 *
 * THE ONE RULE EVERY FAILURE PATH FOLLOWS: a judge that did not run must never come back
 * looking like a reply that broke no rules. An empty violations list is a finding about the
 * reply; `outcome: 'failed'` is a fact about the check. They are different answers and the
 * caller is entitled to tell them apart.
 */

import { spawn } from 'node:child_process';
import { askLocalAi, excerpt } from './ask-local-ai.js';
import { redact } from './redact.js';
import {
  JUDGE_SYSTEM,
  buildJudgeUserPrompt,
  parseJudgeAnswer,
  normaliseVerdicts,
} from '../../shared/judge-prompt.js';

/**
 * Long enough for the slowest measured run, and no longer.
 *
 * 90s at first, from a bench that judged ONE rule. The first turn after the release timed out
 * on it. Measured against production on 2026-08-16, on a real turn of a real account: the
 * server selected 9 rules, the prompt came to 12,349 characters, and haiku took 150 seconds.
 * The earlier 18s and 57s figures were a payload a fifteenth of that size.
 *
 * 300s is that measurement with room for a turn that matches more rules than nine. Nobody
 * waits on this — the caller starts it and returns — so the budget exists to stop a wedged
 * process living forever, not to keep a user's attention, and erring long costs nothing while
 * erring short costs the check itself.
 */
export const DEFAULT_TIMEOUT_MS = 300_000;

/**
 * Judge one reply against the rules the server said apply to it.
 *
 * @param {object}   opts
 * @param {Array}    opts.rules           from the server's select-only response; each needs
 *                                        `id` and `judgeText`
 * @param {string}   opts.assistantText   the reply being audited
 * @param {string[]} [opts.userPrompts]
 * @param {string}   [opts.model]
 * @param {number}   [opts.timeoutMs]
 * @param {string}   [opts.claudeBin]     overridable so tests do not spend 18s and real quota
 * @param {Function} [opts.spawnImpl]
 * @returns {Promise<{outcome: 'clean'|'violation'|'skipped'|'failed',
 *                    violations: Array, failure?: string, reason?: string, latencyMs: number}>}
 */
export async function judgeLocally({
  rules,
  assistantText,
  userPrompts = [],
  model,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  claudeBin = 'claude',
  cli = 'claude',
  agyBin = 'agy',
  spawnImpl = spawn,
  // Values the caller knows are secret (the OwnMind key it holds), masked in what goes back.
  secrets = [],
} = {}) {
  const startedAt = Date.now();
  const done = (out) => ({ violations: [], latencyMs: Date.now() - startedAt, ...out });

  // No rules applied to this turn. Launching the CLI to be told so costs the user ~18s of
  // their own quota for an answer already known — and calling the result "clean" would claim
  // a check that never happened.
  if (!Array.isArray(rules) || rules.length === 0) return done({ outcome: 'skipped' });

  const prompt = buildJudgeUserPrompt({ rules, assistantText, userPrompts });
  const asked = await askLocalAi({ system: JUDGE_SYSTEM, prompt, model, timeoutMs, cli, claudeBin, agyBin, spawnImpl });
  if (asked.failure) return done({ outcome: 'failed', failure: asked.failure, reason: asked.reason });

  const parsed = parseJudgeAnswer(asked.answer);
  const { verdicts, parseFailed } = normaliseVerdicts(parsed);
  if (!parsed || parseFailed) {
    return done({
      outcome: 'failed',
      failure: 'unparseable',
      reason: `the judge did not answer in the shape it was asked for: ${excerpt(asked.answer)}`,
    });
  }

  // The judge quotes the reply back as evidence, and that quote goes to the server when the
  // audit row is closed. The reply itself is redacted on the way out — this is the same text
  // arriving by a second road, so it gets the same treatment. Without it, a reply containing
  // `api_key=…` on the line a rule was broken on would send that line verbatim.
  const safe = (v) => ({ ...v, evidence: redact(v.evidence, { secrets }), fix: redact(v.fix, { secrets }) });

  const byId = new Map(rules.map((r) => [r.id, r]));
  const violations = verdicts
    .filter((v) => v.violated && byId.has(v.ruleId))
    .map((v) => {
      const rule = byId.get(v.ruleId);
      return {
        ruleId: v.ruleId,
        ruleType: rule.type || null,
        // From the rule, never from the model. A judge inventing a title would put words the
        // user never wrote into a message telling them their rule was broken.
        ruleTitle: rule.title || '',
        ruleCode: rule.code || null,
        evidence: redact(v.evidence, { secrets }),
        fix: redact(v.fix, { secrets }),
      };
    });

  return done({
    outcome: violations.length > 0 ? 'violation' : 'clean',
    violations,
    verdicts: verdicts.map(safe),
  });
}
