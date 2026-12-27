/**
 * One question to an AI on this computer, spent from the user's own subscription.
 *
 * Taken out of local-judge.js in v1.33.26, when a second check needed the same thing. How the
 * command line tool is found, started, kept from doing anything but answer, and stopped is in here;
 * what is asked and what the answer means is the caller's.
 *
 * Every way it can fail comes back as a failure with a name. None of them may look like an answer.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveClaudeBin } from './resolve-claude-bin.js';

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

/** How much of a refusal to keep, so the next one can be diagnosed from the log. */
const EXCERPT_CHARS = 200;

/**
 * @param {object}   opts
 * @param {string}   opts.system     the instructions, kept apart from what is asked about
 * @param {string}   opts.prompt
 * @param {string}   [opts.model]
 * @param {number}   opts.timeoutMs
 * @param {string}   [opts.cli]      'claude' or 'agy' (~/.ownmind/judge.json)
 * @param {string}   [opts.claudeBin] overridable so tests do not spend 18s and real quota
 * @param {string}   [opts.agyBin]
 * @param {string}   [opts.who]      what the failure messages call it
 * @param {Function} [opts.spawnImpl]
 * @returns {Promise<{answer: string|null, failure: string|null, reason: string|null, latencyMs: number}>}
 */
export async function askLocalAi({
  system, prompt, model, timeoutMs, cli = 'claude', claudeBin = 'claude', agyBin = 'agy', who = 'the judge', spawnImpl = spawn,
}) {
  const useAgy = cli === 'agy';
  const chosenModel = model || (useAgy ? DEFAULT_AGY_MODEL : DEFAULT_MODEL);
  const startedAt = Date.now();
  const done = (out) => ({ answer: null, failure: null, reason: null, latencyMs: Date.now() - startedAt, ...out });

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
    return done({
      failure: shimFailure ? 'bad-cli-shape' : noCli ? 'no-cli' : 'spawn',
      reason: noCli
        ? `${binName} is not on this machine`
        : shimFailure
          ? `${binName} is installed but cannot be started from here: ${err.message}`
          : `could not start ${binName}: ${err?.message || err}`,
    });
  }

  if (result.timedOut) {
    return done({
      failure: 'timeout',
      reason: `${who} did not answer within ${timeoutMs}ms`,
    });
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
    return done({
      failure: loggedOut ? 'not-logged-in' : 'exit',
      reason: `${who} exited ${result.code}: ${excerpt(result.stderr || result.stdout)}`,
    });
  }

  return done({ answer: result.stdout });
}

export function excerpt(text) {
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

    const kill = () => { try { child.kill('SIGKILL'); } catch { /* already gone */ } };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    // When this process ends first, the timer goes with it and nothing else would stop the child.
    process.once('exit', kill);

    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.removeListener('exit', kill);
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
