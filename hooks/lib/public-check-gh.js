/**
 * What a command line would post to the public repository with `gh`, read before it runs (v1.33.26).
 *
 * git tells its hook what it is going to send. `gh` tells nobody, so the line itself is read: which of
 * its commands writes to this repository, and what text stands in it or in the files it names. A text
 * that only the running command will know (`--body "$TEXT"`, a pipe, a file an earlier part of the line
 * may still write) cannot be read, and then the answer is what to do instead: put it in a file first and
 * post it with the next command.
 *
 * It holds a line to what the line says. A script the line runs is not looked into.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { closes, shellCommands } from '../../shared/release-git.js';
import { VERSION, addressedTo, gitIn, publicRemotes } from './public-check-git.js';

// --- the line ---

const HERE_DOC = /(?<!<)<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|(\\?)([A-Za-z_][\w.-]*))/g;
const HERE_DOC_MARK = /^<here-document-(\d+)$/;

/**
 * Here-documents come out of the line first: what stands in them is text, whatever it looks like. With
 * a quoted word (`<<'EOF'`) the shell leaves it as it is, which is what `fixed` says.
 */
function withoutHereDocs(command) {
  const docs = [];
  const kept = [];
  const lines = command.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    let last = i;
    kept.push(lines[i].replace(HERE_DOC, (whole, tabs, single, double, escaped, bare) => {
      const word = single ?? double ?? bare;
      const end = lines.findIndex((l, j) => j > last && (tabs ? l.replace(/^\t+/, '') : l) === word);
      if (end < 0) return whole;
      const text = lines.slice(last + 1, end);
      docs.push({ text, settled: bare === undefined || escaped !== '' || !/[$`]/.test(text.join('\n')) });
      last = end;
      return ` <here-document-${docs.length - 1}`;
    }));
    i = last;
  }
  return { line: kept.join('\n'), docs };
}

/** What may stand in front of the program a command runs. */
const BEFORE_A_PROGRAM = /^(?:[{!]|do|then|else|elif|if|while|until|time|env|sudo|nohup|command|exec|builtin)$|^[A-Za-z_]\w*=/;
const SETS = /^([A-Za-z_]\w*)=([\s\S]*)$/;
const programAt = (words) => words.findIndex((w) => !BEFORE_A_PROGRAM.test(w.text));
const programOf = (words) => words[programAt(words)]?.text ?? '';

/** The words without the redirects among them, where stdin comes from, and which files are written. */
function redirectsOf(words) {
  const [rest, writes] = [[], []];
  let stdin = null;
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    const [, operator] = w.raw.match(/^(?:\d|&)?(<<<|<(?!\()|>>?\|?(?!\())/) ?? [];
    if (!operator) { rest.push(w); continue; }
    if (/^\d?[<>]&/.test(w.raw)) continue;
    const text = w.text.replace(/^(?:\d|&)?[<>|]+/, '');
    const target = text === '' ? words[i += 1] : { ...w, text };
    if (HERE_DOC_MARK.test(w.text)) stdin = { doc: Number(w.text.match(HERE_DOC_MARK)[1]) };
    else if (operator === '<<<') stdin = { word: target };
    else if (operator === '<') stdin = { file: target };
    else if (target) writes.push({ ...target, appends: operator.startsWith('>>') });
  }
  return { rest, stdin, writes };
}

/** On Windows the shell is Git Bash, and its paths are not those of node: `/c/x`, `/tmp/x`. */
const nativePath = (p) => (process.platform !== 'win32' ? p
  : p.replace(/^\/tmp(?=\/|$)/, () => os.tmpdir()).replace(/^\/([A-Za-z])(?=\/|$)/, '$1:'));

/** A path as the shell means it, or null when that depends on a folder nobody knows. */
function resolved(text, { dir, vars }) {
  const p = nativePath(text.replace(/^~(?=[\\/]|$)/, () => vars.HOME || os.homedir()));
  if (path.isAbsolute(p)) return path.normalize(p);
  return dir === null ? null : path.resolve(dir, p);
}

/**
 * What a word comes to: its text, and what `$(cat …)` puts into it. null when only the shell will know.
 * @returns {{ text: string, reads: Array<{ doc?: number, file?: object, word?: object }> }|null}
 */
function settle(w, vars) {
  if (!w.dynamic) return { text: w.text, reads: [] };
  const reads = [];
  let sure = true;
  const text = w.text
    .replace(/\$\(([^()`]*)\)/g, (_, run) => {
      const got = onlyReads(run);
      if (got) reads.push(...got); else sure = false;
      return '';
    })
    .replace(/\$(?:(\w+)|\{(\w+)\})/g, (_, bare, braced) => {
      const value = vars[bare ?? braced];
      if (typeof value !== 'string') sure = false;
      return value ?? '';
    });
  return sure && !/`|\$[({]|[<>]\(/.test(text) ? { text, reads } : null;
}

/** `cat a.md`, `cat <<'EOF'`, `<a.md`: the files and here-documents it prints. null for anything else. */
function onlyReads(run) {
  const { plain, line, commands } = shellCommands(run);
  if (!plain || commands.length !== 1) return null;
  const { rest, stdin, writes } = redirectsOf(withRaw(commands[0].words, line));
  if (writes.length || (rest.length && rest[0].text !== 'cat') || rest.some((w) => /^-/.test(w.text))) return null;
  const files = rest.slice(1).map((file) => ({ file }));
  if (files.length) return files;
  return stdin ? [stdin] : null;
}

const withRaw = (words, line) => words.map((w) => ({ ...w, raw: line.slice(w.start, w.end) }));

/**
 * Puts space around the brackets of subshells, so that each is a word of its own. `(cd x; y)>z` has two of
 * them; `$(y)`, `"(y)"`, `\\(`, `f()` and `a=(1 2)` have none.
 */
function bracketsApart(line) {
  let out = '';
  for (let i = 0; i < line.length; i += 1) {
    const [c, before] = [line[i], line[i - 1] ?? ' '];
    let end = i;
    if (c === '\\' || (c === '(' && line[i + 1] === ')')) end = i + 1;
    else if (c === '#' && /[\s;&|()]/.test(before)) end = `${line}\n`.indexOf('\n', i) - 1;
    else if (/['"`]/.test(c) || (c === '(' && /[$<>=]/.test(before))) end = closes(line, i);
    if (end < i) return out + line.slice(i);
    const isBracket = end === i && (c === '(' || c === ')');
    out += isBracket ? ` ${c} ` : line.slice(i, end + 1);
    i = end;
  }
  return out;
}

