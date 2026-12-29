# The release check

Before a tag goes out, OwnMind reads the repository and its own records and prints one list
(v1.31.5). One line can block; the rest is for the person to read.

## When it runs

- **In front of `git tag <name>` and `git push --tags`** (and a push that names a tag), from
  the Bash hook OwnMind already installs. `git tag -l` and `git tag -d` are not releases and
  do not trigger it, and neither does a push that only takes tags off the remote
  (`git push --delete origin v1.2.3`, `git push origin :refs/tags/v1.2.3`). It also runs when
  one of your own rules asked first and you agreed, in answer to the question or by having
  typed beforehand that the release is to go out: a release you said yes to is still checked
  before it goes out.
- **By hand**, from inside the repository:

```bash
node ~/.ownmind/scripts/release-check.js
```

with `--base origin/main` to name the base branch, `--milestone 2026-10` to pick the cards,
and `--tag v1.2.3` to record the tag on every reviewed card afterwards.

A version of OwnMind itself is also read for what may not be public when its tag is pushed:
[public-check.md](public-check.md).

## What it prints

```
Blocking:
  ✗ Branch feat/x is 3 commit(s) behind origin/main. Run: git merge origin/main. If the latest origin/main itself is what should go out, tag that instead: git tag <name> origin/main

For you to read (a reminder, not a check):
  branch feat/x, base origin/main
  last tag v1.2.2, 7 commit(s) since
  cards: 2 reviewed, 1 not yet
    - #15 done (member-1) — coupon expiry notice
  lessons: 3 from this project since the last tag still waiting on /portal/lessons
  team standards for a release (1), in full:
    ## idaytour 打 tag 前先確認分支沒落後 master
    ...
```

- **Blocking** holds exactly one check: what is about to be tagged is behind its base. That
  rule was written after it happened (2026-09-11), so the hook denies the tag and says what to
  run. It compares against what is fetched; run `git fetch` first if in doubt.
- **Everything else is a reminder** and says so in its header. Cards come from v1.31.3 (by
  `links.milestone`, or every unfinished card of the project when no milestone is given),
  your own lessons from v1.31.0 on this project, standards are the active team standards
  tagged `trigger:deploy`, `trigger:release`, `deploy` or `release` — printed in full,
  because a title is not a standard.

## Which commit is judged

A tag is judged on the commit it goes on, and that is not always where the folder is.

- **The command names nothing, or `HEAD`** (`git tag v1.2.3`, `git tag v1.2.3 HEAD~1`): the tag
  follows the checkout, so the branch is judged, as above.
- **The command names something that stands still** — a commit id, another tag, a
  remote-tracking branch, or a commit counted back from one of those or from a branch
  (`git tag v1.2.3 origin/main`, `git tag v1.2.3 4f2a91c`, `git tag v1.2.3 main~1`) — or pushes
  a tag that already exists: that commit is judged, and the state of the folder is left out of
  it. Tagging the newest commit of the base from a folder that sits on an old branch is not a
  stale release, and is not denied.
- **The command names a local branch** (`git tag v1.2.3 main`, from a folder that is on
  something else): the commit that branch is on is judged, and the branch has to be up to date
  with the base. A local branch that lags is a checkout nobody brought up to date, under
  another name, so it blocks whether or not its commit is part of the base. To release an
  older commit on purpose, name the commit.

Each such tag gets a line under "For you to read", and one that blocks has its reason under
"Blocking" as well:

| The commit | The line | Blocks |
|---|---|---|
| is the newest commit of the base | `v1.2.3 goes on 4f2a91c05, the latest commit of origin/main` | no |
| has everything on the base, and more | `… which has everything on origin/main and commits of its own` | no |
| is on the base, but older | `! … 2 commit(s) older than the latest origin/main: releasing it takes the server back to that point, so check that this is meant` | no: going back to an older release is something people do on purpose |
| lacks commits of the base and is not part of it | `… which is not on origin/main`, and `✗ … which is 3 commit(s) behind origin/main and not part of it. Run: git merge origin/main, or tag a commit that is on origin/main` | yes |
| is where a local branch is, and that branch is behind the base | `… where branch main is`, and `✗ … where branch main is, 2 commit(s) behind origin/main. Bring main up to date first. If the latest origin/main itself is what should go out, tag that instead: git tag <name> origin/main` | yes |
| is not in this folder's repository | `? OwnMind could not find 4f2a91c05abc in this folder, so it did not compare it with origin/main` | no |

Naming the commit the folder is already on does not move the check, by its id or by a branch
that sits on it: that is the checkout under another name, and the branch is judged. When one
line carries several tags and any of them follows the checkout, the branch is judged for all of
them.

## When it cannot

- No base branch found (no `origin/HEAD`, or it names a branch that is gone, and neither
  `origin/main` nor `origin/master` exists): reported, never blocking. Pass `--base`.
- Not inside a git repository: nothing to check, nothing blocks, the server is not asked.
- OwnMind server unreachable: the git half still answers; the OwnMind lines say "could not
  ask". A release is never stopped by the server being down.
- Server older than v1.31.3: cards say "no task table yet".

## Recording the tag

`--tag v1.2.3` writes `links.released_in = "v1.2.3"` on every reviewed card of the milestone,
and refuses — naming the cards — while any is not reviewed. That is what makes "which version
fixed this" answerable from a card later.
