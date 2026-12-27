# Before anything goes to the public repository

This repository is public, and what has been on GitHub once stays readable there, also after it is
changed. So OwnMind reads what is about to go there first (v1.33.26). It is there for mistakes: a pasted
log, a real key used as test data, a colleague's name in a changelog.

It concerns this repository only. Pushes and posts to any other one are not looked at.

## When it runs

| What you do | What is checked |
|---|---|
| push a branch | every commit that is new there: its message, its new files by name, the lines it adds; the name of the branch |
| push a version tag (`v1.2.3`) | the same, and the whole project; what came in since the version before without passing this computer is read as well |
| `gh pr`, `gh issue`, `gh discussion`, `gh release`, `gh label`, `gh repo` or `gh api` in Claude Code | the text and the files the command names, before it runs |

`gh release create` is refused until the tag has been pushed with git, because that push is when the whole
project is checked. Run it again after the push.

By hand, at any time:

```bash
npm run public:check -- --since origin/main
npm run public:check -- --text pr-body.md
npm run public:check -- --tree HEAD
```

## What it looks for

- **What OwnMind knows**: the keys of all accounts, the passwords and keys you have stored yourself, your
  colleagues' names, their computers, the domains of the company. The server gives this to admins, as
  salted digests, and the comparison runs on your computer.
- **What can be told by its shape**: formats of keys, e-mail addresses, phone and ID numbers, addresses of
  servers, the user name in a path, links to Google files. And every word in
  `~/.ownmind/privacy-terms.txt`.
- **What only a reader notices**: a customer together with something about them, a price or the terms of a
  contract, private facts about a person, where an internal machine is. Your own AI reads the new text for
  this, the one in `~/.ownmind/judge.json`. What it has read once it does not read again.

## When something is stopped

Nothing has been sent. The message says what kind of thing it is and where, never what it says. Every place
is named, so all of them can be changed before the next try.

- **It does not belong there.** Use an invented value. A commit has to be changed itself, with
  `git commit --amend` or a rebase: taking the line out in the next commit leaves it readable in this one.
- **It is a false alarm.** That is for a person to say. In Claude Code the AI asks you, and goes on when
  you type yes. A yes with a condition ("yes, except the phone number") does not count, and neither does
  what is picked in a question box. In a terminal, run the command from the message (on Windows in
  PowerShell: the window of Git Bash does not always show that a person is there). This computer then
  remembers that this content is fine, wherever it stands. Anything else, on the same line too, is still
  checked.
- **Part of it was not checked**: the server or the AI did not answer, or a new file is a picture. It is
  stopped in the same way, because nobody has looked. Look yourself, then say yes.

## What it does not see

- A post made in the browser, by a script, with `curl` or through the tools of a GitHub server for AIs.
  In AI tools other than Claude Code, only pushes are checked.
- A push from a computer without OwnMind, and a change made on GitHub itself. The check of the next
  version finds the names and keys that are still in the files, and your AI reads those commits and their
  messages. By then it has been public.
- A stored password that is short or an ordinary word: it would stand in every second file. Run by hand,
  the check says how many of yours those are.

## Invented values

`member-N`, `example-*`, `example.com`, `192.0.2.1`, `+886 912 345 678` are recognised as invented. A value that
has to look real goes into `shared/public-check-samples.js`, and a name that is public on purpose into
`.github/public-names.txt`. Both let something through, so a person is asked about every new line in them.
