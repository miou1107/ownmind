/**
 * What git would put on the public repository, as lines with a file and a number (v1.33.26).
 *
 * The part of the check before going public that reads git. Nothing in here decides anything: it says
 * which commits the public repository does not have yet, what each of them adds, and what stands in a
 * whole version. It also says what it could NOT read. A file that is not text, or fewer lines than git
 * itself counts, is handed on as a problem, because "nothing found" in something nobody read looks the
 * same as a pass.
 */

import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

// --- which repository ---

/** `owner/name`, whatever stands in front of it and however it is written. */
const ownerAndName = (address) => String(address ?? '').trim().replace(/[/\\]+$/, '').replace(/\.git$/i, '')
  .split(/[/:\\]/).slice(-2).join('/').toLowerCase();

/**
 * The public repository, as this package names it. Throws when it cannot be told: every push would look
 * like one to somewhere else.
 */
export function repositoryName(packageFile = new URL('../../package.json', import.meta.url)) {
  const { repository } = JSON.parse(fs.readFileSync(packageFile, 'utf8'));
  const name = ownerAndName(repository?.url ?? repository);
  if (!/^[^/]+\/[^/]+$/.test(name)) throw new Error('package.json does not say which repository this is');
  return name;
}

/** @param {string} name as `repositoryName` gives it */
export const addressedTo = (address, name) => ownerAndName(address) === name;

// --- git ---

