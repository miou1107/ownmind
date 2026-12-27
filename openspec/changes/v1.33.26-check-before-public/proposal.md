# Check what leaves for the public repository

This repository is public. Whatever is pushed to it can be read by anyone from that moment on, and
stays readable in its history after it is removed. The owner asked on 2026-12-27 that updating and
releasing OwnMind keep out what does not belong here, and approved the design below. Only this
repository is concerned; no other project is touched.

## Why

What there is today leaves gaps:

1. **OwnMind's own keys are not recognised.** The commit check knows sixteen published key formats.
   An OwnMind key is a plain UUID, which looks like any other id.
2. **Passwords have no format at all.** One that is stored in OwnMind can only be found by
   comparing with what is stored.
3. **`npm run privacy:scan` has to be remembered.** It finds the names on a list that exists on one
   computer. Since it was added (2026-11-12) one line got past, in a commit it was not run for.
4. **Nobody looks at the text of pull requests and issues** before it is posted.
5. **Nothing looks for company matters**: a customer's figures, a quote, how to reach a machine.
   They have no format, so somebody has to read.

## What changes

### 1. When something is sent to GitHub

| What | Where it is checked | Who it covers |
|---|---|---|
| Commits: every added line, every commit message, new file names, branch and tag names | git's `pre-push`, in `~/.ownmind/git-hooks` | everybody with OwnMind on their computer, whatever tool runs `git push` |
| Titles, bodies, comments, release notes sent with `gh` | the Bash hook, before the command runs | Claude Code |

Each commit is checked by itself, not only the end result: something added in one commit and
removed in the next is public all the same.

Two readings, in this order. The first one that finds something stops the push:

**By comparison.** Quick, nothing leaves the computer.

- The keys of all accounts, the passwords stored by whoever is pushing, the names, e-mail addresses
  and computer names of the team, and the company's domains. The server hands them to admins as salted
  digests, new salt every time (`GET /api/public-check/list`). The computer cuts the text into words
  and compares digests, so the text is not sent anywhere and the list cannot be read.
- What can be told by its shape: the sixteen key formats, mobile numbers, national ID numbers,
  e-mail addresses, public IP addresses, links to Google files, home folders with a person's name.
- The words in `~/.ownmind/privacy-terms.txt`, as before.

**By reading.** What passed the comparison is read once by an AI on the same computer, through the
command line tool that already checks replies (`~/.ownmind/judge.json`; the user's own
subscription). It is asked for one thing: lines that give away company matters or a private person.
What has been read is remembered by content, so nothing is read twice.

### 2. When a version goes out

Pushing a version tag checks the whole project as it stands in that tag, every file, by comparison.
The commits since the last version that this computer has not read yet (merged on GitHub, written on
another computer) are read as well.

### 3. When it stops something

- The message says where (file and line) and what kind of thing it is. It never repeats the thing.
- The way out is to replace it with something invented. For a commit that means changing that
  commit; a new one on top leaves the old one public.
- If the check is wrong, a person says so. In Claude Code the AI shows the places, the person
  answers, and the hook looks in the conversation for that answer before it lets anything through.
  Anywhere else the person confirms in a terminal. The AI cannot do it alone.
- What was let through is remembered on that computer, so it is not asked about again.
- When the check cannot be done (server not reachable, no AI to read with), that is said and treated
  the same way: nothing goes out until a person says so.

### 4. What is in the repository now

The company's host names left in tests and documents become placeholders, or the first release check
would stop at them. Sample values (`0912345678`, made-up tokens in tests) are told apart by rules
and by a short list in `shared/public-check-samples.js`. A change to that list is itself something a
person has to confirm.

## Approaches considered

- **A check on GitHub (Actions).** Too late: by then it is public. It would also need the list of
  names and keys on GitHub.
- **Let the server do the comparing.** Simpler, but text nobody has agreed to publish would leave the
  computer, 16 MB of it at every release.
- **Hand the list to the computer as it is.** Everybody's keys would then lie on every contributor's computer.
- **Digests, compared on the computer.** Chosen.

For the reading: having the AI that wrote the text confirm that it looked again costs nothing, and
is worth as much. A second one that sees only the text is asked instead.

## What does not change

- Other repositories. The hook looks at the address first and hands over to the repository's own
  hook as before; no other program is started for them.
- What a person does in a browser on GitHub.
- The author name and address in a commit.
- `gh` called from inside a script, and tools other than Claude Code: the Bash hook does not see
  them. `npm run public:check -- --text <file>` checks a text by hand.
- Against somebody who wants to get something out this is no protection. It is there for mistakes.
