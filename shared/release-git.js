/**
 * The git half of the release check (v1.31.5), with git injected so every rule is testable.
 *
 * What a release needs to know from the repository: which branch, what its base is, how far
 * behind that base it is (the one blocking check — a rule written after it happened), the last
 * tag, and the commits since. Nothing here tags or pushes.
 */

/** Flags after `git tag` that list, verify or delete rather than create. */
const TAG_NOT_A_RELEASE = /^(-l|--list|-d|--delete|-n\d*|-v|--verify|--contains|--no-contains|--points-at|--merged|--no-merged|--sort(=.*)?|--format(=.*)?|--column(=.*)?|--no-column)$/;
/** Flags `git tag` takes while creating; `-m` and `-F` consume the next token. */
const TAG_CREATE_FLAG = /^(-a|-s|-f|--force|-e|--annotate|--sign|--no-sign|-u|--local-user(=.*)?|--cleanup(=.*)?|--create-reflog|-m|--message(=.*)?|-F|--file(=.*)?)$/;
/** What makes `git push` take refs off the remote instead of sending them: `--delete`, or `-d` alone or in a cluster. */
const PUSH_TAKES_AWAY = /^(?:--delete|-[A-Za-z]*d[A-Za-z]*)$/;

/** Quoted text blanked and the command split on `&&`, `||`, `;`, `|` and newlines. */
function segmentsOf(command) {
  const blanked = command.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""');
  return blanked.split(/&&|\|\||;|\||\n/).map((x) => x.trim()).filter(Boolean);
}

/** `git tag v1.2.3`, `git tag -a v1 -m x`, `git push --tags`, `git push origin v1.2.3` — a release.
 *  `git tag`, `git tag -l`, `git tag -d x`, `git tag --sort=…`, a `git tag` inside a quoted
 *  string (a commit message that mentions it) — not. Nor is a push that only takes tags off the
 *  remote (`git push --delete origin v1.2.3`, `git push origin :refs/tags/v1.2.3`). */
export function isReleaseCommand(command) {
  if (typeof command !== 'string') return false;
  for (const seg of segmentsOf(command)) {
    const tag = seg.match(/\bgit\s+tag\b(.*)$/);
    if (tag) {
      const tokens = tag[1].trim().split(/\s+/).filter(Boolean);
      let names = 0;
      let skipNext = false;
      let listing = false;
      for (const tok of tokens) {
        if (skipNext) { skipNext = false; continue; }
        if (TAG_NOT_A_RELEASE.test(tok)) { listing = true; break; }
        if (TAG_CREATE_FLAG.test(tok)) { if (tok === '-m' || tok === '-F' || tok === '--message' || tok === '--file' || tok === '-u' || tok === '--local-user') skipNext = true; continue; }
        if (tok.startsWith('-')) continue;
        names += 1;
      }
      if (!listing && names > 0) return true;
      continue;
    }
    const push = seg.match(/\bgit\s+push\b(.*)$/);
    if (!push) continue;
    const given = push[1].trim().split(/\s+/).filter(Boolean);
    if (given.some((tok) => PUSH_TAKES_AWAY.test(tok))) continue;
    // A refspec with nothing in front of its colon takes that ref off the remote as well.
    const sent = given.filter((tok) => !tok.startsWith(':')).join(' ');
    if (/(^|\s)(--tags|--follow-tags)(\s|$)|\brefs\/tags\/|(^|\s)v?\d+\.\d+(\.\d+)?(\s|$)/.test(sent)) return true;
  }
  return false;
}

/**
 * Where the thing that opens at `i` closes: a quote, a backtick, or the `(` of `$(…)` and `<(…)`.
 * What runs inside another command has quotes and brackets of its own, and they are stepped over.
 * @returns {number} the index of the closing character, or -1 when it never closes
 */