/**
 * Every command of the line in the order they run, those inside `$(…)` and `bash -c "…"` among them:
 * its words, the folder it runs in (null when only the shell knows) and the variables it can see.
 */
function commandsOf(text, { dir, vars, plain = true }, found = []) {
  const read = shellCommands(bracketsApart(text));
  const at = { dir, vars, pushed: [], plain: plain && read.plain };
  const around = [];
  for (const c of read.commands) {
    const all = withRaw(c.words, read.line);
    const isBracket = (bracket) => (w) => w.raw === bracket;
    const plainWords = (words) => redirectsOf(words.filter((w) => w.raw !== '(' && w.raw !== ')'));
    // Neither a folder nor a variable comes out of a subshell. What is sent to a file behind it is sent there from outside.
    for (const _ of all.filter(isBracket('('))) around.push({ dir: at.dir, vars: at.vars, pushed: at.pushed });
    const inside = all.findLastIndex(isBracket(')')) + 1 || all.length;
    for (const run of c.inner) commandsOf(run, at, found);
    const { rest, stdin, writes } = plainWords(all.slice(0, inside));
    const shell = rest.findIndex((w) => /^(?:.*[\\/])?(?:ba|z|da|k)?sh(?:\.exe)?$/.test(w.text));
    const given = shell < 0 ? -1 : rest.findIndex((w, i) => i > shell && /^-[a-z]*c$/.test(w.text));
    if (given > 0 && rest[given + 1] && !rest[given + 1].dynamic) commandsOf(rest[given + 1].text, at, found);
    found.push({ ...at, rest, stdin, writes });

    const program = programOf(rest);
    if (program === 'pushd') at.pushed = [...at.pushed, at.dir];
    if (program === 'cd' || program === 'pushd') at.dir = folderAfter(rest, at);
    if (program === 'popd') {
      at.dir = at.pushed.at(-1) ?? null;
      at.pushed = at.pushed.slice(0, -1);
    }
    if (program === '' || /^(?:export|local|declare|readonly|typeset)$/.test(program)) {
      const set = rest.map((w) => [w, w.text.match(SETS)]).filter(([, m]) => m);
      at.vars = { ...at.vars, ...Object.fromEntries(set.map(([w, [, name, value]]) => {
        const known = settle({ ...w, text: value }, at.vars);
        return [name, known && !known.reads.length ? known.text : undefined];
      })) };
    }
    for (const _ of all.filter(isBracket(')'))) Object.assign(at, around.pop());
    if (inside < all.length) found.push({ ...at, ...plainWords(all.slice(inside)) });
  }
  return found;
}

