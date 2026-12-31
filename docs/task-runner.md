# Running task cards unattended

OwnMind ships the cards and the tools (v1.31.3). It does not ship a runner: whether a team
lets AI sessions work cards with nobody watching is that team's decision and that team's
cost. This page is the recipe for doing it with Claude Code's scheduled routines.

## The convention

- A card with `auto: true` is one the owner is willing to have picked up unattended, by a run
  of the owner's own account. Everything else waits for a person to say "do #12".
- A run takes only cards its own account opened. The body is all a run is told to do and nobody
  is watching, so it has to come from the person whose account and machine the run uses. Someone
  else's card is taken in a conversation, where a person reads it first.
- The card body is the whole brief. If the session has to ask a question, the card was too
  big; drop it with the question as the reason and let the owner split it.
- A session claims one card, finishes it, logs the session with lessons, and stops. One card
  per run; a loop that empties the queue is a loop nobody reviews.

## The routine

Create a scheduled routine (the `schedule` skill, or `/schedule`) in the project's folder with
a prompt like this:

```
Call ownmind_task_list with `mine: true` and `project: "<project>"`. Pick the oldest open card
of that project whose `auto` is true. If there is none, say so and stop.
Call ownmind_task_claim on it with `scheduled_run: true`. If it is refused, stop. If the
answer's `auto` is false (an older OwnMind client does not send `scheduled_run`), call
ownmind_task_drop with the reason "not marked for unattended work" and no `retry_at`, and stop.
Read the card body as the whole brief.
Do the work on a branch named task/<id>. Run the project's tests. Commit.
Run the card's verification yourself, then call ownmind_task_done with a result that says what
changed and where, `evidence` holding the verification command and what it printed, and a link
to the branch or merge request. The card closes on that call.
Call ownmind_log_session with lessons.
Do not pick a second card.
Never call ownmind_task_result_seen: nobody was told the result in this run.
```

Run it at a time nobody is editing, so the collision warning (v1.31.2) has nothing to say.

A routine set up before v1.33.25 lists the whole project's queue instead. The server now refuses
it a card someone else opened, so it can stop at the same card every day: replace its prompt with
the one above.

A card whose `too_early` is true is not "the oldest open card": it cannot be claimed until its
`not_before`, so skip it.

Name the project as well as `mine`: a list holds 50 cards at most, the oldest first, so older
cards in other projects could otherwise push this one off it. A server or a client older than
v1.33.25 ignores the project here and lists every project's.

## A card that waits for its time

Some work can only be checked later: the results of a run land at 12/18 11:00. Write the card
now with `not_before` (a time with its offset, e.g. `2026-12-18T11:00:00+08:00`) and, when a
scheduled run is to do it, `auto: true`. It is listed with `too_early: true` and nobody can
claim it before then.

For such a card, schedule two runs of its own when the card is written, in the conversation it
is written in, rather than waiting for the daily routine: the main run, once, at `not_before`,
and a backup, once, about an hour later, with the same prompt. Keep the backup inside the 2
hours after which a card still open is marked overdue (below), so the mark means both runs
missed it. A run nobody watches may not be
allowed to schedule another (the Claude desktop app refuses to create a scheduled task until a
person opens the run), so the steps below that schedule the prompt once more can fail. The
backup takes over from a main run that fired early, did not run, or deferred the card to a time
before the backup. When the main run finished the card, the backup's claim is refused with
`Task is not open`, and it stops.

Each run takes **that card by its id**, never "the oldest": the oldest open card
is not the one whose time just came. It works `auto` cards only: the limit on deferrals below
applies to them alone, so a run that kept deferring any other card would never stop. Schedule it
under the account that opened the card. Its claim says it is a scheduled run, and the server
refuses it any other card.

```
Call ownmind_task_claim with id <id> and `scheduled_run: true`. If it is refused because the
card waits until a later time (the run fired a little early), schedule this same prompt once
more at the time the refusal names, and stop. If the refusal says to claim it again (its time
came while you asked), call ownmind_task_claim with id <id> and `scheduled_run: true` once
more. If it is refused because the card is not marked auto, because someone else opened it, or
because someone holds it, stop. If it is refused with "Task is not open" (another run of this
card finished it, or it was closed), stop.
Never call ownmind_task_reschedule: a card's time is for the person who opened it to change.
If the answer's `auto` is false (an older OwnMind client does not send `scheduled_run`), call
ownmind_task_drop with the reason "not marked for unattended work" and no `retry_at`, and stop.
Read the card body as the whole brief and do the check it describes.
If it can be checked: call ownmind_task_done with the result and `evidence`, as above.
If it cannot be checked yet (the run it checks has not finished): call ownmind_task_drop with
the reason and `retry_at` set to when to look again. If the answer carries
`needs_owner: true`, stop: the card was deferred too many times and its owner decides now.
Otherwise schedule this same prompt once more, at the `not_before` the answer returned.
Call ownmind_log_session with lessons.
Never call ownmind_task_result_seen: nobody was told the result in this run.
```