export function closes(line, i) {
  const opened = line[i];
  if (opened === '\'') return line.indexOf('\'', i + 1);
  for (let j = i + 1; j < line.length; j += 1) {
    const c = line[j];
    if (c === '\\') j += 1;
    else if (opened === '`') { if (c === '`') return j; }
    else if (opened === '"') {
      if (c === '"') return j;
      if (c === '`' || (c === '$' && line[j + 1] === '(')) {
        j = closes(line, c === '`' ? j : j + 1);
        if (j < 0) return -1;
      }
    } else if (c === ')') return j;
    else if (c === '\'' || c === '"' || c === '`' || c === '(') {
      j = closes(line, j);
      if (j < 0) return -1;
    }
  }
  return -1;
}

/**
 * The line as the shell would read it: each simple command, where it sits, its words with the
 * quotes removed, and what runs inside it (`inner`: what stands between `$(` and `)`, between
 * backticks, in `<(…)`). A word whose value only the shell can work out (`$SHA`, `$(…)`) is marked
 * rather than guessed at. `line` is the command with its continuation lines joined the way the shell
 * joins them: the backslash and the line break taken out and nothing put in. Positions are in it.
 *
 * `plain` is false when the line holds something this reader does not follow: a here-document,
 * `$'…'`, a quote or a `$(` that never closes, a backtick with backslashes of its own, a line
 * carried on with a backslash where the shell carries nothing on (in a comment, between single
 * quotes) or inside another command. The words are still the best reading there is, but whoever
 * acts on being sure of them — taking words out of the line, letting a release through — has to
 * look at `plain` first.
 *
 * @returns {{ line: string, plain: boolean, commands: Array<{ start: number, end: number, inner: string[], words: Array<{ text: string, dynamic: boolean, start: number, end: number }> }> }}
 */