function folderAfter(words, at) {
  const to = words.slice(programAt(words) + 1).find((w) => w.text === '-' || !w.text.startsWith('-'));
  if (!to) return programOf(words) === 'cd' ? at.vars.HOME || os.homedir() : null;
  const known = to.text === '-' ? null : settle(to, at.vars);
  return known && !known.reads.length ? resolved(known.text, at) : null;
}

/** A folder only the shell knows, or one that the line makes before it goes there: a clone, a worktree. */
const notThereYet = (dir) => dir === null || !fs.existsSync(dir);

/**
 * @returns {(dir: string|null) => string[]} the remotes of that folder that lead to the public repository.
 *   One that is not there yet is taken for a part of the folder the line starts in.
 */
function remotesFinder(name, start) {
  const known = new Map();
  return (dir) => {
    const at = notThereYet(dir) ? start : dir;
    if (!known.has(at)) {
      let remotes = [];
      try { remotes = publicRemotes(gitIn(at), name); } catch { /* no repository there */ }
      known.set(at, remotes);
    }
    return known.get(at);
  };
}

// --- gh ---

/** Verbs that send no text of their own. Anything not in here is taken to publish. */
const NO_TEXT = /^(?:view|list|ls|status|checks|diff|checkout|co|download|delete|delete-asset|verify|verify-asset|clone|fork|sync|unlock|pin|unpin|ready|update-branch|transfer|archive|unarchive|set-default|deploy-key|autolink|gitignore|license)$/;
const GROUPS = /^(?:pr|issue|discussion|release|repo|label)$/;

/** Flags whose value is a file that is posted, and flags whose value says who, which or where (`gh … --help`, 2.89). */
const FILE_FLAG = /^(?:-F|--body-file|--notes-file)$/;
const NOT_TEXT = /^(?:-R|-B|-H|-A|--(?:repo|base|head|match-head-commit|discussion-category|(?:add-|remove-)?(?:label|assignee|reviewer|project)|(?:remove-)?milestone|reason|target|tag|notes-start-tag|color|visibility|default-branch|duplicate-of|branch-repo|author-email))$/;
const NOT_TEXT_FOR_API = /^(?:-X|--method|-H|--header|-q|--jq|-t|--template|--hostname|--cache|-p|--preview)$/;
const API_FIELD = /^(?:-f|--raw-field|-F|--field)$/;

/** Assignee, label, milestone, project, reviewer. To `pr merge` and `pr review` the same letters are switches. */
const saysWhich = (command, flag) => NOT_TEXT.test(flag) || (/^-[almpr]$/.test(flag) && /^(?:pr|issue) (?:create|edit)$/.test(command));

function isTextFlag(command, flag) {
  if (/^(?:-t|--title|-b|--body|-n|--notes|--subject|--description|--homepage|--name)$/.test(flag)) return true;
  if (/^(?:-c|--comment)$/.test(flag)) return / (?:close|reopen)$/.test(command);
  return (flag === '-d' && /^(?:label|repo) /.test(command)) || (/^(?:-h|--add-topic)$/.test(flag) && command === 'repo edit');
}

