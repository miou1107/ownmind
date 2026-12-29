/**
 * OwnMind Shared Helpers.
 *
 * Pure-function module, zero external deps. Shared by hooks and MCP.
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import { createRequire } from 'module';

// ============================================================
// Constants
// ============================================================

export const SOURCE_PATTERNS = [/^src\//, /^mcp\//, /^hooks\//, /^shared\//];

const HOME = os.homedir();
const DEFAULT_SETTINGS_PATH = path.join(HOME, '.claude', 'settings.json');

// ============================================================
// Functions
// ============================================================

/**
 * Strip a leading UTF-8 BOM (﻿) from a string.
 * v1.17.12: the Windows installer (PS 5.1) writes JSON with
 * `Set-Content -Encoding UTF8`, which prepends a BOM that crashes
 * Node's JSON.parse.
 */
function stripBom(s) {
  return typeof s === 'string' && s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s;
}

/**
 * Safely read a JSON file; returns null on failure. Tolerates UTF-8 BOM.
 */
export function readJsonSafe(filePath) {
  try {
    return JSON.parse(stripBom(fs.readFileSync(filePath, 'utf8')));
  } catch {
    return null;
  }
}

/**
 * Filter to source files matching the configured patterns.
 */
export function getChangedSourceFiles(files, patterns = SOURCE_PATTERNS) {
  return files.filter(f =>
    patterns.some(p => p.test(f))
  );
}

/**
 * Read the MCP client version.
 */
export function getClientVersion() {
  try {
    // Single source of truth: the root package.json version field.
    // v1.17.12 same stripBom guard against BOM emitted by Windows editors.
    const pkg = JSON.parse(stripBom(fs.readFileSync(path.join(HOME, '.ownmind', 'package.json'), 'utf8')));
    return pkg.version || '?';
  } catch {
    return '?';
  }
}

/**
 * Which AI tool is hosting this MCP process.
 *
 * v1.26.67 — this rule used to be written out three times, and one copy dropped
 * `OWNMIND_TOOL`: the variable `install.sh` actually writes into the Cursor MCP config.
 * Nothing in this repository has ever set `OWNMIND_CLIENT_TOOL`, so the copy that read
 * only that variable always resolved to `claude-code`. It was the copy used for the
 * heartbeat, the `x-ownmind-tool` header and the session log.
 *
 * `collector_heartbeat` is UNIQUE (user_id, tool), so a Cursor heartbeat labelled
 * `claude-code` lands on top of the row the claude-code scanner maintains and replaces
 * its machine, version and os. Two tools on one machine become one row that reports
 * whichever wrote last.
 *
 * An empty value counts as unset: an empty `tool` would create a row no report groups
 * by and no human recognises.
 *
 * @param {object} [env] — defaults to process.env
 * @returns {string}
 */
/**
 * v1.26.98 — the name of the project the caller is working in, or null.
 *
 * The team page has a "most common project" column that was blank for most people. The
 * reason was not that the value is unknown: `mcp/index.js` has computed it since v1.17.37
 * and puts it on the session log the AI writes. It just never travelled with anything else.
 *
 * When the AI does not call `ownmind_log_session` — which, measured on 2026-08-07, is most
 * sessions, including 76 of one heavy user's 95 — the server rebuilds the session from the
 * activity log, and no activity event carried a project. So the column was blank for four
 * people entirely and four fifths of the fifth, and the fix is to send it, not to recover it.
 *
 * **Only the last path segment is returned, never the full path.** A directory name is
 * work context; the path to it says where someone keeps their files, which is not something
 * this product needs in order to group work by project.
 *
 * Returns null at the filesystem root and at the home directory, where the basename would
 * describe the machine's owner rather than any project.
 *
 * @param {object} [env] — defaults to process.env
 * @returns {string|null}
 */
export function resolveProjectName(env = process.env) {
  try {
    const dir = env.CLAUDE_PROJECT_DIR || env.OWNMIND_PROJECT_DIR || process.cwd();
    if (!dir || dir === '/' || dir === os.homedir()) return null;
    const name = path.basename(dir);
    return name && name !== '.' && name !== '/' ? name : null;
  } catch {
    return null;
  }
}

export function resolveClientTool(env = process.env) {
  return env.OWNMIND_TOOL || env.OWNMIND_CLIENT_TOOL || 'claude-code';
}

/**
 * Read OwnMind credentials.
 *
 * v1.26.82 — this used to read `~/.claude/settings.json` and nothing else. On member-5's
 * machine the key is not there: Claude Code keeps MCP config in `~/.claude.json` now, and
 * his key arrives as an `OWNMIND_API_KEY` environment variable. The MCP is handed that
 * environment and kept working, while the usage scanner and both SessionStart hooks — all
 * of which call this function and give up when it returns empty — went silent for weeks
 * and nothing said so.
 *
 * Delegates to `resolve-credentials.cjs` so the installer's self-check and these hooks
 * cannot drift apart on the answer. Explicitly passing `settingsPath` keeps the old
 * single-file behaviour, which is what the existing tests pin.
 *
 * @param {string} [settingsPath] — when given, only this file is read (legacy behaviour)
 */