export function shellCommands(command) {
  // Checked in bash and zsh: `one\` + `two` is onetwo, and after two backslashes the line just ends.
  // `joins` is where in `line` a line break was taken out.
  const joins = [];
  let taken = 0;
  const line = command.replace(/(?<!\\)((?:\\\\)*)\\\n/g, (pair, kept, at) => {
    taken += 2;
    joins.push(at + pair.length - taken);
    return kept;
  });
  const joinedWithin = (from, to) => joins.some((j) => j > from && j <= to);
  const commands = [];
  let plain = true;
  let start = 0;
  let words = [];
  let inner = [];
  let word = null;
  const wordAt = (i) => { word ||= { text: '', dynamic: false, start: i, end: i }; return word; };
  const endWord = (at) => { if (word) words.push({ ...word, end: at }); word = null; };
  const endCommand = (at, next = at + 1) => {
    endWord(at);
    if (words.length) commands.push({ start, end: at, words, inner });
    words = [];
    inner = [];
    start = next;
  };
  /** Up to where the thing opening at `i` closes; to the end of the line when it never does. */
  const through = (i) => {
    const end = closes(line, i);
    if (end < 0) plain = false;
    return end < 0 ? line.length : end;
  };
  /**
   * Notes the command that runs between `open` (a backtick, or the bracket of `$(`) and where that
   * closes, and says where that is. It is noted as it stands in the joined line and followed no
   * further: a backtick keeps backslashes of its own, and a line break taken out in there may have
   * been what ended a comment.
   */
  const runsInside = (open) => {
    const close = through(open);
    if (close < line.length) {
      const text = line.slice(open + 1, close);
      if ((line[open] === '`' && text.includes('\\')) || joinedWithin(open, close)) plain = false;
      inner.push(text);
    }
    return close;
  };
  // The `&` of `2>&1` and `&>file` belongs to a redirect, and so does the `|` of `>|`; what follows
  // either is still this command.
  const separates = (i) => line[i] === ';' || line[i] === '\n'
    || (line[i] === '|' && line[i - 1] !== '>')
    || (line[i] === '&' && !/[<>]/.test(line[i - 1] ?? '') && line[i + 1] !== '>');
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (c === '\\') {
      // Outside quotes a backslash makes the next character only itself: `\;` ends nothing and
      // `\"` opens nothing.
      wordAt(i).text += line[i + 1] ?? '';
      i += 1;
    } else if (c === '\'') {
      const end = through(i);
      // Between single quotes a backslash is a backslash, and the line break after it stays.
      if (joinedWithin(i, end)) plain = false;
      wordAt(i).text += line.slice(i + 1, end);
      i = end;
    } else if (c === '"') {
      const end = through(i);
      const w = wordAt(i);
      let noted = i;
      for (let j = i + 1; j < end; j += 1) {
        // Between double quotes a backslash hides only what the shell would otherwise read there.
        if (line[j] === '\\' && /[$`"\\]/.test(line[j + 1] ?? '')) j += 1;
        else if (line[j] === '$' || line[j] === '`') {
          w.dynamic = true;
          const open = line[j] === '`' ? j : line[j + 1] === '(' ? j + 1 : -1;
          if (open > noted) noted = runsInside(open);
        }
        w.text += line[j] ?? '';
      }
      i = end;
    } else if (c === '`' || ((c === '$' || c === '<' || c === '>') && line[i + 1] === '(')) {
      // Another command runs in here. Its own `;` and `|` end nothing out here.
      const end = runsInside(c === '`' ? i : i + 1);
      const w = wordAt(i);
      w.dynamic = true;
      w.text += line.slice(i, end + 1);
      i = end;
    } else if (c === '#' && !word) {
      // A comment ends with its own line. A backslash at the end of it carries nothing on (checked
      // in bash and zsh): what follows is the next command, and the joined line no longer shows it.
      const newline = line.indexOf('\n', i);
      const stop = newline < 0 ? line.length : newline;
      const carried = joins.find((j) => j > i && j < stop);
      if (carried === undefined) i = stop - 1;
      else {
        plain = false;
        endCommand(carried, carried);
        i = carried - 1;
      }
    } else if (separates(i)) endCommand(i);
    else if (/\s/.test(c)) endWord(i);
    else {
      const w = wordAt(i);
      if (c === '$') {
        w.dynamic = true;
        // `$'…'` and `$"…"` have escapes of their own, which are not followed here.
        if (line[i + 1] === '\'' || line[i + 1] === '"') plain = false;
      }
      if (c === '<' && line[i + 1] === '<') {
        // `<<<` hands over one word; `<<` hands over the lines that follow, which are not commands.
        const hereString = line[i + 2] === '<';
        if (!hereString) plain = false;
        w.text += hereString ? '<<' : '<';
        i += hereString ? 2 : 1;
      }
      w.text += c;
    }
  }
  endCommand(line.length);
  return { line, plain, commands };
}

/**
 * The flags of `gh` whose value is written for people to read: the title and body of a pull request
 * or an issue, the notes of a release. Only the verbs checked against `gh … --help` (2.89) are here;
 * `-b` is a branch for `gh pr checkout` and `-t` a template elsewhere.
 */
const GH_WITH_PROSE = /^(?:pr (?:create|edit|merge|comment|review)|issue (?:create|edit|comment)|release (?:create|edit))$/;
const PROSE_FLAG = /^(?:--title|--body|--notes|--subject|-t|-b|-n)$/;

/**
 * The line without the words written for people to read.
 *
 * A rule about `git push … v1.2.0` read on past the `&&` and found the version in the title of the
 * pull request opened there. The title of a pull request releases nothing, so it is taken out
 * before a rule joins one command to the next. `owners` are the commands it was taken from, whole,
 * for a rule that is about such a command itself.
 *
 * Nothing is taken out that the shell has a say in (`--title "$(…)"`), and nothing at all when the
 * line is not `plain`: a word wrongly taken for a title would hide what it holds.
 *
 * @param {string} command
 * @returns {{ line: string, text: string, owners: string[] }} `line` is the command as the shell
 *   joins it; `text` is that line with the prose out, and the same string when there was none
 */
