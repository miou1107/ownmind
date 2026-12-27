# Tasks: check before public

## The list
- [x] `shared/public-check.js`: words, digests, shapes, `buildList` (server) and `checkLines` (computer)
- [x] `shared/public-check-samples.js`: invented values, users and mail domains
- [x] `.github/public-names.txt`: names that are public on purpose
- [x] `src/routes/public-check.js`: `GET /api/public-check/list`, admins only

## Reading what goes out
- [x] `hooks/lib/public-check-git.js`: the commits of a push, a tag message, a whole version
- [x] `hooks/lib/public-check-gh.js`: what a line posts with `gh`; a push that goes around the check
- [x] `hooks/lib/public-check-reader.js`: parts, prompt, answers, what was read already
- [x] `hooks/lib/ask-local-ai.js`: starting the user's own AI, taken out of `local-judge.js`

## Deciding and telling
- [x] `hooks/lib/public-check.js`: compare, read, ask, as one function
- [x] `hooks/lib/public-check-approval.js`: questions, a person's yes, what was let through
- [x] `hooks/lib/public-check-report.js` and `hooks/locales/*.json`

## In front of the ways out
- [x] `hooks/ownmind-public-check.js`: pre-push, `--text`, `--since`, `--tree`, `--allow`
- [x] `hooks/ownmind-git-passthrough`: runs it first, for this repository only
- [x] `hooks/lib/public-check-command.js` and `hooks/ownmind-iron-rule-check.js`: `gh`, `--no-verify`, `--allow`

## The repository itself
- [x] hosts and computer names in it replaced with invented ones
- [x] `scripts/privacy-scan.js` on the shared rules
- [x] README in three languages, FILELIST, CHANGELOG, `docs/release-check.md`

## Checked
- [x] real `git push` and real hook payloads: `tests/public-check-push.test.js`, `tests/public-check-hook.test.js`
- [x] names and keys that were in this repository once: every commit and every text that held one is stopped
- [x] a push of this change with the AI reading it: 4,158 lines in 31 seconds, 15 after small changes, no
  false alarm from the reading. A whole version: 285,220 lines in 12 seconds

## Review of the design (AI, not checked by a person)

Taken over: the list for admins only and one unreadable password does not take the rest down with it; the
address compared in the shell, stdin copied, the private Node found; the `gh` check in front of every early
exit, and refusing on an error; a file written on the same line, short flags and the implicit POST of
`gh api`; the commits since the last version, messages and file names; names that are everyday words;
more formats of keys; tests with real processes; outsiders are only checked for shapes; line numbers left
out of what is remembered.

Not taken over:
- smaller parts for the AI, fewer at once: measured, 24,000 characters take as long as 6,000 and all planted
  lines were found.
- cutting words differently at signs: the code kept them whole already, the text of the specification did not
  say so.
- only warning about files that are not text: nobody but a person can tell what is on a picture.
- letting nothing through from the conversation: the owner decided that their own yes is enough and that the
  AI may not decide.

## Review of the program (AI, not checked by a person)

Taken over, each with a test that failed first: not knowing which repository this is counts as an error; the
text is read also while the server is down; a release only for a tag that has been pushed; a quoted path to
`gh`, `cd` inside `( )`, `GH_REPO="$NAME"`, `.GIT`; names in two scripts or with a sign in them, parts of a
mailbox name, long stored values; the coarse look when the check cannot be loaded; a path in the command that
every shell understands; names of files counted into the size of a part; short flags that say who or which;
phone numbers out of a hash; one yes for one question; an AI still reading is stopped with the check; tests
for the order of the checks in the hook, a computer without an account, `core.hooksPath`, the private Node
and the time limit.

Not taken over:
- mailbox names of three letters and everyday words: in lower case they stand in every second file.
- letting a file with a zero byte or a picture through: nobody but a person can tell what is on it, and the
  answer is remembered.
- version numbers of four parts and everyday words at the beginning of a sentence: the whole project gives no
  false alarm with the real list.
- taking the reading of commands down to the simplest form: a here-document, `$(cat file)` and a file written
  on the same line are how an AI posts most of the time, and each refusal costs a round.
- the mark between the hook and `--allow`: without it the command could not tell a person's yes from its own.
- copying what git sends only when two programs need it: it was so before, and stays as it is for every other
  repository.

## Second review of the program, after those changes (AI, not checked by a person)

Taken over, each with a test that failed first: a line with an approved word on it is read by the AI like any
other; a name or key right beside a dash, an arrow or a bullet; a computer name without `.local`; every place
of a finding instead of the first in a file; brackets in quotes, `popd`, `cd --` and a folder that the line
makes first, after which a post was taken for one to another repository; `/dev/stdin`; `--add-topic` and
`--discussion-category`; a pushed name with a space in it; other advice for commits that are public already;
nothing to check is not nothing found; the yes has to be typed, more ways to say it are understood, and one with
a condition is none; what was
stopped without need (`task-cards-...` as a key, `logo@2x.png` and `user:token@` as a mailbox, `info@`, a
laptop as a name, a question to graphql with a variable, `xargs gh pr close`); a long line without white space;
a time limit for asking GitHub about a tag. Eight more tests for what could be broken without one failing.

Not taken over:
- comparing the messages of commits that are public already when a version goes out: they cannot be changed any
  more, and the AI reads them. `docs/public-check.md` says so now.
- a finding that could not be read is remembered by its commit, so a rebase asks again; a push by address from a
  copy without a remote reads the whole history; answered questions stay on disk. All rare or small.
