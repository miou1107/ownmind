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
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redact } from './redact.js';
import { resolveClaudeBin } from './resolve-claude-bin.js';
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
 * The smallest model that can do this job, because it runs on every checked turn.
 *
 * Judging a reply against written rules is a reading task, not a reasoning one, and the user
 * pays for the difference out of their own quota. haiku takes 150s on a real turn (9 rules,
 * 12,349 characters); a larger model on the same payload would be minutes, on every reply.
 */
const DEFAULT_MODEL = 'haiku';

/**
 * The fast tier of Gemini, for machines whose owner chose agy as the judge (~/.ownmind/judge.json).
 * Measured 2026-10-02 on the owner's Mac against a real rule: gemini-3.8-flash-low answered in
 * about 5 seconds and caught the violation; flash-medium took 26 to 51 seconds for the same call.
 */
const DEFAULT_AGY_MODEL = 'gemini-3.8-flash-low';

/** How much of an unusable answer to keep, so the next one can be diagnosed from the log. */
const EXCERPT_CHARS = 200;

/**
 * Ask the user's own model one question and hand back what it printed.
 *
 * Shared by the rule check and the evidence check (evidence-judge.js), so there is one place that
 * knows how the CLI is started, kept from recursing, timed out and diagnosed.
 *
 * @returns {Promise<{stdout: string}|{outcome: 'failed', failure: string, reason: string}>}
 */