export function withoutProse(command) {
  const { line, plain, commands } = shellCommands(command);
  const untouched = { line, text: line, owners: [] };
  if (!plain) return untouched;
  const cuts = [];
  const owners = [];
  for (const c of commands) {
    const [tool, group, verb] = c.words;
    if (tool.text !== 'gh' || c.words.slice(0, 3).some((w) => w.dynamic) || !GH_WITH_PROSE.test(`${group?.text} ${verb?.text}`)) continue;
    const before = cuts.length;
    for (let i = 3; i < c.words.length; i += 1) {
      const w = c.words[i];
      const value = c.words[i + 1];
      const raw = line.slice(w.start, w.end);
      const joined = raw.indexOf('=');
      if (PROSE_FLAG.test(w.text)) {
        if (value && !value.dynamic) cuts.push([value.start, value.end]);
        i += 1;
      } else if (joined > 0 && !w.dynamic && PROSE_FLAG.test(raw.slice(0, joined)) && raw.startsWith('--')) {
        cuts.push([w.start + joined + 1, w.end]);
      }
    }
    if (cuts.length > before) owners.push(line.slice(c.start, c.end));
  }
  if (!cuts.length) return untouched;
  let text = '';
  let from = 0;
  for (const [a, b] of cuts) {
    text += `${line.slice(from, a)}""`;
    from = b;
  }
  return { line, text: text + line.slice(from), owners };
}

/** The words `git push` was given, or null when this command is not a push. */
export function pushedWords({ words }) {
  const at = words.findIndex((w, i) => w.text === 'git' && words[i + 1]?.text === 'push');
  return at < 0 ? null : words.slice(at + 2);
}

/**
 * Short flags that take the next word, alone or at the end of a cluster (`-am "text"`). A cluster
 * that goes on after such a letter has its word stuck to it (`-mAlbum`) and takes no other.
 */
const TAG_FLAG_TAKES_A_WORD = /^(-[^mFu-]*[mFu]|--message|--file|--local-user|--cleanup|--trailer)$/;
const PUSHED_TAG = /^(?:refs\/tags\/(.+)|(v?\d+\.\d+(?:\.\d+)?))$/;

/**
 * Which commit each tag in the line goes on.
 *
 * `target` is what the command names, or null when it names nothing — the tag then goes wherever
 * HEAD is. Pushing a tag is about the commit that tag is already on, unless the same line made it;
 * a push that makes the tag out of something else (`main:refs/tags/v1.2.0`) puts it on that, and
 * one that takes tags off the remote (`--delete`, `:refs/tags/v1.2.0`) puts them on nothing.
 * @returns {Array<{ tag: string|null, target: string|null }>}
 */
export function tagTargets(command) {
  if (!isReleaseCommand(command)) return [];
  const found = [];
  const made = new Set();
  for (const { words } of shellCommands(command).commands) {
    const at = words.findIndex((w, i) => w.text === 'git' && /^(tag|push)$/.test(words[i + 1]?.text));
    if (at < 0) continue;
    const rest = words.slice(at + 2);
    if (words[at + 1].text === 'tag') {
      if (rest.some((w) => TAG_NOT_A_RELEASE.test(w.text))) continue;
      const names = rest.filter((w, i) => !w.text.startsWith('-') && !TAG_FLAG_TAKES_A_WORD.test(rest[i - 1]?.text ?? ''));
      if (!names.length) continue;
      const [tag, target] = names;
      made.add(tag.text);
      found.push({ tag: tag.text, target: target && !target.dynamic ? target.text : null });
    } else if (rest.some((w) => PUSH_TAKES_AWAY.test(w.text))) {
      continue;
    } else if (rest.some((w) => /^--(follow-)?tags$/.test(w.text))) {
      found.push({ tag: null, target: null });
    } else {
      for (const w of rest) {
        // A leading `+` forces the push; where the tag goes is the same.
        const [from, to] = w.text.replace(/^\+/, '').split(':');
        const m = (to ?? from).match(PUSHED_TAG);
        const tag = m && (m[1] || m[2]);
        if (!tag) continue;
        if (to === undefined) {
          if (!made.has(tag) && !found.some((f) => f.tag === tag)) found.push({ tag, target: `refs/tags/${tag}` });
        } else if (from) {
          // Whatever else carries this name, the remote gets what stands before the colon.
          found.push({ tag, target: w.dynamic || /^(?:HEAD|@)$/.test(from) ? null : from });
        }
      }
    }
  }
  return found;
}