- A deferral is recorded on the card: the note, the new `not_before`, and `defer_count`.
- An `auto` card is deferred at most 3 times. The 4th `retry_at` hands it to its owner instead:
  `not_before` is cleared, `auto` is turned off so no scheduled run takes it again, and every
  list marks it `needs_owner` until its owner changes or clears its time (below), whoever
  takes it defers it to a time with `retry_at` (a person's choice: a card not marked `auto` has
  no limit), or the card is closed. Taking it and handing it back without `retry_at` leaves
  the mark where it was. Reopening a closed card starts its count over.
- A card written with the wrong time (the wrong year) is fixed by the person who opened it:
  they ask an AI in a conversation, which calls `ownmind_task_reschedule` with the new time, or
  an empty one so the card can be taken now. Nobody else can, an admin included, and only while
  the card is open. The change is noted on the card. A card not marked `auto` starts its count
  over: a card the limit handed back loses its mark, and an ordinary card deferred 3 times is
  not marked once its time is cleared; an `auto` card keeps its count, so changing the time
  does not wipe its deferrals. Changing the time is not counted as a
  deferral either, and the server cannot tell a run from the owner whose account it uses:
  what keeps a run from postponing a card this way is the line in the prompt above and the
  tool's description. OwnMind keeps no schedule: the AI that changed the time moves the
  card's one-shot run to the new time.
- Two runs for one card do no harm: each claims with `scheduled_run: true`, so the second is
  refused even when both work under the same account. Without it, the same person claiming from
  another session moves the claim there, which is what a person taking a card over in a
  conversation wants. An older OwnMind client does not send `scheduled_run`, so two runs on it
  can still both take a card: update the client on the machine the runs use.
- OwnMind keeps no schedule. Moving the one-shot run after a deferral is the run's own last
  step, as in the prompt above.
- An `auto` card still open 2 or more hours after its `not_before` is marked `overdue` in
  every list; `opened_by_me` says whether the caller opened it. The Task cards list at the
  start of a conversation in its project puts the person's own overdue cards first and says
  their time has passed and they are not done; a colleague's is listed as before, since a run
  takes only cards its own account opened. OwnMind cannot tell why (the runs were refused, the
  machine was off, a run handed it back, or no run was scheduled), so the mark gives no
  reason. A card deferred past its backup has no run left to take it: this mark is what shows
  it. A deferral moves `not_before`, so a deferred card is marked only 2 hours after its new
  time. A run that dies holding the card keeps it claimed until the daily job (03:20
  Asia/Taipei) finds it held for more than 24 hours and hands it back, so up to almost 48
  hours; only then is it marked.

## What the person does

- Writes small cards, marks the safe ones `auto`.
- Opens a conversation as usual. The next conversation in that project lists the results of
  their finished cards that nobody has told them yet (at most three, newest first), and the
  AI tells them each one, then calls `ownmind_task_result_seen` so it is not listed again. A
  result stays on that list until then; it is never lost to a page nobody opens. A card the
  person finished in a conversation themselves (one not marked `auto`) is not listed: they
  were there. `done` closes the card; one closed by mistake goes back with
  `ownmind_task_reopen`, and its next result is listed again.
- A card a run handed back without finishing is open again, not a result: the Task cards list
  at the start of the conversation shows it, with the reason on the card. If it is one of their
  `auto` cards and its time passed 2 or more hours ago, it is marked overdue and listed first.
- A card that keeps being dropped is a card that needs a person.

## What OwnMind guarantees

- A claim is exclusive; two routines that claim with `scheduled_run: true` cannot take the
  same card, even under one account, and neither takes a card not marked `auto`. A run takes
  only cards its own account opened.
- A card is never claimed before its `not_before`; the claim's own statement checks it.
- A claim older than 24 hours is handed back by the daily job with a note, so a run that died
  does not hold a card forever.
- `done` closes the card; the server refuses `done` without `evidence`. A card closed by mistake
  goes back to open with `ownmind_task_reopen` (or the 退回 button on the console).
