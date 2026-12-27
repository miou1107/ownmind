# Specification: check before public

## Which repository

The one in `repository.url` of this package, compared by `owner/name` without regard to case,
protocol, host alias, a trailing slash or `.git`. A push anywhere else, a fork included, is not
checked. When the package cannot say which repository that is, it is an error like any other.

`hooks/ownmind-git-passthrough` compares the address in the shell, so for every other repository it does
what it did before and nothing of the check is started. It runs the check before any other hook, gives it
its own copy of what git sends on stdin, and finds Node the way `ownmind-git-pre-commit` does
(`~/.ownmind/runtime/current` first).
A check that is missing or cannot start stops the push to this repository, and only that.

## The list (`GET /api/public-check/list`)

For admins, who can see the names of all accounts anyway. The answer:

```
{ "version": 1, "salt": "<32 hex>",
  "exact":  { "account_key": [digest...], "stored_secret": [digest...], "person": [digest...] },
  "folded": { "person": [digest...], "machine": [digest...], "host": [digest...] },
  "han": [2, 3], "not_compared": 2 }
```

- `digest` is the first 32 hex characters of SHA-256 over salt, a zero byte and the word. `folded`
  words are lower-cased first. The salt is new in every answer.
- `account_key`: the key of every account.
- `stored_secret`: what the caller stored, and nobody else's. A value of one word counts from 8
  characters, or 6 when it mixes letters with digits or signs. In a longer note, a JSON or a key file
  only words that stand out count. A plain word (`postgres`) does not count. How many values are not
  compared, for that reason or because they could not be read, is told in `not_compared`.
- `person`: the words of every account name, and the parts of a word that is written with a sign
  (`Zora-Quill`) or in two scripts. Three letters are compared as written, four and more without regard
  to case, shorter ones not at all. A name that is also an everyday word (`mark`, `grace`, `page`) is
  compared as written. `han` says how long the Chinese names are. The mailbox name of the address counts
  too, with its parts, from four letters on and unless it is an everyday word or one that mailboxes are
  called (`info`, `data`): it is written in lower case, so `max` or `price` could not be told from the
  ordinary word. What somebody works on (`Laptop`, `Mac`) is no name.
- `machine`: computer names reported to the server that belong to one computer: not `MacBook-Pro`,
  `localhost`, `ubuntu`. As reported and as a prompt shows them, without `.local` or a domain.
- `host`: the domain of the server and of the team's e-mail addresses, without public mail providers
  and placeholder domains. `git.acme.example` is found by `acme.example`.

Names that are in this repository on purpose are taken off the list on the computer: the owner's, in
`.github/public-names.txt`, and the GitHub accounts in `.github/CODEOWNERS`.

## Words

Text is cut into pieces at white space, quotes, brackets, commas and semicolons (Chinese ones too).
Of each piece every stretch is a word that begins and ends at a sign, at the edge of the piece or
where Chinese begins; signs inside the stretch stay in it. A letter is a letter in any script; a dash, an
arrow and a bullet are signs. So `postgres://user:pa55!word@host/db`
holds `pa55!word`, `OWNMIND_API_KEY=5b1f0c2e-7a94-...` holds the whole key, and an address holds each
of its domains. A stretch of Chinese is cut into every run as long as the names on the list. Of a
stored value that is longer than a stretch can be (200 characters, or 24 runs of letters and signs)
the beginning is compared.

## Shapes

| Kind | What |
|---|---|
| `key_format` | the formats in `shared/secret-detect.js` (`sk-` only where a word begins: `task-cards` holds one too), npm and temporary AWS keys, webhook addresses, a password inside a URL |
| `mobile`, `national_id` | Taiwanese mobile numbers with or without +886; ID numbers whose check digit is right |
| `email` | any address outside the placeholder domains and mailboxes (`noreply`, `git`, `user`); not the sign-in in a URL, not `logo@2x.png` |
| `public_ip` | an IPv4 address that is neither private, local, for documentation, nor a public resolver |
| `google_file` | a link to a Google document, sheet, deck, form, script, file or folder |
| `home_dir` | `/Users/...`, `/home/...`, `C:\Users\...` with a name that is not a common placeholder |
| `private_term` | a word in `~/.ownmind/privacy-terms.txt` |

An invented value passes: a number whose own digits only count up or down or hardly change
(`0912345678`, `A123456789`), a token with `example`, `sample`, `fake`, `dummy` or eight characters in
a row that count up or repeat, a value in `shared/public-check-samples.js`. The repository as it
stands has to pass; a test holds it to that.

Also findings, of the commits a push brings and not of a whole version: `not_text` (a new file that is
not text: nobody but a person can tell what is on a picture) and `samples_changed` (a new line that
lets something through, in `shared/public-check-samples.js`, `.github/public-names.txt` or
`.github/CODEOWNERS`). And what the check could not do: `list_unavailable`, `unread`, `unreadable`.

## What a push sends

- For every ref on stdin that is not a deletion: the commits that are not on the public repository
  yet, going by its tracking refs and the object names git hands over.
- Of every commit: message, added lines with file and line number, names of new and renamed files.
  Of a merge: the lines that are new against every parent.
- Names of the refs. The message of an annotated tag.
- Text that is in no file goes under a name of its own: `commit 1a2b3c4 (message)`, `tag v1.2.3 (message)`,
  `name of a branch or tag`, `gh pr create --title`.
- When git counts more added lines than could be read, that is `unreadable`, not a pass. A line on stdin
  that cannot be read is an error. What is pushed may be called `main@{1 day ago}`, so it is read from the end.