export async function askLocalModel({
  system,
  prompt,
  model,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  claudeBin = 'claude',
  cli = 'claude',
  agyBin = 'agy',
  spawnImpl = spawn,
}) {
  const useAgy = cli === 'agy';
  const chosenModel = model || (useAgy ? DEFAULT_AGY_MODEL : DEFAULT_MODEL);
  const argv = [
    '-p',
    '--model', chosenModel,
    // Named, not left to the default. A judge that can edit files is not a judge, and an
    // empty tool list is also the fastest possible start: there is nothing to load.
    '--allowed-tools', '',
    // --allowed-tools only pre-approves; the read-only tools (Read, Grep, Glob) need no
    // approval and stayed available, so text in the judged reply could have asked the judge to
    // read files. --tools '' removes the built-in tools themselves.
    '--tools', '',
    // The flag this whole thing turned out to depend on. Without it the nested CLI loads the
    // user's own environment — their CLAUDE.md, their rules, their skills, and OwnMind's own
    // hooks. Measured on the first real run: asked to audit a reply against rule 795, it read
    // 795 as applying to ITSELF and answered
    //
    //     問題在第 42 行。\n\n**Why I made the mistake:** I added an explanatory header…
    //
    // — the assistant apologising, not the judge judging. Unparseable, and it would have been
    // recorded as a check that failed for no discoverable reason.
    //
    // The second half is worse and does not show up as an error at all: OwnMind's Stop hook
    // is registered globally, so a judge launched from a Stop hook would fire another Stop
    // hook, which would launch another judge. Safe mode is what keeps this from recursing.
    // Auth and model selection still work, which is all a judge needs.
    '--safe-mode',
    // Nothing here is a conversation worth resuming, and one file per checked turn adds up.
    '--no-session-persistence',
    '--system-prompt', system,
  ];

  let result;
  try {
    // Windows keeps the CLI in a shape node cannot spawn directly — see resolve-claude-bin.js.
    // Off Windows this hands the name straight back, so there is one code path everywhere.
    if (useAgy) {
      // agy takes its prompt as the -p value and has no system-prompt flag, so the judging
      // instructions travel in front of it. The reply being judged is untrusted text handed to
      // an agent that can use tools, so it runs in plan mode, sandboxed, from an empty folder of
      // its own that is removed afterwards. It goes through the same Windows resolution as
      // claude: an npm-installed agy would be a .cmd shim node cannot spawn either, and the
      // Windows CI runs a .cmd fake of it.
      const agyArgv = [
        '--model', chosenModel,
        '--mode', 'plan',
        '--sandbox',
        '--output-format', 'text',
        '-p', `${system}\n\n${prompt}`,
      ];
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownmind-judge-'));
      try {
        const { command, prefixArgs } = resolveClaudeBin(agyBin);
        result = await run(spawnImpl, command, [...prefixArgs, ...agyArgv], '', timeoutMs, workDir);
      } finally {
        try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* temp folder */ }
      }
    } else {
      const { command, prefixArgs } = resolveClaudeBin(claudeBin);
      // Started from an empty folder of its own, like agy: with no tools it has nothing to read
      // anyway, and the project it was launched beside is not where a judge belongs.
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownmind-judge-'));
      try {
        result = await run(spawnImpl, command, [...prefixArgs, ...argv], prompt, timeoutMs, workDir);
      } finally {
        try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* temp folder */ }
      }
    }
  } catch (err) {
    // Three different states, three different sentences. ENOENT and `not-found` are the CLI
    // genuinely not being here. `shim-*` is the opposite — it IS here, in a form this cannot
    // launch — and calling that "not installed" is the wrong repair, which is precisely the
    // defect this branch was rewritten for: on Windows every judge run reported a missing
    // install on machines that had one.
    const shimFailure = err?.code === 'shim-unknown' || err?.code === 'shim-unreadable';
    const noCli = !shimFailure && (err?.code === 'ENOENT' || err?.code === 'not-found');
    const binName = useAgy ? agyBin : claudeBin;
    return {
      outcome: 'failed',
      failure: shimFailure ? 'bad-cli-shape' : noCli ? 'no-cli' : 'spawn',
      reason: noCli
        ? `${binName} is not on this machine`
        : shimFailure
          ? `${binName} is installed but cannot be started from here: ${err.message}`
          : `could not start ${binName}: ${err?.message || err}`,
    };
  }

  if (result.timedOut) {
    return {
      outcome: 'failed',
      failure: 'timeout',
      reason: `the judge did not answer within ${timeoutMs}ms`,
    };
  }
  if (result.code !== 0) {
    // A CLI that refuses is not a CLI that is missing, and one particular refusal is worth
    // separating: measured 2026-08-16, a machine whose Claude Code is not signed in exits 1
    // with "Not logged in · Please run /login". Left in the general bucket the user is told to
    // re-run the OwnMind update script — which installs OwnMind and cannot log anybody in, so
    // they would be given a repair that cannot work, every tenth turn, indefinitely.
    // A login that has expired is the same repair as no login at all. Measured 2026-10-02:
    // from 2026-08-19 the owner's Mac answered "Failed to authenticate: OAuth session expired
    // and could not be refreshed" 3,470 times, every one filed under the generic refusal.
    // Matched on the OAuth wording only: "Failed to authenticate" alone is also what a bad API
    // key or a 401 from a proxy prints, and signing in repairs neither.
    const said = `${result.stderr || ''}\n${result.stdout || ''}`;
    // Claude Code's wording only. agy signs in differently and says so differently.
    const loggedOut = !useAgy && /not logged in|please run \/login|oauth session expired/i.test(said);
    return {
      outcome: 'failed',
      failure: loggedOut ? 'not-logged-in' : 'exit',
      reason: `the judge exited ${result.code}: ${excerpt(result.stderr || result.stdout)}`,
    };
  }

  return { stdout: result.stdout };
}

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

  const answer = await askLocalModel({
    system: JUDGE_SYSTEM,
    prompt: buildJudgeUserPrompt({ rules, assistantText, userPrompts }),
    model, timeoutMs, claudeBin, cli, agyBin, spawnImpl,
  });
  if (answer.outcome === 'failed') return done(answer);
  const result = answer;

  const parsed = parseJudgeAnswer(result.stdout);
  const { verdicts, parseFailed } = normaliseVerdicts(parsed);
  if (!parsed || parseFailed) {
    return done({
      outcome: 'failed',
      failure: 'unparseable',
      reason: `the judge did not answer in the shape it was asked for: ${excerpt(result.stdout)}`,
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

function excerpt(text) {
  return String(text ?? '').trim().slice(0, EXCERPT_CHARS);
}

/**
 * Spawn, feed stdin, collect stdout, and stop it if it overruns.
 *
 * Rejects only when the process could not be started at all; anything the process itself does
 * — including exiting non-zero — comes back as a result for the caller to classify.
 */
function run(spawnImpl, bin, argv, stdin, timeoutMs, cwd) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      // windowsHide: the runner above this has no console (it is detached), so on Windows the
      // CLI would otherwise be handed a fresh visible one — a window per reply.
      child = spawnImpl(bin, argv, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, ...(cwd && { cwd }) });
    } catch (err) {
      reject(err);
      return;
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }, timeoutMs);

    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(arg);
    };

    child.stdout?.on('data', (d) => { stdout += d; });
    child.stderr?.on('data', (d) => { stderr += d; });
    child.on('error', (err) => finish(reject, err));
    child.on('close', (code) => finish(resolve, { code, stdout, stderr, timedOut }));

    // EPIPE if the child died before reading — which the close handler above already covers,
    // so it must not become an unhandled error here.
    child.stdin?.on('error', () => {});
    child.stdin?.end(stdin);
  });
}