export function readCredentials(settingsPath) {
  if (settingsPath === undefined) {
    const { resolveCredentials } = createRequire(import.meta.url)('../scripts/install-helpers/resolve-credentials.cjs');
    const r = resolveCredentials();
    return { apiKey: r.apiKey, apiUrl: r.apiUrl, source: r.source, background_safe: r.background_safe };
  }
  try {
    // v1.17.12 — stripBom guards against BOM-prefixed JSON written by
    // Windows PS 5.1 `Set-Content -Encoding UTF8`. Without stripBom,
    // Bob/Alice's scanner throws here, gets caught into empty creds,
    // exits early, and Admin sees "not installed" + zero usage.
    const s = JSON.parse(stripBom(fs.readFileSync(settingsPath, 'utf8')));
    const env = s.mcpServers?.ownmind?.env || {};
    return { apiKey: env.OWNMIND_API_KEY || '', apiUrl: env.OWNMIND_API_URL || '' };
  } catch {
    return { apiKey: '', apiUrl: '' };
  }
}

/**
 * Detect the trigger type from a PreToolUse hook command.
 *
 * This is the only copy, and now the only route into it: ownmind-iron-rule-check.js imports it,
 * on every platform. Until v1.30.26 a shell twin shelled out to hooks/ownmind-detect-trigger.js
 * to reach the same function; both that hook and that wrapper are deleted. Adding a pattern
 * here changes every platform at once, and there is no second list to forget.
 *
 * Order matters and is load-bearing: the first match wins, and a command can belong to two
 * families — `docker compose up -d && rm -rf ./old` is a deploy, not a delete.
 *
 * issue #92: the shell hook used to carry its own hand-transcribed grep chain. Nothing said
 * the two had to agree and nothing checked, and 7 of 17 sample commands had drifted apart —
 * including `git tag`, which reached no trigger at all on the platforms where the shell copy
 * is the one installed. tests/iron-rule-trigger-parity.test.js still runs both paths for
 * real, so the wrapper and the import are held to the same answers.
 *
 * @param {string} command — bash command
 * @returns {'commit' | 'deploy' | 'delete' | 'install' | null}
 */
export function detectCommandTrigger(command) {
  if (!command) return null;
  // v1.30.30 — every family below matches words, so a search for the words matched too. Search
  // segments are set aside once, here, for all of them; v1.30.29 did it for install alone, and
  // `grep -n "DELETE FROM"` went on putting the delete rule in front of a read. The rest of the
  // line is still read, so `grep -q x f && git commit` is still a commit.
  const acting = withoutSearches(command);
  if (/\bgit\s+(commit|reset|rebase|merge)\b/i.test(acting)) return 'commit';
  if (/\bgit\s+tag\b/i.test(acting)) return 'commit';
  if (/\bgit\s+push\b/i.test(acting)) return 'deploy';
  // issue #92 — `docker stack deploy` is here because the shell copy had it and this one did
  // not. Squaring the two could have gone either way; it went this way because a Swarm deploy
  // is a deploy, and the alternative was to stop recognising it on the platforms that did.
  if (/\b(docker\s+compose\s+(up|build|push)|docker\s+stack\s+deploy|kubectl\s+apply|npm\s+run\s+deploy)\b/i.test(acting)) return 'deploy';
  // v1.26.155 — a release publishes a build, so it belongs with the deploys rather than with
  // the outward sends below, where the rest of the `gh` verbs go.
  if (/\bgh\s+release\s+(create|edit|upload)\b/i.test(acting)) return 'deploy';
  if (/\b(rm\s+-rf|rmdir|Remove-Item|drop\s+table|DELETE\s+FROM)\b/i.test(acting)) return 'delete';
  // v1.26.155 — publishing something where other people will read it.
  //
  // The team standard for this ("run an independent review before anything goes out") was
  // tagged `trigger:send` by its author and nothing has ever asked for that tag, so it has
  // never fired. Measured 2026-08-12: `gh issue create`, `gh issue comment` and `gh pr create`
  // all classified as nothing at all, and an issue was filed that afternoon without the
  // standard appearing.
  //
  // Not folded into `deploy`, though that was the cheaper option. The label is shown to the
  // user, and "This operation is a Deploy procedure" in front of a comment on an issue is the
  // same defect as the `install` label that once appeared over a plain curl and had someone
  // asking what was being installed. Different operation, different name.
  //
  // Narrow on purpose: creating or replying, not reading. `gh issue list` and `gh pr view`
  // send nothing. `gh release create` is deliberately with the deploys above instead — it
  // publishes a build, and calling that "outward send" would be the same mislabelling in the
  // other direction.
  if (/\bgh\s+(issue|pr)\s+(create|comment|edit|review|close|reopen)\b/i.test(acting)
    || /\bgit\s+send-email\b/i.test(acting)) return 'send';
  // v1.26.132 — last, so no command that already had a trigger changes classification.
  //
  // Install and credential work had no trigger at all, which meant the two rules written
  // for it were unreachable: one says "the install script reporting success does not
  // count, go and read the config file", the other says a silenced failure in a setup
  // script is a defect. Both were tagged `trigger:install` by their author and nothing
  // ever asked for that tag.
  //
  // Matched narrowly on purpose. `npm install` and `pip install` are excluded: a reminder
  // in front of every dependency install is one the user learns to scroll past, and
  // neither rule is about fetching packages. A bare `token` is excluded too — it matches
  // ordinary prose like "token count" — where API_KEY and credential do not.
  //
  // v1.30.29 — these match words, so a search for the word matched too: `grep -rn credentials`
  // put both rules in front of a command that ran nothing and touched no key. `acting` above
  // is what they read.
  //
  // v1.30.33 — and the script's name alone matched anywhere on the line, so `cat install.sh`
  // and `sed -n 1,40p scripts/update.sh` were installs too. Now the script has to be what a
  // segment runs: first word, or the argument of bash / source / powershell -File / & / sudo.
  if (commandSegments(command).some((s) => !SEARCH_SEGMENT.test(s) && RUNS_INSTALL_SCRIPT.test(s))) return 'install';
  // A downloaded installer is run by piping it into a shell, so there the name is not first.
  if (NAMES_INSTALL_SCRIPT.test(acting) && PIPED_INTO_SHELL.test(command)) return 'install';
  // Not `\bAPI[_-]?KEY\b`: an underscore is a word character, so `\b` does not exist between
  // the `D` and the `A` of OWNMIND_API_KEY — the prefixed form every real env var uses, and
  // the one this rule is about, was the one shape that regex could not see. Guard on a
  // non-letter instead, which still refuses `therapy_keys` and friends.
  //
  // 2026-12-25 — these two words used to be the whole rule, and naming a key is not changing
  // one. The rule they are here for speaks after a key has been changed ("go and read the
  // config file"), and it was being put in front of requests that send a key, tests run with
  // the key taken away, and scripts that read one. So the words are now only the condition,
  // which also means nothing becomes an install that was not one before: a part of the
  // command has to store or change a credential as well.
  if (!/(^|[^A-Za-z])API[_-]?KEYS?\b/i.test(acting) && !/\bcredentials?\b/i.test(acting)) return null;
  const parts = commandSegments(command).filter((s) => !SEARCH_SEGMENT.test(s));
  return parts.some((s, i) => storesCredential(s, parts[i + 1])) ? 'install' : null;
}