/**
 * @param {(args: string[]) => string} git  runs git with args, returns stdout, throws on failure
 * @param {string} [override]               --base from the command line
 * @returns {{ base: string|null, source: string }}
 */
export function detectBase(git, override) {
  if (override) return { base: override, source: 'option' };
  try {
    const head = git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).trim();
    // The symbolic ref survives the deletion of the branch it names; verify before trusting it,
    // or a stale origin/HEAD would make the one blocking check silently unmeasurable.
    if (head) {
      git(['rev-parse', '--verify', '--quiet', head]);
      return { base: head, source: 'origin/HEAD' };
    }
  } catch { /* unset, or pointing at a branch that is gone */ }
  for (const name of ['origin/main', 'origin/master']) {
    try {
      git(['rev-parse', '--verify', '--quiet', name]);
      return { base: name, source: 'fallback' };
    } catch { /* not there */ }
  }
  return { base: null, source: 'none' };
}

const quiet = (git, args) => { try { return git(args).trim(); } catch { return null; } };

/**
 * The commit a name points at, when it is the name of one: a commit id, a tag, a branch here or as
 * fetched, or any of them counted back from (`v1.2.0~2`). HEAD is not such a name. It is wherever
 * this checkout was left, which is the very thing the check doubts, so it answers null and the
 * checkout is judged instead.
 *
 * `branch` is set when the name is a branch of this repository and no more than that. Such a branch
 * is a checkout too, this folder's or somebody else's, and is held to what a checkout is held to.
 *
 * @returns {{ commit: string|null, branch?: string }|null}  `commit` null: a commit id this repository does not have
 */
function standingCommit(git, name) {
  if (!name) return null;
  const [, root, back] = name.replace(/\^\{(commit)?\}$/, '').match(/^([\s\S]*?)((?:[~^]\d*)*)$/);
  const commitAt = (rev) => quiet(git, ['rev-parse', '--verify', '--quiet', `${rev}${back}^{commit}`]) || null;
  if (/^[0-9a-f]{7,40}$/i.test(root)) return { commit: commitAt(root) };
  // In the order git itself looks a name up.
  for (const ref of [root.startsWith('refs/') ? root : '', `refs/tags/${root}`, `refs/heads/${root}`, `refs/remotes/${root}`]) {
    const kind = ref.match(/^refs\/(tags|heads|remotes)\/(.+)$/);
    if (!kind) continue;
    const commit = commitAt(ref);
    if (commit) return kind[1] === 'heads' && !back ? { commit, branch: kind[2] } : { commit };
  }
  return null;
}

/**
 * Where the tags in this command go, measured against the base — or null when any of them follows
 * the checkout, because then the checkout is what has to be judged.
 *
 * bug report #33: a tag naming the newest commit of origin/main was denied for the state of a folder
 * it had nothing to do with.
 *
 * The commit this checkout is on follows the checkout however it is written. Told that its branch
 * lags, the quickest thing to do is to spell out the id of where it already is, and that is the
 * same stale release.
 */
