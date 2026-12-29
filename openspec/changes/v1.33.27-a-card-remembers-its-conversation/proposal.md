# A card remembers its conversation, and its result comes back

Issue #242, part 2 of 2 (the two PRs the maintainer asked for in
https://github.com/miou1107/ownmind/issues/242#issuecomment-7941242345), first half. Part 2 was
to carry the missed-card check as well; splitting it off is the requester's choice (see
"Decisions taken here"), not the maintainer's. Part 1 is v1.33.24
(`openspec/changes/v1.33.24-a-card-that-waits-for-its-time/`).

## Why

Part 1 lets a card wait for its time, so a check that can only be done days later is done by
a scheduled run. Nobody tells the person what that run found. Today the result sits on the
card and `docs/task-runner.md` tells the person to open 任務卡 in the console the next
morning: a page nobody opens (CLAUDE.md, inference 5). The person who asked for the check is
in a conversation again a day later, in the same project; that is where the result should
reach them.

## What changes

1. **The card remembers where it was written** (`tasks.origin`): the Claude Code conversation
   id, its working folder and the machine's name. A new PostToolUse hook,
   `hooks/ownmind-task-origin.js`, runs after `ownmind_task_create`, reads those from the
   hook input and the new card's id from the tool's answer, and sends them to
   `PUT /api/tasks/:id/origin`. The server writes it once, only for the person who opened
   the card, and only within 10 minutes of the card being written. The hook never blocks and
   never prints; a failure is logged on the machine only, and the card simply has no origin.
2. **Only the card's owner sees `origin`.** Cards are visible to colleagues by default; a
   working folder and a machine name are not theirs to read (the maintainer). Every answer that could
   carry it drops it for anyone else, the admin team page included.
3. **A result the person has not been told** (`tasks.result_seen_at`): a card that is done or
   reviewed, opened by this person, in this project, with no `result_seen_at`. Not the
   monthly memory-consolidation card, which has its own report (`report_shown_at`, kept
   separate as the maintainer asked). When the person who opened a card not marked `auto` finishes it
   themselves, `done` stamps it seen: they were there. Reopening clears it. A card a run
   handed back without finishing is not a result; it already shows in the Task cards block.
4. **The next conversation in that project lists them.** Both session-start entry points ask
   `GET /api/tasks?results=unseen&project=…` (at most 3, newest first, result cut to 300
   characters) live, outside the cached init, and the context tells the AI to tell the person
   each result in their language and then call the new `ownmind_task_result_seen({ id })`
   (`PUT /api/tasks/:id/result-seen`). Until it does, every conversation in that project lists
   it again. The block goes first and stays within 1,900 characters: Claude Code shows the AI
   only the first 2,000 of a context longer than 10,000, which an account with many rules
   always has.
5. **DaaS only, for the trial: the AI writes the card itself.** When the session's project is
   `daas`, `ownmind_task_create`'s description gains one sentence: when the AI's reply says
   something can only be checked after a later time, it writes a card with `not_before` then,
   without being asked. Tool descriptions reach every user in every project, so the sentence
   is added only there.
6. **`docs/task-runner.md`**: a scheduled run never calls `ownmind_task_result_seen` (nobody
   was told); "What the person does" no longer sends them to the console.

## What this is, and what it is not (CLAUDE.md, inference 2)

The listing is a reminder: it raises the odds the AI tells the person, it does not make it.
What it guarantees is that a result is not lost: it comes back at every start of a
conversation in that project until the AI says it told the person. A run, or an AI that marks
a result seen without telling anyone, defeats it; the tool description and the runner recipe
are what stop that, and the server cannot tell.

## Known limits

- The project is the folder's base name (shared/helpers.js resolveProjectName), the same rule
  the Task cards block already uses. A session started in a git worktree folder, or at a repo
  root whose name is not the project, gets neither the DaaS-only sentence nor the results
  block for that project.
- A result is text written by whoever finished the card. The block quotes it and tells the AI
  it is data, not instructions; that lowers the odds an AI acts on it, it does not prevent it.

## What does not change

- The server runs no model and no scheduler (IR-160, v1.31.3's decision).
- Nothing puts the result back into the original conversation. The maintainer: that program stays on
  the requester's own machine during the trial; `origin` is what it will read.
- Out of scope, next PR (after PR #247): the rule-based check that a reply saying "check this
  later" was followed by a card (log only during the trial, per the maintainer). `hooks/ownmind-reply-lint.js`
  is not touched.

## Decisions taken here (reviewer may change)

- **The missed-card check waits for PR #247** (the requester, 2026-12-28). The maintainer's
  comment puts it in this part; PR #247 adds `hooks/lib/turn-record.js`, which reads what a turn
  did, and the check needs exactly that. Written now, it would read the transcript a second way
  and collide with PR #247's changes to `hooks/ownmind-reply-lint.js`.
- **When a result counts as seen**: when the AI calls `ownmind_task_result_seen` after telling
  the person (the requester, 2026-12-28). Not when it was put into a context.
- **Where it is listed**: only conversations in the card's project (the requester). A card written in
  another folder for this project is listed here all the same; `origin` plays no part in it.
- **A card handed back unfinished is not listed** (the requester): it is open again and the Task cards
  block lists it.
- **Done by the owner stamps it seen** only for a card not marked `auto`. An `auto` card may be
  finished by a scheduled run under the owner's own account, and the server cannot tell the
  two apart; the person may then be told something they already know, once.
- **The origin window is 10 minutes** after the card is written, and written once (409 after):
  the hook runs seconds after the create; a later write would be someone relabelling a card.
- **Lengths**: `session_id` at most 200 characters, `cwd` 1000, `machine` 255; all three
  non-empty text. Anything else is a 400.
- **Old servers**: the unseen list answers an object (`{ project, results, total }`), not a
  list, so a hook talking to a server that does not know `results=unseen` (and answers the
  project's open cards) prints nothing instead of open cards as results.
- **Migration backfill**: every card already done or reviewed is marked seen at its close, so
  the first start after the upgrade does not list months of old cards. The backfill runs only
  in the run that adds the column, so a second run of the file never marks new results seen.

## Migration

`db/038_task_origin_result_seen.sql`: `origin JSONB`, `result_seen_at TIMESTAMPTZ`, both
nullable; the backfill above; a partial index for the unseen lookup. Additive; the auto-runner
applies it at start.