/**
 * A pipeline or list segment that only reads. `git log` is here because `-S` and `--grep` are
 * searches whose argument is often exactly the command being looked for.
 */
const SEARCH_SEGMENT = /^\s*(?:(?:grep|egrep|fgrep|rg|ag|findstr|Select-String|sls)\b|git\s+(?:grep|log)\b)/i;

/**
 * The command with its search segments removed.
 *
 * Split on `&&`, `||`, `;`, `|` and newlines outside quotes. v1.30.29 split on every `|`, so
 * `grep "UPDATE x\|DELETE FROM x"` came apart inside its own pattern and the second half read as
 * a command of its own starting with DELETE. A mis-split still errs toward reminding — an
 * unbalanced quote keeps the rest of the line in one segment, which is then read in full.
 */
function withoutSearches(command) {
  return commandSegments(command).filter((s) => !SEARCH_SEGMENT.test(s)).join(' ; ');
}

/**
 * A segment that starts an install script, as opposed to one that merely names it.
 *
 * Optional prefixes, in order: `sudo`, env assignments, `timeout N` / `nohup` / `time` / `env`,
 * then the launcher (`bash -x`, `source`, `.`, `powershell … -File`, `&`, `cmd /c`, `call`).
 * The script itself may be quoted and may carry any path.
 */
const RUNS_INSTALL_SCRIPT = new RegExp(
  '^\\s*(?:sudo(?:\\s+-\\S+)*\\s+)?(?:\\w+=\\S*\\s+)*(?:(?:timeout\\s+\\S+|nohup|time|env)\\s+)*'
  + '(?:(?:(?:ba|z|da)?sh(?:\\s+-\\S+)*|source|\\.|&|call|cmd(?:\\.exe)?\\s+/[ck]'
  + '|(?:pwsh|powershell)(?:\\.exe)?(?:\\s+-(?!File\\b)\\S+(?:\\s+(?![-"\'])[^\\s"\']+)?)*(?:\\s+-File)?)\\s+)?'
  + '["\']?(?:[^\\s"\']*[/\\\\])?[\\w.~-]*(?:install|setup|bootstrap|update)\\.(?:sh|ps1|bat|cmd)\\b',
  'i',
);