function placeTags(git, base, command) {
  // A line that releases nothing (all it does to a tag is take it off the remote) puts no tag
  // anywhere, and the folder it runs in is not what goes out either.
  if (typeof command === 'string' && command.trim() && !isReleaseCommand(command)) return [];
  const targets = tagTargets(command);
  if (!targets.length) return null;
  const here = quiet(git, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  const placed = [];
  for (const { tag, target } of targets) {
    const at = standingCommit(git, target);
    if (!at || (at.commit && at.commit === here)) return null;
    const { commit, branch } = at;
    placed.push({
      tag,
      target,
      commit,
      branch,
      behind: commit ? behindCount(git, base, commit) : null,
      onBase: Boolean(commit && base && quiet(git, ['merge-base', '--is-ancestor', commit, base]) !== null),
    });
  }
  return placed;
}

export function currentBranch(git) {
  try { return git(['rev-parse', '--abbrev-ref', 'HEAD']).trim() || null; } catch { return null; }
}

/** Commits on `base` that `at` lacks. null when it cannot be measured. */
export function behindCount(git, base, at = 'HEAD') {
  if (!base) return null;
  try {
    const out = git(['rev-list', '--count', `${at}..${base}`]).trim();
    const n = Number.parseInt(out, 10);
    return Number.isInteger(n) ? n : null;
  } catch { return null; }
}

export function lastTag(git, at) {
  try { return git(['describe', '--tags', '--abbrev=0', ...(at ? [at] : [])]).trim() || null; } catch { return null; }
}

/** `[{ hash, subject }]` since `tag` (or all of them when there is no tag). */
export function commitsSince(git, tag, at = 'HEAD') {
  try {
    const range = tag ? `${tag}..${at}` : at;
    const out = git(['log', '--format=%h%x09%s', range]).trim();
    if (!out) return [];
    return out.split('\n').map((line) => {
      const [hash, ...rest] = line.split('\t');
      return { hash, subject: rest.join('\t') };
    });
  } catch { return []; }
}

export function tagDate(git, tag) {
  if (!tag) return null;
  try { return git(['log', '-1', '--format=%cI', tag]).trim() || null; } catch { return null; }
}

/**
 * Everything the git half knows, in one object.
 * @param {(args: string[]) => string} git
 * @param {{ base?: string, command?: string }} [opts]  command: the line about to run, so the
 *   commit it tags is judged rather than whatever this folder is on
 */
export function isInsideRepository(git) {
  try { return git(['rev-parse', '--is-inside-work-tree']).trim() === 'true'; } catch { return false; }
}

export function gitFacts(git, opts = {}) {
  if (!isInsideRepository(git)) {
    return { inRepo: false, branch: null, base: null, baseSource: 'none', behind: null, lastTag: null, since: null, commits: [] };
  }
  const { base, source } = detectBase(git, opts.base);
  const placed = placeTags(git, base, opts.command);
  const at = placed?.find((p) => p.commit)?.commit;
  const tag = lastTag(git, at);
  return {
    inRepo: true,
    branch: currentBranch(git),
    base,
    baseSource: source,
    behind: behindCount(git, base),
    placed,
    lastTag: tag,
    since: tagDate(git, tag),
    commits: commitsSince(git, tag, at),
  };
}

/** One line about a tag that names its commit, in terms of what the server will be running. */
function whereItGoes({ tag, target, commit, branch, behind, onBase }, base) {
  if (!commit) return `? OwnMind could not find ${target.slice(0, 12)} in this folder, so it did not compare it with ${base || 'a base'}`;
  const goes = `${tag} goes on ${commit.slice(0, 9)}`;
  if (!base || behind === null) return goes;
  if (behind === 0) return onBase ? `${goes}, the latest commit of ${base}` : `${goes}, which has everything on ${base} and commits of its own`;
  if (branch) return `${goes}, where branch ${branch} is`;
  return onBase
    ? `! ${goes}, ${behind} commit(s) older than the latest ${base}: releasing it takes the server back to that point, so check that this is meant`
    : `${goes}, which is not on ${base}`;
}

/**
 * The report, as lines. `Blocking:` first and alone; everything else is for the person to
 * read, and says so.
 *
 * @param {object} facts    from gitFacts
 * @param {object|null} server  the answer of GET /api/release/check, or null when unreachable
 * @returns {{ blocking: string[], lines: string[] }}
 */
export function buildReleaseReport(facts, server) {
  const blocking = [];
  if (facts.inRepo === false) {
    return { blocking, lines: ['Blocking:', '  OwnMind found nothing that blocks this release', '', 'For you to read (a reminder, not a check):', '  this folder is not inside a git repository, so OwnMind has nothing to check here'] };
  }
  const placed = facts.placed || [];
  for (const p of placed) {
    if (!(p.behind > 0)) continue;
    // A branch of this repository that lags is a stale checkout by another name, on the base or not.
    if (p.branch) {
      blocking.push(`${p.tag} goes on ${p.commit.slice(0, 9)}, where branch ${p.branch} is, ${p.behind} commit(s) behind ${facts.base}. Bring ${p.branch} up to date first. If the latest ${facts.base} itself is what should go out, tag that instead: git tag <name> ${facts.base}`);
    } else if (!p.onBase) {
      blocking.push(`${p.tag} goes on ${p.commit.slice(0, 9)}, which is ${p.behind} commit(s) behind ${facts.base} and not part of it. Run: git merge ${facts.base}, or tag a commit that is on ${facts.base}`);
    }
  }
  if (!facts.placed && facts.base && Number.isInteger(facts.behind) && facts.behind > 0) {
    blocking.push(`Branch ${facts.branch || '?'} is ${facts.behind} commit(s) behind ${facts.base}. Run: git merge ${facts.base}. If the latest ${facts.base} itself is what should go out, tag that instead: git tag <name> ${facts.base}`);
  }

  const lines = [];
  lines.push('Blocking:');
  if (blocking.length === 0) lines.push('  OwnMind found nothing that blocks this release');
  for (const b of blocking) lines.push(`  ✗ ${b}`);
  lines.push('');
  lines.push('For you to read (a reminder, not a check):');
  for (const p of placed) lines.push(`  ${whereItGoes(p, facts.base)}`);
  lines.push(`  branch ${facts.branch || '?'}, base ${facts.base || 'unknown'}${facts.baseSource === 'fallback' ? ' (guessed; pass --base to set it)' : ''}`);
  if (!facts.base) lines.push('  ? OwnMind could not tell which branch this one is based on; you can pass --base <branch>');
  if (!facts.placed && facts.base && facts.behind === null) lines.push('  ? OwnMind could not measure how far behind the base this branch is; check it yourself');
  lines.push(`  last tag ${facts.lastTag || 'none (counting from the first commit)'}, ${facts.commits.length} commit(s) since (OwnMind compares against what is fetched; run git fetch first if in doubt)`);

  if (!server) {
    lines.push('  ? OwnMind could not reach its server, so you have to check cards, lessons and standards yourself');
    return { blocking, lines };
  }

  const cards = server.cards || { pending: [], ready: [] };
  if (cards.unavailable) lines.push('  ? cards: your OwnMind server does not keep task cards yet, so you have to check them yourself');
  else if (cards.pending.length === 0 && cards.ready.length === 0) lines.push('  cards: none for this project');
  else {
    lines.push(`  cards: ${cards.ready.length} reviewed, ${cards.pending.length} not yet`);
    for (const c of cards.pending) lines.push(`    - #${c.id} ${c.status}${c.holder ? ` (${c.holder})` : ''} — ${c.title}`);
  }

  if (server.lessons && Number.isInteger(server.lessons.new)) {
    lines.push(server.lessons.new > 0
      ? `  lessons: ${server.lessons.new} from this project since the last tag still waiting on /inbox/lessons`
      : '  lessons: none waiting');
  }

  const standards = Array.isArray(server.standards) ? server.standards : [];
  if (standards.length > 0) {
    lines.push(`  team standards for a release (${standards.length}), in full:`);
    for (const s of standards) {
      lines.push(`    ## ${s.title}`);
      for (const l of String(s.content || '').split('\n')) lines.push(`    ${l}`);
    }
  } else {
    lines.push('  team standards tagged for release: none');
  }
  return { blocking, lines };
}