A tag that is a version (`v1.2.3`): every text file of its tree, by comparison. The commits since the
version before it are read too, unless this computer has read them already: they may have been merged
on GitHub or written on another computer. They are public already, so what the AI finds there is told with
other advice: take it out in a new commit, and know that the old one can still be read.

## What `gh` sends

- Commands that publish text here: `pr`, `issue`, `discussion`, `release`, `repo`, `label` with a verb
  that is not known to send no text, and `api` with fields or an input file, unless the method is GET or
  DELETE or it is a question to graphql. They are found inside `$(...)`, `bash -c "..."`, loops and behind
  `env`, `timeout` and the like. Where `here` is comes from `-R`, `--repo`, `GH_REPO`, a URL or
  `repos/owner/name` among the words, and otherwise from the remotes of the folder the command runs in
  (`cd`, `pushd` and `popd` in the same line included; what is changed inside `( )` ends with it). A folder
  only the shell knows, or one the line makes first (a clone, a worktree), counts as a part of the one the
  line starts in, and as this repository when the line names it.
- Checked are the words the command posts, the here-documents and every file it names (`--body-file`,
  `--notes-file`, `--input`, `-F key=@file`, `$(cat file)`, what a release carries). Of a JSON file, what
  its strings say. Not the path of a file, a label, a milestone, a project, a login or a branch: those are
  public already. `/dev/stdin` is the here-document like `-`. Behind `xargs`, a command that only closes,
  merges or labels says nothing; any other is refused, because its text comes from somewhere else.
- What a file says has to be settled before the command runs: when an earlier part of the line could
  still change it, or the text only exists once the command runs (`--body "$TEXT"`, a pipe), the command is
  refused with the advice to write the file first and post it with the next command. A file written by
  `cat > file <<'EOF'` on the same line is settled, and so is a variable set to fixed text there.
- `gh release create` is refused for a tag that is not on the public repository yet (`git ls-remote`), and
  without a tag: it is pushed with git first, and that is when the whole version is looked at.
- Only text with more than one word, files and here-documents are given to the AI. `gh label create bug` is
  compared and no more.
- Somebody who only reports a problem here has no list: when the server says this account gets none
  (403) or has none to give (404), only shapes are checked and nothing is read. A server that does not
  answer, or an account that cannot be read on this computer, is `list_unavailable`, and the text is read.

In `hooks/ownmind-iron-rule-check.js` this runs before the release gate and before every early exit.
A command that mentions neither `gh`, `--no-verify` nor `hooksPath` loads nothing, and only one that
posts something asks git for the remotes of its folder. Once a command is known to write to this
repository, an error in the check refuses it, and so do five minutes: Claude Code would run the command
after ten. An AI that is still reading then is stopped. When the check cannot even be loaded, a coarse
look at the command and the remotes of the folder decides, and other repositories are left alone.

Not seen: a script the line runs, a post through the website, `curl` or another program, and a clone of a
fork that has no remote to this repository.

## Reading

- Input: every line but those something was just found on; once a person has let that through, the line is
  read like any other, because something else may stand on it. With name and line number, in parts of 20,000 characters, four at a
  time, up to 120 seconds each. The measurements behind the numbers stand next to them in the code. Not
  `package-lock.json`, and not a line that only moves within the same commit.
- The command line tool, model and safety flags are those of the reply check (`hooks/lib/ask-local-ai.js`).
- Asked for: lines that give away a customer or partner together with facts about them, prices, quotes
  and contracts, a private person, where an internal machine is and how to get in, a secret.
- Told not to report: code, invented names, the names that are public on purpose, GitHub accounts,
  products and projects that are only named.
- The answer is JSON. Only name and line of it are used; what the AI writes about a line is not shown.
  A line it names that was not in the text is ignored. An answer that is no such JSON is `unread`.
- Remembered by the digest of prompt, model and text under `~/.ownmind/state/public-check/`, part by
  part, so a push that was cut off goes on where it stopped. Text is not kept.

## Stopping and letting through

- A push ends with exit 1, a `gh` command is denied. Shown: kind and place of every finding, how to
  mend it, and for the AI what it may not do. The found value is never shown. Each place is told once, and
  the whole version does not repeat what its commits told. The person is shown six places of each kind and
  the number of the others; the AI is told those too, up to sixty, because it has to go to each of them.
- A finding is remembered as an HMAC of its kind and value, under the key the gate keeps on that
  computer (made if it is not there yet). The line number is not part of it, so a line that moves is not
  asked about again. For `list_unavailable`, `unread` and `unreadable` the value is the text itself: a
  yes to those is for this text and no other.
- The question gets an id made of its findings. `ownmind-public-check.js --allow <id>`:
  - in a terminal, a person reads the list again and types `yes`;
  - in Claude Code, the Bash hook reads the transcript: the last thing a person typed has to be later
    than the question and say yes. A reason may follow the yes; with a condition or something to do first
    behind it ("yes, except the phone number") it is none. What was picked in a question box is not typed.
    Then the hook marks the question, and the command goes through.
    A helper agent, another session and a scheduled run have no such message. One message answers one
    question;
  - otherwise it is refused, with the advice to use a terminal.
- `git push --no-verify` to this repository is refused in Claude Code. A person can use it in a
  terminal.

## By hand

`npm run public:check -- --text <file>`, `--since <ref>`, `--tree <commit>`. With nothing in it to check
the answer is exit 2, not "nothing found".
`npm run privacy:scan` stays for what is staged and uses the same rules.

## Tests that keep it switched on

Real processes, nothing in between replaced: `git push` through the installed hook to a bare
repository called `miou1107/ownmind.git`, and the Bash hook with a full Claude Code payload on stdin.
Each with something to find, with the server gone, with an AI that answers nonsense, with the check
itself broken; and with a fork, which has to pass.