/** The words after `gh`: which command it is, its flags with their values, and the rest. */
function readGh(words) {
  const plainWords = [];
  const flags = [];
  const isApi = () => plainWords[0]?.text === 'api';
  const command = () => (isApi() ? 'api' : plainWords.slice(0, 2).map((w) => w.text).join(' '));
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    const m = w.text.match(/^(--[a-z][\w-]*)(?:=([\s\S]*))?$/) ?? w.text.match(/^(-[A-Za-z])(?:=?([\s\S]+))?$/);
    if (!m || /^["']/.test(w.raw)) { plainWords.push(w); continue; }
    const [, flag, stuck] = m;
    const kind = isApi()
      ? (flag === '--input' && 'file') || (API_FIELD.test(flag) && 'field') || (NOT_TEXT_FOR_API.test(flag) && 'other')
      : (FILE_FLAG.test(flag) && 'file') || (isTextFlag(command(), flag) && 'text') || (saysWhich(command(), flag) && 'other');
    if (stuck !== undefined) flags.push({ flag, kind: kind || 'text', word: { ...w, text: stuck } });
    else if (kind) flags.push({ flag, kind, word: words[i += 1] });
    else flags.push({ flag });
  }
  const valueOf = (...names) => flags.find((f) => names.includes(f.flag))?.word;
  // `xargs gh pr comment 5 -b`: the text comes from somewhere else.
  const waits = flags.some((f) => f.kind && f.kind !== 'other' && !f.word);
  return { command: command(), rest: plainWords.slice(isApi() ? 1 : 2), flags: flags.filter((f) => f.word), valueOf, waits };
}

/** `repo edit` may be given none, and then its first word belongs to a flag that is not in here. */
const isRepository = (command, word) => command === 'repo create' || (command === 'repo edit' && word.text.includes('/'));
const ownerAndNameInUrl = (text) => text.match(/^https?:\/\/[^/]+\/(?:repos\/)?([^/]+\/[^/?#]+)/)?.[1];

/** Which repository the command names itself: `{ word }` as given, or null. */
function repositoryNamed({ command, rest, valueOf }, before) {
  const said = valueOf('-R', '--repo');
  if (said) return said;
  const [first] = rest;
  if (first && isRepository(command, first)) return first;
  if (command === 'api') {
    const name = first?.text.match(/^\/?repos\/([^/]+\/[^/?]+)/)?.[1] ?? ownerAndNameInUrl(first?.text ?? '');
    if (name) return /[{:]/.test(name) && !name.includes('${') ? null : { ...first, text: name };
    // `graphql` says nothing, and neither does a path only the shell knows. The rest is no repository.
    return !first || first.dynamic || first.text === 'graphql' ? null : { text: '-/-', dynamic: false };
  }
  const url = first && ownerAndNameInUrl(first.text);
  if (url) return { ...first, text: url };
  const set = before.find((w) => w.text.startsWith('GH_REPO='));
  return set ? { ...set, text: set.text.slice('GH_REPO='.length) } : null;
}

/** Numbers, commits, versions and addresses say which, not what. */
const isReference = (text) => /^#?\d+$|^[0-9a-f]{7,40}$|^https?:\/\/github\.com\//.test(text) || VERSION.test(text);

const WRITE_IT_FIRST = 'Write the text to a file first, then post that file with a command of its own (--body-file, --notes-file, or --input for gh api).';

/** Everything written in a JSON: `\u00fc` in it is a letter like any other. */
function stringsIn(json) {
  if (typeof json === 'string') return [json];
  return json && typeof json === 'object' ? Object.values(json).flatMap(stringsIn) : [];
}

/**
 * @param {object} opts
 * @param {string} opts.command
 * @param {string} opts.cwd where the line starts
 * @param {string} opts.name `owner/name` of the public repository
 * @param {Record<string, string|undefined>} [opts.env]
 * @returns {null|{ refused: string }|{ pieces: Array<{ lines: Array<object>, problems: Array<object>, read: boolean }> }}
 */
export function whatGhPosts({ command, cwd, name, env = process.env }) {
  if (!/(?:^|[^\w.-])gh(?:\.exe)?["']?\s/.test(command)) return null;
  const { line, docs } = withoutHereDocs(command);
  const steps = commandsOf(line, { dir: cwd, vars: env });
  const remotesIn = remotesFinder(name, cwd);
  const pieces = [];

  for (const [i, step] of steps.entries()) {
    const at = step.rest.findIndex((w) => /^(?:.*[\\/])?gh(?:\.exe)?$/.test(w.text));
    if (at < 0) continue;
    const call = readGh(step.rest.slice(at + 1));
    if (!publishes(call)) continue;

    const named = repositoryNamed(call, step.rest.slice(0, at)) ?? (step.vars.GH_REPO ? { text: step.vars.GH_REPO, dynamic: false } : null);
    const known = named && settle(named, step.vars);
    const unsure = named !== null || notThereYet(step.dir);
    const here = known ? addressedTo(known.text, name)
      : remotesIn(step.dir).length > 0 || (unsure && command.toLowerCase().includes(name));
    if (!here) continue;

    const text = textOf(call, { step, earlier: steps.slice(0, i), docs, name, piped: step.rest.slice(0, at).some((w) => w.text === 'xargs') });
    if (text.refused) return text;
    if (text.lines.length || text.problems.length) pieces.push(text);
  }
  return pieces.length ? { pieces } : null;
}

function publishes({ command, rest, flags }) {
  if (command !== 'api') {
    const [group, verb] = command.split(' ');
    return GROUPS.test(group) && Boolean(verb) && !NO_TEXT.test(verb);
  }
  const method = flags.find((f) => /^(?:-X|--method)$/.test(f.flag))?.word;
  if (method && !method.dynamic && /^(?:GET|HEAD|DELETE)$/i.test(method.text)) return false;
  const given = flags.filter((f) => f.kind === 'field' || f.kind === 'file').map((f) => f.word);
  // A question to graphql is sent with the same flags as a change. It stays one when a variable stands in it.
  const asks = rest[0]?.text === 'graphql'
    && given.some((w) => (w.dynamic ? /^query=\s*(?:query\b|\{)/ : /^query=(?!@)/).test(w.text) && !/\bmutation\b/.test(w.text));
  return given.length > 0 && !asks;
}

/** What the command reads from its input, by any of its names. */
const isInput = (file) => /^(?:-|\/dev\/(?:stdin|fd\/0)|\/proc\/self\/fd\/0)$/.test(file ?? '');

/** The text one `gh` command posts, or what to do instead when it is not settled yet. */
function textOf({ command, rest, flags, waits }, { step, earlier, docs, name, piped }) {
  const title = `gh ${command}`;
  const lines = [];
  const problems = [];
  let read = false;
  const refuse = (why) => { throw new NotSettled(why); };
  const add = (file, texts) => texts.forEach((text, n) => { if (text.trim()) lines.push({ file, line: n + 1, text }); });

  const addDoc = (doc, as) => {
    if (!docs[doc].settled) refuse(`The shell still changes the here-document given to \`${title}\`. Quote its word (<<'EOF').`);
    read = true;
    as(title, docs[doc].text.join('\n'));
  };
  const addFile = (word, as) => {
    const known = settle(word, step.vars);
    const file = known && !known.reads.length ? resolved(known.text, step) : null;
    if (!file) refuse(`Which file \`${title}\` posts cannot be told before it runs. ${WRITE_IT_FIRST} Name it in full.`);
    const from = whoWroteLast(file, earlier);
    if (from === 'unknown') refuse(`${known.text} may still be changed by an earlier part of this line, so what \`${title}\` will post is not settled. ${WRITE_IT_FIRST}`);
    if (from !== 'disk') { addDoc(from, (_, text) => as(known.text, text)); return; }
    let bytes;
    try {
      if (!fs.statSync(file).isFile()) throw new Error('not a file');
      bytes = fs.readFileSync(file);
    } catch { refuse(`${known.text} cannot be read, so what \`${title}\` will post is not known. ${WRITE_IT_FIRST}`); }
    read = true;
    // git's own rule for "not text": a zero byte near the start.
    if (bytes.subarray(0, 8000).includes(0)) problems.push({ kind: 'not_text', value: createHash('sha256').update(bytes).digest('hex'), file: known.text, line: 0 });
    else as(known.text, bytes.toString('utf8'));
  };
  const addStdin = (as) => {
    if (step.stdin?.doc !== undefined) addDoc(step.stdin.doc, as);
    else if (step.stdin?.file) addFile(step.stdin.file, as);
    else if (step.stdin?.word) addText(title, step.stdin.word);
    else refuse(`What \`${title}\` reads from its input cannot be told before it runs. ${WRITE_IT_FIRST}`);
  };
  const addText = (file, word) => {
    const known = settle(word, step.vars);
    if (!known) refuse(`The text of \`${file}\` only exists once the command runs. ${WRITE_IT_FIRST}`);
    add(file, known.text.split(/\r?\n/));
    if (/\s/.test(known.text)) read = true;
    for (const { doc, file: from } of known.reads) {
      if (doc !== undefined) addDoc(doc, asText);
      else addFile(from, asText);
    }
  };
  const asText = (file, text) => add(file, text.split(/\r?\n/));
  const asJson = (file, text) => {
    let strings = null;
    try { strings = stringsIn(JSON.parse(text)); } catch { /* posted as it is */ }
    if (strings) add(`${file} (text)`, strings.flatMap((s) => s.split(/\r?\n/)));
    else asText(file, text);
  };

  try {
    const hasText = waits || flags.some((f) => f.kind !== 'other') || !/^(?:pr|issue) (?:close|reopen|merge|edit)$/.test(command);
    if (piped && step.plain && !hasText) return { lines, problems, read };
    if (!step.plain || piped) refuse(`What \`${title}\` posts cannot be read off this line. ${WRITE_IT_FIRST}`);
    const carries = /^release (?:create|upload)$/.test(command);
    if (command === 'release create' && !isPushed(rest[0], step, name)) {
      // GitHub would make the tag, and put a version out that nobody has looked at.
      refuse(`${rest[0] ? `The tag ${rest[0].text}` : 'A tag that is not named'} is not known to be on the public repository. Make it and push it with git first, from a copy of this repository, and name it here: the push is when the whole version is looked at.`);
    }

    for (const { flag, kind, word } of flags) {
      if (kind === 'other') continue;
      const known = kind !== 'text' && settle(word, step.vars)?.text;
      const file = kind === 'field' && /^(?:-F|--field)$/.test(flag) && known && known.match(/^[^=]*=@([\s\S]+)$/)?.[1];
      if (isInput(kind === 'file' ? known : file)) addStdin(command === 'api' && kind === 'file' ? asJson : asText);
      else if (kind === 'file') addFile(word, command === 'api' ? asJson : asText);
      else if (file) addFile({ ...word, text: file, dynamic: false }, asText);
      else addText(`${title} ${flag}`, word);
    }
    for (const [n, word] of rest.entries()) {
      if (command === 'api' || word.raw === '}' || (n === 0 && (carries || isRepository(command, word)))) continue;
      const known = settle(word, step.vars);
      if (!carries) {
        if (known && !isReference(known.text)) addText(title, word);
        continue;
      }
      // What a release carries: `file` or `file#label`.
      if (!known || /[*?[]/.test(known.text)) refuse(`Which files \`${title}\` carries cannot be told before it runs. Name them one by one.`);
      add(title, [path.basename(known.text)]);
      addFile({ ...word, text: known.text.replace(/#[^#/\\]*$/, ''), dynamic: false }, asText);
    }
  } catch (err) {
    if (err instanceof NotSettled) return { refused: err.message };
    throw err;
  }
  return { lines, problems, read };
}

class NotSettled extends Error {}

/** GitHub answers this in a second. A command may not wait for it as long as the network likes. */
const ASK_GITHUB_MS = 15_000;

/** Whether a tag has gone through the push, and with it through the check of the whole version. */
function isPushed(word, step, name) {
  const tag = word && settle(word, step.vars)?.text;
  if (!tag || step.dir === null) return false;
  try {
    const git = gitIn(step.dir);
    return publicRemotes(git, name).some((remote) => git(['ls-remote', remote, `refs/tags/${tag}`], { timeout: ASK_GITHUB_MS }) !== '');
  } catch {
    return false;
  }
}

// --- who else writes the file ---

/** Programs that write nothing, unless their output is sent to a file. */
const ONLY_LOOKS = /^(?:|\[+|:|awk|basename|break|case|cat|cd|chmod|continue|cut|date|diff|dirname|do|done|echo|else|esac|exit|export|false|fi|file|for|grep|head|jq|ls|mkdir|popd|printf|pushd|pwd|realpath|rg|set|shasum|sleep|stat|tail|test|touch|tr|true|type|unset|wait|wc|which|\}|\))$/;
/** Programs that write only what they are given by name, or into a folder they are given by name. */
const WRITES_WHAT_IT_NAMES = /^(?:cp|ln|mktemp|mv|rm|sed|sort|tee|uniq)$/;
const GH_FETCHES = /^(?:checkout|co|clone|download|sync)$/;
const GIT_LEAVES_FILES = /^(?:add|branch|commit|config|describe|diff|fetch|log|ls-files|ls-remote|merge-base|push|remote|rev-list|rev-parse|show|status|tag)$/;

/** Where the text of a file comes from by the time it is posted: 'disk', the number of a here-document, or 'unknown'. */
function whoWroteLast(file, earlier) {
  let from = 'disk';
  for (const step of earlier) {
    const isIt = (w) => {
      const known = settle(w, step.vars);
      const named = known && resolved(known.text, step);
      return !named || named === file || file.startsWith(named + path.sep);
    };
    const program = programOf(step.rest);
    const args = step.rest.slice(programAt(step.rest) + 1);
    const target = step.writes.find(isIt) ?? (program === 'tee' ? args.find(isIt) : undefined);
    if (target && !target.appends && step.stdin?.doc !== undefined && /^(?:cat|tee)$/.test(program) && args.length <= 1 && !args.some((w) => w.text === '-a')) from = step.stdin.doc;
    else if (target) from = 'unknown';
    else if (ONLY_LOOKS.test(program)) continue;
    else if (program === 'gh') { if (GH_FETCHES.test(args[1]?.text)) from = 'unknown'; }
    else if (program === 'git') { if (!GIT_LEAVES_FILES.test(gitCall(args).command)) from = 'unknown'; }
    else if (program === 'sed' && !args.some((w) => /^(?:-[A-Za-z]*i|--in-place)/.test(w.text))) continue;
    // A copy is written where the last word says. The words before it are only read.
    else if (!WRITES_WHAT_IT_NAMES.test(program) || (program === 'cp' ? args.slice(-1) : args).some(isIt)) from = 'unknown';
  }
  return from;
}

// --- git push without the check ---

/** The words after `git`: its own options, the command, and what that is given. */
function gitCall(words) {
  const own = [];
  let i = 0;
  for (; i < words.length && words[i].text.startsWith('-'); i += 1) {
    const takesAWord = /^(?:-C|-c|--git-dir|--work-tree|--namespace|--config-env)$/.test(words[i].text);
    own.push({ flag: words[i].text, word: takesAWord ? words[i += 1] : undefined });
  }
  return { own, command: words[i]?.text ?? '', args: words.slice(i + 1) };
}

/** Would this line push to the public repository without the check in front of it? */
export function skipsTheCheck({ command, cwd, name, env = process.env }) {
  if (!/--no-verify|hookspath/i.test(command)) return false;
  const remotesIn = remotesFinder(name, cwd);
  return commandsOf(withoutHereDocs(command).line, { dir: cwd, vars: env }).some((step) => {
    const at = step.rest.findIndex((w) => /^(?:.*[\\/])?git(?:\.exe)?$/.test(w.text));
    if (at < 0) return false;
    const { own, command: verb, args } = gitCall(step.rest.slice(at + 1));
    if (verb !== 'push') return false;
    if (!args.some((w) => w.text === '--no-verify') && !own.some((o) => /^core\.hookspath=/i.test(o.word?.text ?? ''))) return false;

    const folder = own.filter((o) => o.flag === '-C' && o.word).reduce((dir, { word }) => resolved(word.text, { ...step, dir }), step.dir);
    const to = args.find((w, n) => !w.text.startsWith('-') && !/^(?:-o|--push-option|--receive-pack|--exec|--repo)$/.test(args[n - 1]?.text ?? ''));
    const known = to && settle(to, step.vars)?.text;
    const remotes = remotesIn(folder);
    return known ? remotes.includes(known) || addressedTo(known, name) : remotes.length > 0;
  });
}
