# An auto card past its time and not done is marked; a recorded origin leaves a line

Issue #242, the two things the maintainer asked for in
https://github.com/miou1107/ownmind/issues/242#issuecomment-8245443951, his reply to the trial
report (comment 8218329489). One PR for both: each is small, and both came out of the same trial.

## Why

1. **A card can be missed without anyone seeing it.** A card that waits for its time is done by
   a one-shot run scheduled for it. The guide has that run schedule itself again when it fires
   a little early or defers the card. A run nobody watches may not be allowed to: the Claude
   desktop app refuses to create a scheduled task until a person opens the run (measured in the
   trial, 2026-12-30). The card is then open again with its time passed, nothing comes for it,
   and the session start lists it like any other open card, if it lists it at all: the block
   shows five cards and sorts this one among them by age.
2. **A recorded origin looks like no origin.** `hooks/ownmind-task-origin.js` logs only a
   failure. Recorded, the hook did not run, or it found no card: the log looks the same, and the
   origin can only be sent within 10 minutes of the create.

## What changes

1. **`overdue`.** An open `auto` card whose `not_before` is `OVERDUE_AFTER_HOURS` (2) hours past,
   decided by the database clock like `too_early` (`src/routes/tasks.js`, `overdue()`). Every
   list carries it, and `opened_by_me` beside it, decided like `held_by_me` so a client never
   needs its own id. A card not marked `auto` has a person in the loop and is never marked; a
   claimed card is being worked; the cap clears `not_before`, so a card handed to its owner is
   `needs_owner`, not `overdue`; a deferral moves `not_before`, so a deferred card is marked only
   when its new time is as far past.
2. **The session start puts the person's own first and says so.** Init's project cards
   (`src/routes/memory.js`) and the hook's (`hooks/lib/fetch-project-tasks.js`) put an overdue
   card the person opened first, before the cut to five; the renderer puts it first again
   whatever order it came in, and prints `- #6 — overdue: its time 2026-12-18T11:00+08:00 has
   passed and it is not done — title`, then one line: in a scheduled or unattended run say
   nothing about it, otherwise tell the person first and ask whether to do it now in this
   conversation. No cause: OwnMind cannot tell a refused run from a machine that was off, a run
   that handed the card back, or no run at all. A colleague's overdue card is listed as before,
   unmarked: a run takes only cards its own account opened, so it is the colleague's to be told.
3. **`docs/task-runner.md`.** Two runs are scheduled when the card is written, in the
   conversation it is written in: the main run at `not_before` and a backup about an hour later,
   same prompt, inside the 2 hours, so the mark means both runs missed the card. The prompt stops on `Task is not open` (another run finished the card, or it was
   closed), which it did not list before. The steps that schedule the prompt once more stay: on a
   tool that allows it they still work, and the overdue mark covers the case where they do not.
4. **`task_origin_recorded`.** A recorded origin logs one line in
   `~/.ownmind/logs/<date>.jsonl` with the card's id alone: never the conversation, the folder
   or the machine (the maintainer's wording).

## Decisions

- Two hours, and the mark "time passed, not done" with no reason: the maintainer's.
- Only the person's own overdue cards are put first and talked about (the review of this
  change: otherwise a colleague's card would be told to the wrong person, and five of them would
  push the person's own claimed card off the list). Please check this one.
- Only the session start changes its order. The server's lists keep theirs: an overdue card is
  among the cards that can be taken, oldest first. The project list is cut at fifty, so in a
  project with fifty or more older open or claimed cards the hook never receives it; init's
  query puts it first in SQL and has no such limit.
- A run that dies holding the card keeps it claimed until the daily job (03:20 Asia/Taipei)
  finds it held for more than 24 hours and hands it back, so up to almost 48 hours; it is
  marked only then.

## Not in this change

- The console's card does not show the mark yet (`client/src/pages/Portal/tasks-vm.js`
  `cardMarker`): it needs a sentence in three languages, and nobody asked for it.
- Nothing is sent to the person outside a conversation: the mark waits for the next one in the
  card's project, like a result does.

## Rollout

The session-start mark needs the server (the SQL) and the client (the hook and the renderer). The
server alone adds `overdue` and `opened_by_me` to what `ownmind_task_list` and init return; the
client alone shows nothing new. Neither breaks anything. The log line needs the client only.