const NAMES_INSTALL_SCRIPT = /(^|[\s/\\])[\w.~-]*(install|setup|bootstrap|update)\.(sh|ps1|bat|cmd)\b/i;
/** `curl … | bash`, `bash <(curl …)`, `iwr … | iex` */
const PIPED_INTO_SHELL = /\|\s*(?:sudo\s+)?(?:(?:ba|z|da)?sh|iex|Invoke-Expression)\b|\b(?:ba|z)?sh\s+<\(/i;

/**
 * A key being given a value: `X_API_KEY=abc`, `"api_key": "abc"`, `api_key: abc`. Not an empty
 * one, and not `${X_API_KEY:+set}`, which only asks whether there is one.
 */
const KEY_VALUE = /(?:^|[^A-Za-z])API[_-]?KEYS?["']?\s*(?:=\s*["']?|:\s*["']|:\s+)[^\s"']/i;

/**
 * A file that holds a credential, going by its name: `credentials` as tools spell it
 * (`.git-credentials`, `credentials.json`), a dotenv file, or a file named as a key or a token
 * (`api.key`, `.service_token`). A source file is none of these: `credentials.js` is code.
 */
const SECRET_FILE = '(?:[^\\s"\'<>|;&()]*[/\\\\])?(?:[\\w.-]*credentials?(?:\\.(?:json|ya?ml|toml|ini|txt|db))?'
  + '|\\.env(?:\\.[\\w-]+)*|[\\w-]+(?:\\.[\\w-]+)*\\.env|[\\w.-]*[._-](?:key|token))(?:\\.(?:bak|old|new|tmp))?';
const IS_SECRET_FILE = new RegExp(`^${SECRET_FILE}$`, 'i');
/**
 * `cmd > file` or `cmd >> file` into one. Read inside quotes too: `ssh host 'cat > ~/.app/api.key'`.
 * The space in front is what tells a redirection from the end of a tag (`<li>.env is …`) and
 * from the quote mark that opens a line of Markdown.
 */
const INTO_SECRET_FILE = new RegExp(`\\s>>?\\s*["']?${SECRET_FILE}["']?(?=$|[\\s;&|)])`, 'i');
/**
 * `curl -o file` or `wget -O file` keeping what it fetched as one. Only the option that names the
 * file is read: a download that is printed (`-O -`) or kept under another name stores nothing,
 * whatever the address it came from is called. Case is ignored, so `-O`, wget's spelling of the
 * option, is read as well.
 */
const DOWNLOADED_INTO_SECRET_FILE = new RegExp(
  `^\\s*(?:sudo\\s+)?(?:curl|wget)\\b.*\\s(?:-o|--output|--output-document)(?:=|\\s+)["']?${SECRET_FILE}["']?(?=$|[\\s;&|)])`,
  'i',
);
/** `> file`, other than the null device or another descriptor. For text with its quotes emptied. */
const INTO_A_FILE = /(?:^|[^-=&<>|\d])>>?\s*(?!&|\/dev\/null\b)\S/;
const QUOTED = /"(?:[^"\\]|\\.)*"|'[^']*'/g;
const PRINTS = /^\s*(?:sudo\s+)?(?:echo|printf)\b/;
const TEE = /^\s*(?:sudo\s+)?tee\b/;
const EDITS_IN_PLACE = /^\s*(?:sudo\s+)?(?:sed\s+(?:-\S+\s+)*?(?:-[A-Za-z]*i|--in-place)|perl\s+(?:-\S+\s+)*?-\w*i|yq\s+(?:eval\s+)?(?:-\S+\s+)*?(?:-i|--inplace)\b)/;
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|py|rb|rs|go|java|kt|swift|cc?|cpp|h|php|sh|ps1|md|html?|css|vue)$/i;
/** `export X=…`, cmd's `set X=…`, PowerShell's `$env:X = …`. Not the `export const` of a module. */
const KEPT_BY_THE_SHELL = /^\s*(?:sudo\s+)?(?:export\s+(?!(?:const|let|var|default|function|class|async|type|interface|enum)\b|[{*])|set\s+|\$env:)/i;
const KEPT_BY_THE_SYSTEM = /^\s*(?:setx|launchctl\s+setenv)\s+\S*API[_-]?KEYS?\s+\S/i;
/** The commands whose whole job is to store a credential, in the forms that write. */
const STORE_COMMAND = new RegExp(
  '^\\s*(?:sudo\\s+)?(?:\\w+=\\S*\\s+)*(?:'
  + 'node\\s+(?:-\\S+\\s+)*\\S*swap-api-key\\.cjs["\']?\\s+--(?:rotate|set)\\b'
  + '|security\\s+(?:add|delete)-(?:generic|internet)-password\\b'
  + '|gh\\s+secret\\s+(?:set|delete|remove)\\b'
  + '|git\\s+credential(?:-\\S+)?\\s+(?:approve|reject|store|erase)\\b'
  + '|git\\s+config\\b(?!.*--get)(?:\\s+-\\S+)*\\s+credential\\.\\S+\\s+\\S'
  // A login a tool keeps in a store of its own, and the keychains of Linux and Windows.
  + '|(?:docker|podman)\\s+log(?:in|out)\\b'
  + '|kubectl\\s+config\\s+set-credentials\\b'
  + '|(?:gcloud|az)\\s[^|;&]*\\sget-credentials\\b'
  + '|secret-tool\\s+(?:store|clear)\\b'
  + '|cmdkey\\s+/(?:generic|add|delete)\\b)',
  'i',
);

/**
 * Whether one part of a command stores or changes a credential, as opposed to reading or using
 * one that is already there.
 *
 * Measured 2026-12-25 on one machine: 878 commands in 14 days were classified install. 63 of
 * them still are: they ran an install script, exported a key or wrote one into a file. The other
 * 815 only named a key or credentials, most of them in code or text inside a heredoc (a script
 * that read a key, an import of a `credentials` module), in a test run under `env -u`, in a
 * command sent over ssh, in a file being read, or in an `unset`. Those 815 are what this function
 * lets go.
 *
 * What counts is narrow and written out: a value the shell or the system keeps (`export`,
 * `setx`), a key assignment printed into a file, a file that holds credentials being written,
 * replaced or removed, an edit in place, and the few commands that exist to store one. Not
 * seen: code that rewrites a config from inside an interpreter, an edit in place inside the
 * quoted script of `ssh host '…'`, and a file whose name says nothing. More commands that store
 * one and are not seen are listed in tests/iron-rule-install-trigger.test.js.
 *
 * @param {string} part one segment of the command
 * @param {string} [next] the segment after it, for `… | tee file`
 * @returns {boolean}
 */
function storesCredential(part, next = '') {
  if (STORE_COMMAND.test(part) || KEPT_BY_THE_SYSTEM.test(part) || INTO_SECRET_FILE.test(part)
    || DOWNLOADED_INTO_SECRET_FILE.test(part)) return true;
  const key = KEY_VALUE.test(part);
  if (key && KEPT_BY_THE_SHELL.test(part)) return true;
  if (key && PRINTS.test(part) && (INTO_A_FILE.test(part.replace(QUOTED, '""')) || TEE.test(next))) return true;
  // Followed by an argument: `cp = '~/.aws/credentials'` is a variable in somebody's script.
  // `install` and `truncate` replace a file as well and are left out: the first word is all there
  // is to go on, and a line of prose or of SQL starts with those two as readily as a command.
  const verb = part.match(/^\s*(?:sudo\s+)?(tee|cp|mv|rm|ln|scp|unlink|shred)\s+(?![\s=])/)?.[1];
  const inPlace = EDITS_IN_PLACE.test(part);
  if (!verb && !inPlace) return false;
  // What is left can be a file name: redirections dropped with their targets, quotes off.
  const words = part.trim().replace(/\s\d*[<>]+&?\s*\S+/g, '').split(/\s+/).map((w) => w.replace(/^["']|["']$/g, ''));
  const last = words[words.length - 1] || '';
  if (inPlace && key && !SOURCE_FILE.test(last)) return true;
  // `cp`, `ln`, `scp` and an edit in place write their last argument. When that is a folder, what
  // is copied keeps its own name there, so the names in front are the ones read. `tee`, `mv`,
  // `rm`, `unlink` and `shred` touch every file they name.
  const copies = verb === 'cp' || verb === 'ln' || verb === 'scp';
  const judged = verb && !copies ? words.slice(1) : (copies && /[/\\]$/.test(last) ? words.slice(1, -1) : [last]);
  return judged.some((w) => IS_SECRET_FILE.test(w));
}

/** Split on `&&`, `||`, `;`, `|` and newlines outside quotes. */
function commandSegments(command) {
  const segments = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < command.length; i += 1) {
    const c = command[i];
    if (quote) {
      if (c === '\\' && quote === '"' && i + 1 < command.length) { current += c + command[i + 1]; i += 1; continue; }
      if (c === quote) quote = null;
      current += c;
      continue;
    }
    if (c === '"' || c === '\'') { quote = c; current += c; continue; }
    const two = command.slice(i, i + 2);
    if (two === '&&' || two === '||') { segments.push(current); current = ''; i += 1; continue; }
    if (c === ';' || c === '|' || c === '\n') { segments.push(current); current = ''; continue; }
    current += c;
  }
  segments.push(current);
  return segments;
}

/**
 * Tool names that change a file on disk, and the trigger each produces.
 *
 * v1.26.92: the hook was registered for `Bash` only, so a rule could fire only while a
 * shell command ran. Editing a file is not a shell command, so no rule tagged
 * `trigger:edit` had ever fired — on one real account that was 56 rules, the most-used tag
 * on it, and 63 once the untagged rules that match everything are counted.
 */
export const TOOL_TRIGGERS = {
  Edit: 'edit',
  Write: 'edit',
  MultiEdit: 'edit',
  NotebookEdit: 'edit',
};

/**
 * Detect the trigger type from the tool being called, for tools that carry no command.
 * The command path keeps priority: callers consult `detectCommandTrigger` first, so a
 * payload with both is resolved by the command exactly as before this change.
 * @param {string} toolName — PreToolUse `tool_name`
 * @returns {'edit' | null}
 */
export function detectToolTrigger(toolName) {
  if (typeof toolName !== 'string') return null;
  // hasOwn, not a plain lookup: 'constructor', 'toString', '__proto__' and friends resolve
  // up the prototype chain to functions, which are truthy. Those five names would clear the
  // caller's "did we get a trigger" guard and reach the reminder as a trigger named after
  // native code.
  return Object.hasOwn(TOOL_TRIGGERS, toolName) ? TOOL_TRIGGERS[toolName] : null;
}

/**
 * Tag values each trigger accepts, beyond the trigger name itself.
 *
 * v1.26.91: `detectCommandTrigger` only ever answers commit/deploy/delete, and the hooks
 * used to match a rule only when one of its tags was literally `trigger:<that word>`.
 * But nothing tells the user those three words are the whole vocabulary — `ownmind_save`
 * accepts any tag — so rules get filed under the words people actually think in
 * (`trigger:回滾`, `trigger:cleanup`, `trigger:部署`) and then never fire. The rule is
 * stored, the hook runs, the filter drops it, and the exit is silent: nothing anywhere
 * says why. On a real account with 3 iron rules, all 3 were unreachable.
 *
 * This only widens which stored rules a trigger can match. It does NOT widen when the
 * hooks run — that is still `detectCommandTrigger`, unchanged.
 *
 * KEEP IN SYNC with the copy inlined in hooks/ownmind-iron-rule-check.sh. That hook builds
 * its filter inside `node -e`, and importing this module from there would mean handing node
 * a path — the exact move that produced two silent Windows failures (install.sh
 * CLAUDE_SETTINGS in v1.26.88, /dev/stdin in v1.26.90). A duplicated literal cannot ENOENT.
 *
 * This table is guarded by tests/iron-rule-trigger-aliases.test.js. The other thing that hook
 * duplicates — which command produces which trigger — is `detectCommandTrigger` below, and
 * for a long time nothing guarded that at all; see issue #92 and
 * tests/iron-rule-trigger-parity.test.js. The banner strings the two copies print are still
 * unsynchronised (one English, one Chinese) and are tracked separately in issue #91.
 */
export const TRIGGER_TAG_ALIASES = {
  // v1.26.92: `edit` covers Edit / Write / MultiEdit / NotebookEdit, so a rule tagged
  // `trigger:write` has to match it. Without this the Write tool would fire the edit
  // trigger and then drop every rule the author filed under "write" — 23 of them on the
  // account this was measured against, the second most-used tag there.
  edit: ['edit', 'write', '編輯', '寫檔', '改檔', 'modify'],
  commit: ['commit', 'git', '提交', 'checkin'],
  deploy: ['deploy', '部署', 'release', '發布', '發佈', '上線', 'publish', 'upgrade', '升級'],
  // v1.26.155 — anything that goes where other people will read it: a report to a client, a
  // reply on an issue, a public post.
  //
  // `publish` / `發布` / `發佈` are in this list AND in `deploy`, on purpose. The word does not
  // decide which one is meant — 發布新版本 is a deploy and 發布一篇文章 is an outward send —
  // and the author of a memory cannot know which bucket their tag will land in. Matching both
  // costs one extra line on the operation it does not apply to; matching one costs a rule that
  // stays silent on the operation it was written for. The standard this exists for gives the
  // tiebreaker itself: what goes out cannot be taken back.
  send: ['send', '送出', '對外', '外部', 'publish', '發布', '發佈'],
  delete: ['delete', '刪除', 'cleanup', '清理', 'rollback', '回滾', '還原', 'restore'],
  // v1.26.132: the vocabulary an author actually reaches for when filing a rule about
  // installing or rotating a key. `setup`, `config` and `api_key` are here because that is
  // how the rules on the account this was measured against were already tagged — the tags
  // were never wrong, no trigger asked for them. Deliberately narrower than the others:
  // `script` and `debug` are not accepted, or every rule about shell scripting would list
  // itself in front of an unrelated key rotation.
  install: ['install', 'setup', 'config', '安裝', '設定', 'api_key', 'credential_rotation', '換金鑰', '切換帳號'],
  // v1.30.32 — what the reply check asks for. It sent `respond` and `report` from the day it
  // was built, and neither word was in this table: a rule tagged `trigger:respond` drew the
  // "nothing asks for this" warning on save, and a rule tagged the way people tag a rule about
  // how the AI talks (`trigger:reply`, `trigger:language`) was stored and never selected.
  // Measured 2026-09-28 on the test account: 0 of 40 rules reachable, so the judge never ran.
  respond: ['respond', 'reply', 'report', 'language', '回覆', '回話', '回答', '回報', '語言'],
};

/**
 * Every `trigger:` tag that answers to these triggers, lower-cased.
 *
 * Unlike ruleMatchesTrigger this does not add `trigger:command`: that tag means "every shell
 * command", and the reply check that uses this spends the user's own quota on each match.
 *
 * @param {string|string[]} trigger
 * @returns {Set<string>}
 */
export function triggerTagSet(trigger) {
  const triggers = (Array.isArray(trigger) ? trigger : [trigger])
    .filter((t) => typeof t === 'string' && t)
    .map((t) => t.toLowerCase());
  return new Set(triggers.flatMap((t) => TRIGGER_TAG_ALIASES[t] || [t])
    .map((w) => `trigger:${w.toLowerCase()}`));
}

/**
 * The actions a reply says it is about to take, as trigger names (#237).
 *
 * The reply check is sent ['respond', 'report'], so a rule tagged only `trigger:commit` was
 * reached only if its text happened to share a keyword with the reply. "I'll commit this now"
 * reached none of the commit rules whose text said "CHANGELOG" instead. These are the actions
 * the rules are tagged by; the patterns err towards matching, as the selector does, because a
 * rule that is not selected is a rule that is not enforced.
 */
const ACTION_PATTERNS = {
  // Not a commit hash ("commit a7c45a17"), "pre-commit" or "commitment": a reply that quotes
  // git log or a hook name is not committing anything.
  commit: /(?<![-\w])commit(?:s|ted|ting)?\b(?!\s+[0-9a-f]{7,40}\b)|\bgit\s+(?:commit|push)\b|提交/i,
  // Not a bare `release`: a reply that names a branch like release/v1.33.19 or mentions
  // release notes is not deploying anything. Not a bare 上線 either, which also means "comes
  // online". Each false match costs the user's own quota for up to six more rules.
  deploy: /\bdeploy(?:s|ed|ing)?\b|\breleas(?:e|ing)\s+v?\d|部署|發版|[推上]到?(?:正式機|測試機)|上線到|[打推]\s*tag|\bgit\s+tag\b/i,
};

/**
 * @param {string} text the assistant's reply
 * @returns {string[]} trigger names from TRIGGER_TAG_ALIASES, e.g. ['commit']
 */
export function inferActionTriggers(text) {
  if (typeof text !== 'string' || !text) return [];
  return Object.keys(ACTION_PATTERNS).filter((name) => ACTION_PATTERNS[name].test(text));
}

/** Does any of this rule's tags answer to these triggers? */
export function tagsMatchTrigger(tags, trigger) {
  if (!Array.isArray(tags) || tags.length === 0) return false;
  const accepted = triggerTagSet(trigger);
  return tags.some((t) => typeof t === 'string' && accepted.has(t.toLowerCase()));
}

/**
 * Every word a `trigger:` tag can carry and still be asked for by something.
 *
 * v1.26.157 — the table above had exactly one reader: `ruleMatchesTrigger`, at the moment a
 * hook decides what to show. Nothing consulted it when a memory was *written*, so a tag naming
 * a word no trigger uses was stored, reported as saved, and then never asked for again.
 *
 * Measured 2026-08-12 on the live account: nine memories carried tags matching no operation at
 * all. One of them — a standard requiring an independent review before anything leaves — had
 * never fired in the two weeks it had existed, and an issue was filed that afternoon without
 * it appearing. The author saw a tag they had written; the reader saw a category count that
 * was simply lower than it should have been. Neither end could see the fault.
 */
export const KNOWN_TRIGGER_WORDS = new Set([
  // Accepted for every trigger — see ruleMatchesTrigger.
  'command',
  ...Object.keys(TRIGGER_TAG_ALIASES),
  ...Object.values(TRIGGER_TAG_ALIASES).flat(),
].map((w) => w.toLowerCase()));

/**
 * Which of these tags name a trigger word nothing will ever ask for?
 *
 * Only `trigger:`-prefixed tags are judged. Every other tag is a free-text label used for
 * search and grouping; it has no vocabulary to be wrong about, and rejecting one would break
 * the way tags have always been used.
 *
 * @param {unknown} tags
 * @returns {string[]} the offending tags, verbatim and in the order given
 */
export function unknownTriggerTags(tags) {
  if (!Array.isArray(tags)) return [];
  return tags.filter((tag) => {
    if (typeof tag !== 'string') return false;
    const lower = tag.toLowerCase();
    if (!lower.startsWith('trigger:')) return false;
    return !KNOWN_TRIGGER_WORDS.has(lower.slice('trigger:'.length));
  });
}

/**
 * The sentence shown when a tag names a word nothing asks for.
 *
 * It says what will happen rather than that something is wrong, because usually nothing is:
 * a memory found by name — "I'm wrapping up" — needs no trigger tag at all, and seven of the
 * nine found on 2026-08-12 were deliberately left that way. What the author cannot otherwise
 * discover is that the tag they wrote buys them nothing.
 */
export function unknownTriggerTagWarning(offending) {
  const words = Object.keys(TRIGGER_TAG_ALIASES).join(' / ');
  return `這些標籤系統不認得：${offending.join('、')}。`
    + `貼了也不會讓這條記憶在做事的時候自動跳出來。`
    + `認得的時機是：${words}（或 command＝每次都跳）。`
    + `如果本來就打算靠名字被找到，可以不加時機標籤。`;
}

/**
 * Is this rule relevant to the operation about to run?
 *
 * An untagged rule is relevant to everything. That is the pre-existing contract and it stays
 * the default, because it is what the iron-rule path has always done and the accounts it was
 * measured on have no untagged iron rules for it to affect.
 *
 * It does not survive contact with the other memory types. issue #94 widens the hook from one
 * category to five, and project notes and environment records carry no trigger tags at all —
 * under the default they would all match every operation. Measured on one account
 * (150 iron rules / 32 team standards / 33 coding standards / 92 principles / 14 profile
 * entries): commit went 38 → 63, install 13 → 38, edit 87 → 112, and every one of the extras
 * was a note with nothing to say about the command about to run.
 *
 * So the five-category path passes `untaggedMatchesAll: false`, and the iron-rule path does
 * not. Under the strict setting no iron rule is lost on that account — commit 33/33,
 * install 12/12, edit 71/71 — which is what makes it safe to apply to all five.
 *
 * @param {{tags?: string[]}} rule
 * @param {string} trigger — canonical trigger, or the 'command' fallback
 * @param {{untaggedMatchesAll?: boolean}} [opts]
 * @returns {boolean}
 */
export function ruleMatchesTrigger(rule, trigger, { untaggedMatchesAll = true } = {}) {
  if (!rule || !Array.isArray(rule.tags) || rule.tags.length === 0) return untaggedMatchesAll;
  const accepted = new Set(
    (TRIGGER_TAG_ALIASES[trigger] || [trigger]).map(w => `trigger:${w}`)
  );
  // v1.19.20: command-based iron rules are relevant to every trigger.
  accepted.add('trigger:command');
  return rule.tags.some(t => accepted.has(String(t).toLowerCase()));
}

/**
 * Detect the trigger type from the free-form context passed to MCP
 * report_compliance.
 * @param {string} context — free-form text
 * @returns {'commit' | 'deploy' | 'delete' | 'install' | null}
 */
export function detectTriggerFromContext(context) {
  if (!context) return null;
  if (/\bcommit\b/i.test(context)) return 'commit';
  if (/\bdeploy\b|部署/i.test(context)) return 'deploy';
  if (/\bdelete\b|刪除/i.test(context)) return 'delete';
  // v1.26.132 — the same gap as the command gate, one door further in. This is the entry
  // MCP report_compliance uses, so leaving `install` out here would recreate the exact
  // mismatch this release exists to close: a vocabulary the rules use and no caller asks
  // for. Nothing is enforced by adding it — it selects rules carrying an explicit
  // `verification.trigger` of `install`, of which there are none today.
  if (/\binstall\b|安裝|換金鑰|切換帳號/i.test(context)) return 'install';
  if (/(^|[^A-Za-z])API[_-]?KEYS?\b/i.test(context)) return 'install';
  return null;
}

/**
 * Sanitize an error message: replace the home directory with `~`, redact
 * sk-/Bearer-style tokens, truncate length.
 * Used on console.error stderr to avoid leaking local paths or API keys.
 * @param {unknown} msg
 * @param {number} [maxLen=80]
 * @returns {string}
 */
export function sanitizeErrorMessage(msg, maxLen = 80) {
  if (msg === null || msg === undefined) return '';
  let s = typeof msg === 'string' ? msg : String(msg);
  const home = HOME;
  if (home && home.length > 1) {
    s = s.split(home).join('~');
  }
  s = s.replace(/sk-[A-Za-z0-9_-]{6,}/g, '<redacted>');
  s = s.replace(/Bearer\s+[A-Za-z0-9_.-]+/g, '<redacted>');
  if (s.length > maxLen) s = s.slice(0, maxLen) + '...';
  return s;
}

/**
 * Push an item onto an array while enforcing a max length, dropping the
 * oldest when full (ring buffer). Used for in-memory arrays that grow
 * over long sessions.
 * @template T
 * @param {T[]} arr
 * @param {T} item
 * @param {number} maxSize
 * @returns {T[]} the same array reference (mutated in place)
 */
export function pushBounded(arr, item, maxSize) {
  arr.push(item);
  while (arr.length > maxSize) arr.shift();
  return arr;
}

/**
 * Sliding time-window dedupe: returns true when the key has been seen
 * within ttlMs and should be skipped. Also GCs expired entries. The first
 * occurrence records its timestamp; subsequent calls do not slide the
 * timestamp (the original is reused, so entries eventually expire).
 * @param {Map<string, number>} map - records key → first_seen_ts
 * @param {string} key
 * @param {number} ttlMs
 * @param {number} [now=Date.now()] - injected time for testability
 * @returns {boolean} whether this entry should be skipped
 */
export function shouldSkipDuplicate(map, key, ttlMs, now = Date.now()) {
  for (const [k, ts] of map) {
    if (now - ts >= ttlMs) map.delete(k);
  }
  const last = map.get(key);
  if (last !== undefined && now - last < ttlMs) return true;
  map.set(key, now);
  return false;
}