/** @returns {(args: string[], opts?: { input?: string, bytes?: boolean, timeout?: number }) => string|Buffer} git in this folder; throws what git says */
export function gitIn(dir) {
  return (args, { input, bytes = false, timeout } = {}) => execFileSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd: dir,
    timeout,
    input: Buffer.from(input ?? ''),
    encoding: bytes ? 'buffer' : 'utf8',
    maxBuffer: 1024 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

/** The remotes of this copy that lead to the public repository. */
export function publicRemotes(git, name) {
  const lines = git(['remote', '-v']).split('\n').map((l) => l.match(/^(\S+)\t(.+) \((?:fetch|push)\)$/)).filter(Boolean);
  return [...new Set(lines.filter(([, , address]) => addressedTo(address, name)).map(([, remote]) => remote))];
}

/**
 * What git hands a pre-push hook on stdin: `<local ref> <object> <remote ref> <object there>`. A ref
 * that is taken away has no object of its own and sends nothing.
 *
 * @returns {Array<{ ref: string, name: string, sha: string, had: string|null }>}
 */
export function pushedRefs(stdin) {
  const none = /^0+$/;
  return String(stdin ?? '').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    // From the end: what is pushed may be called `(delete)` or `main@{1 day ago}`.
    const [, sha, ref, had] = l.match(/ ([0-9a-f]{40,64}) (\S+) ([0-9a-f]{40,64})$/) ?? [];
    if (!sha) throw new Error('what git is going to push could not be read');
    return { ref, name: ref.replace(/^refs\/(?:heads|tags)\//, ''), sha, had: none.test(had) ? null : had };
  }).filter(({ sha }) => !none.test(sha));
}

/** The commits these refs would bring to the public repository, oldest first. */
export function newCommits(git, refs, remotes) {
  if (!refs.length) return [];
  const known = refs.map((r) => r.had).filter((sha) => {
    if (!sha) return false;
    try { git(['cat-file', '-e', `${sha}^{commit}`]); return true; } catch { return false; }
  });
  const without = [...known, ...remotes.map((r) => `--remotes=${r}`)];
  return git(['rev-list', '--reverse', ...refs.map((r) => r.sha), ...(without.length ? ['--not', ...without] : [])])
    .split('\n').filter(Boolean);
}

// --- a change ---

/**
 * Added and removed lines of a diff made with -U0. Lines are counted off by the numbers in the hunk
 * header, so a line of text that looks like a header (`++ b/x`) is still a line of text.
 */
export function readPatch(diff) {
  const added = [];
  const removed = [];
  let file = null;
  let [minus, plus, at] = [0, 0, 0];
  for (const raw of diff.split('\n')) {
    if (minus > 0 && raw[0] === '-') { minus -= 1; removed.push(raw.slice(1)); continue; }
    if (plus > 0 && raw[0] === '+') { plus -= 1; added.push({ file, line: at, text: raw.slice(1) }); at += 1; continue; }
    const hunk = raw.match(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (hunk) [minus, at, plus] = [Number(hunk[1] ?? 1), Number(hunk[2]), Number(hunk[3] ?? 1)];
    // git puts a tab behind a name with a space in it.
    else if (raw.startsWith('+++ ')) file = raw.slice(4).replace(/\t$/, '').replace(/^b\//, '');
  }
  return { added, removed };
}

/**
 * What git itself says a change adds: how many lines of text, and which files are not text. Read apart
 * from the diff, so "nothing to read" can be told from "could not read it".
 * @param {string} numstat `git diff --numstat -z`
 */
export function countAdded(numstat) {
  const parts = numstat.split('\0');
  let lines = 0;
  const notText = [];
  for (let i = 0; i < parts.length; i += 1) {
    const m = parts[i].match(/^(\d+|-)\t(\d+|-)\t([\s\S]*)$/);
    if (!m) continue;
    // A renamed file leaves its name empty here and gives the old and the new one after it.
    const name = m[3] === '' ? parts[i += 2] : m[3];
    if (m[1] === '-') notText.push(name);
    else lines += Number(m[1]);
  }
  return { lines, notText };
}

/** @param {string} raw `git diff --raw -z --no-abbrev` */
export function changedFiles(raw) {
  const files = [];
  const parts = raw.split('\0');
  for (let i = 0; i < parts.length; i += 1) {
    const m = parts[i].match(/^:\d+ \d+ ([0-9a-f]+) ([0-9a-f]+) ([A-Z])/);
    if (!m) continue;
    const two = m[3] === 'R' || m[3] === 'C';
    i += two ? 2 : 1;
    files.push({ file: parts[i], blob: m[2], sameContent: m[1] === m[2], newName: two || m[3] === 'A' });
  }
  return files;
}

/** Keeps the user's own git settings from printing something else: a diff tool, a converter, a rename as a new file. */
const PLAIN_DIFF = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--find-renames', '--diff-filter=d', '--ignore-submodules=none'];

/** One side of a commit: what `to` adds to `from`. */
function readChange(git, from, to) {
  const diff = (...args) => git([...PLAIN_DIFF, ...args, from, to]);
  const count = countAdded(diff('--numstat', '-z'));
  const files = changedFiles(diff('--raw', '-z', '--no-abbrev'));
  const { added, removed } = readPatch(diff('-U0', '--inter-hunk-context=0', '--src-prefix=a/', '--dst-prefix=b/'));
  return { count, files, added, removed };
}

const withText = (lines) => lines.filter((l) => l.text.trim() !== '');
const asLines = (file, text) => withText(text.split(/\r?\n/).map((t, i) => ({ file, line: i + 1, text: t })));
const nameLines = (file, names) => names.map((name, i) => ({ file, line: i + 1, text: name }));

/**
 * What a commit brings: its message, the names of its new files, the lines it adds. Of a merge the
 * lines that stand in neither side; the rest is told by the commits it brings together.
 *
 * What is in no file goes under a name of its own. `commit` says which commit has to be changed: a later
 * one that takes the line out again leaves it readable. `gone` holds the lines the commit takes away. The
 * same line put in elsewhere was public before.
 *
 * @returns {{ lines: Array<{ file: string, line: number, text: string, commit: string }>, problems: Array<object>, gone: Set<string> }}
 */
export function readCommit(git, sha) {
  const commit = sha.slice(0, 7);
  const short = `commit ${commit}`;
  const [, ...parents] = git(['rev-list', '--parents', '-n', '1', sha]).trim().split(' ');
  const message = asLines(`${short} (message)`, git(['show', '-s', '--no-show-signature', '--no-color', '--format=%B', sha]));
  const from = parents.length ? parents : [git(['hash-object', '-t', 'tree', '--stdin']).trim()];
  const sides = from.map((parent) => readChange(git, parent, sha));

  const inEvery = (list, key) => {
    const [first, ...others] = sides.map(list);
    const sets = others.map((l) => new Set(l.map(key)));
    return first.filter((x) => sets.every((s) => s.has(key(x))));
  };
  const added = inEvery((s) => s.added, (l) => `${l.line}\0${l.file}`);
  const files = inEvery((s) => s.files, (f) => f.file);
  const notText = inEvery((s) => s.count.notText.map((file) => ({ file })), (f) => f.file).map((f) => f.file);

  const problems = [];
  for (const { file, blob, sameContent } of files) {
    if (notText.includes(file) && !sameContent) problems.push({ kind: 'not_text', value: blob, file, line: 0, commit });
  }
  for (const l of [...message, ...added]) {
    if (l.text.includes('\ufffd')) problems.push({ kind: 'unreadable', value: `${sha}:${l.file}`, file: l.file, line: l.line, commit });
  }
  if (sides.some((s) => s.added.length !== s.count.lines)) problems.push({ kind: 'unreadable', value: sha, file: short, line: 0, commit });

  return {
    lines: [...message, ...nameLines(`${short} (names of new files)`, files.filter((f) => f.newName).map((f) => f.file)), ...withText(added)]
      .map((l) => ({ ...l, commit })),
    problems,
    gone: new Set(sides.length > 1 ? [] : sides[0].removed.map((t) => t.trim()).filter(Boolean)),
  };
}

// --- a push ---

/**
 * Everything a push would put on the public repository, as pieces for the check.
 *
 * A version is looked at as a whole, by comparison, because that is what gets installed everywhere.
 * What came in since the version before it is read as well when it did not pass this computer on its
 * way: merged on GitHub, or written somewhere else. What this computer has read already costs nothing.
 */
export function pushPieces(git, refs, name) {
  const fresh = newCommits(git, refs, publicRemotes(git, name));
  const pieces = fresh.map((sha) => readCommit(git, sha));
  pieces.push({
    lines: [...refs.map((r) => ({ file: 'name of a branch or tag', line: 1, text: r.name })), ...refs.flatMap((r) => readTagMessage(git, r))],
  });
  for (const ref of refs.filter((r) => r.ref.startsWith('refs/tags/') && VERSION.test(r.name))) {
    pieces.push({ ...readTree(git, ref.sha), read: false });
    const before = previousVersion(git, ref.sha, ref.name);
    if (!before) continue;
    for (const sha of git(['rev-list', '--reverse', ref.sha, '--not', before]).split('\n').filter(Boolean)) {
      if (!fresh.includes(sha)) pieces.push({ ...readCommit(git, sha), problems: [], compare: false });
    }
  }
  return pieces;
}

// --- a version ---

/** A tag that is a version: `v1.2.3`, `1.2.3-rc.1`. */
export const VERSION = /^v?\d+\.\d+\.\d+(?:[-.+][0-9A-Za-z.-]+)?$/;

/** The message of an annotated tag. A plain tag has none, and neither has a branch. */
export function readTagMessage(git, { ref, name, sha }) {
  if (!ref.startsWith('refs/tags/') || git(['cat-file', '-t', sha]).trim() !== 'tag') return [];
  const whole = git(['cat-file', 'tag', sha]);
  return asLines(`tag ${name} (message)`, whole.slice(whole.indexOf('\n\n') + 2));
}

/** The highest version whose commits are all in this one, or null for the first. */
export function previousVersion(git, sha, name) {
  return git(['for-each-ref', '--merged', `${sha}^{commit}`, '--sort=-v:refname', '--format=%(refname:strip=2)', 'refs/tags'])
    .split('\n').find((tag) => tag !== name && VERSION.test(tag)) ?? null;
}

/** git's own rule for "not text": a zero byte near the start. */
const NEAR_THE_START = 8000;

/** Every line of every text file of a commit, and the names of all its files. */
export function readTree(git, sha) {
  const files = git(['ls-tree', '-r', '-z', '--full-tree', sha]).split('\0')
    .map((entry) => entry.match(/^\d+ blob ([0-9a-f]+)\t([\s\S]+)$/)).filter(Boolean)
    .map(([, blob, file]) => ({ blob, file }));
  const out = git(['cat-file', '--batch'], { input: files.map((f) => `${f.blob}\n`).join(''), bytes: true });
  const lines = nameLines('names of files (git ls-tree)', files.map((f) => f.file));
  let at = 0;
  for (const { blob, file } of files) {
    const headerEnd = out.indexOf(10, at);
    const [id, , size] = out.toString('latin1', at, headerEnd).split(' ');
    if (id !== blob) throw new Error(`git did not give ${file}`);
    const from = headerEnd + 1;
    const to = from + Number(size);
    at = to + 1;
    if (!out.subarray(from, Math.min(to, from + NEAR_THE_START)).includes(0)) {
      for (const l of asLines(file, out.toString('utf8', from, to))) lines.push(l);
    }
  }
  return { lines };
}
