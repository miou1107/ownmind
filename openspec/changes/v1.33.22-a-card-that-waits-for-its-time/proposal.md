# A card that waits for its time

Issue #242, part 1 of 2 (the split Vin asked for in
https://github.com/miou1107/ownmind/issues/242#issuecomment-7941242345).

## Why

Some work is finished today but can only be checked days later: a comparison whose results
land at 12/18 11:00, three cards whose acceptance waits for the monthly run. Today the person
remembers it, or sets a one-off reminder in the OS scheduler. A task card cannot say "not
before 12/18 11:00": the runner recipe in `docs/task-runner.md` takes the oldest `auto` card,
so a card meant for 12/18 is taken the day it is written.

And when the time comes the check may still not be possible (the upstream run is late). The
only move today is `ownmind_task_drop`, which hands the card back to the queue at once, so
the next run takes it again straight away.

## What changes

1. **`not_before` on a card.** `ownmind_task_create` takes an optional time with its offset.
   Until then the card is listed as usual, marked `too_early`, but a claim is refused, in the
   same UPDATE that decides every claim, so a card cannot be taken early by a race.
2. **Defer = drop with `retry_at`.** `ownmind_task_drop` takes an optional `retry_at`: the
   card goes back to open with `not_before = retry_at`, `defer_count + 1`, and a note on the
   card. Without `retry_at` drop behaves as before.
3. **A cap on unattended deferral.** An `auto` card deferred `MAX_DEFERS` (3) times is not
   deferred a fourth time: it goes back to open with no `not_before` and `auto` turned off,
   so no unattended run takes it again, and it is marked `needs_owner` in every list until
   its owner changes or clears its time, whoever takes it defers it to a time (no cap applies
   to a card not marked `auto`), or it is closed. A claim does not clear the mark (PR #243
   review): a card taken and handed straight back is marked again. A card that is
   not `auto` has a person in the loop already and is not capped, which is why the runner
   recipe works `auto` cards only: a run claims with `scheduled_run: true`, and the server
   refuses it any other card.
4. **Lists say it.** Every list carries `not_before`, `defer_count`, `too_early` and
   `needs_owner`, decided by the database clock. Open cards that can be taken now sort
   before cards that are still waiting. The session-start Task cards block prints
   `not before <time>` and `waits for its owner`; the console card shows both.
5. **The runner recipe** in `docs/task-runner.md` gains "a card that waits for its time":
   one one-shot scheduled run per card, at `not_before`, that claims that card by id (never
   "the oldest"), and moves itself when the card is deferred.

6. **The owner fixes a wrong time** (PR #243 review). A card written with the wrong year
   could be taken by nobody, its owner included, and so never finished or closed.
   `ownmind_task_reschedule` (`PUT /api/tasks/:id/reschedule`) lets the person who opened
   an open card change its `not_before` or clear it; everyone else is refused. And a time
   past 9999-12-31T23:59:59Z in UTC is now a 400 naming the limit instead of a 500.

7. **A scheduled run says so** (PR #243 review). Two runs under one account both took the
   same card, since a claim by the same person from another session moves the claim.
   `ownmind_task_claim` takes `scheduled_run: true`: then only an open `auto` card nobody
   holds is taken. A conversation's claim is unchanged. An older client does not send it, so
   the runner recipe keeps "hand back a card whose `auto` is false" as a second guard.

## What does not change

- The server runs no model and no scheduler. The runner stays outside OwnMind (v1.31.3's
  decision, IR-160): the user's own scheduled routine or a self-hosted runner.
- Nothing tells the AI to write such a card on its own yet. That sentence on
  `ownmind_task_create` reaches every user in every project, while the trial is DaaS only;
  it comes with part 2, together with the check that a reply naming a later date was
  followed by a card (log-only during the trial, per Vin).
- Part 2 (separate PR): `origin` (conversation id, working folder, machine; owner only) and
  `result_seen_at`, and the session-start list of results the owner has not seen.

## Decisions taken here (reviewer may change)

- `MAX_DEFERS = 3`, counted per card, cap applies to `auto` cards only.
- `not_before` and `retry_at` must carry an offset (`Z` or `+08:00`). A time without one
  would be read in the server's zone, which is UTC in the container, eight hours off for
  the people who use this today. The date and clock must exist as written: `Date.parse`
  would roll 02-30 into March.
- The session-start block prints the time on the person's clock with its offset, so the AI
  does not relay a UTC hour as a local one.
- `retry_at` must be in the future; a past one would defer nothing.
- A card handed to its owner by the cap keeps `auto = false`; there is no route to turn
  `auto` back on. Writing a new card is the way back into the unattended queue.

- Changing a card's time (PR #243 review): the person who opened it only, as Vin asked; an
  admin is refused too. Only while the card is open: a holder defers with `retry_at`. A
  call must name the new time or `null`, so a forgotten argument does not free the card, and
  a new time must be later than now (clearing is how a card is freed now). A card not marked
  `auto` starts its count over, so a card the cap handed back loses its mark and an ordinary
  card deferred 3 times is not marked once its time is cleared; an `auto` card keeps its
  count, as Vin agreed. Scheduled runs work under their owner's account, so a reset there
  would let a run defer an `auto` card forever. The change is not counted as a
  deferral either, so a run that ignored the tool's description could still postpone a card
  this way: the server cannot tell the run from the owner, and the description and the
  runner recipe are what stop it. It is done by asking an AI in a conversation; the console
  gets no button for it.

## Migration

`db/037_task_not_before.sql`: two columns, nullable `not_before`, `defer_count` default 0.
Additive; the auto-runner applies it at start.
