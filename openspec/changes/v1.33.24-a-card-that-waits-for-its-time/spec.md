# Spec — a card that waits for its time

## Creating

GIVEN `ownmind_task_create({ ..., not_before: '2026-12-18T11:00:00+08:00' })`
THEN the card is stored with `not_before` = that instant.

GIVEN `not_before` without an offset (`2026-12-18T11:00`), or not a time at all, or a date
or clock that does not exist as written (`2026-02-30`, `24:00`), or a year before 1970
THEN 400 naming the expected form; nothing is written. A typo never rolls into another date.

GIVEN a time past the end of year 9999 once read in UTC (`9999-12-31T23:59:59-08:00`)
THEN 400 saying it is past the latest time OwnMind accepts, not the 500 Postgres gave it
(PR #243 review). The same applies to `retry_at`.

GIVEN no `not_before`
THEN the card is stored with `not_before` NULL, as before.

## Claiming

GIVEN an open card whose `not_before` is later than the database's NOW()
WHEN `ownmind_task_claim({ id })`
THEN the UPDATE that decides the claim matches no row, and the answer is 409 with an
`error` naming the card and the time (the MCP relays `error` only), and `not_before`.

GIVEN an open card whose `not_before` is NULL or has passed
THEN the claim succeeds as before, and the answer carries `auto`, `not_before` and
`defer_count`, so a scheduled run can stop on a card that is not `auto`.

GIVEN a card marked `needs_owner`
WHEN it is claimed
THEN `defer_count` is left as it is (PR #243 review): handed straight back, the card is
marked again, so its owner still sees that it waits for them. A claim used to reset the
count, and a run that took the card and handed it back wiped the mark. Whoever takes it and
defers it with `retry_at` sets a time, so the mark goes: the card is not `auto`, no cap
applies, and choosing a time is that person's decision.

GIVEN a card already claimed by the caller from another session
THEN the claim moves to this session as before; `not_before` plays no part.

GIVEN `ownmind_task_claim({ id, scheduled_run: true })` (PR #243 review)
THEN the UPDATE takes only an open card marked `auto` whose time has come; a card held by
anyone, the caller's other sessions included, is not taken. Two scheduled runs work under
one account, and without this the second moved the first one's claim to itself and worked
the card too.

GIVEN `scheduled_run: true` and a card not marked `auto` (`needs_owner` included)
THEN 409 `Card #<id> is not marked auto; a scheduled run never takes it`, decided before the
card's time is looked at, so the run stops instead of scheduling itself again.

GIVEN `scheduled_run: true` and a card held already
THEN 409 naming the holder and since when, as for anyone else.

GIVEN no `scheduled_run`, or anything but `true`
THEN the claim is as before: a person in a conversation still moves their own claim there.
The MCP handler reads `true` or the text `"true"` as a scheduled run, so a run that passes
the text does not fall back to a conversation's claim. An older client sends nothing.

GIVEN a claim refused although the card, read right after, is open and not too early (its
time came, or it was handed back, between the two statements)
THEN 409 with `Card #<id> became free to take just now; claim it again`, not "not open", so
a run that fires on the dot tries again instead of giving up.

## Reopening

GIVEN a done or reviewed card
WHEN its owner or an admin reopens it
THEN besides what reopening already clears, `not_before` goes to NULL and `defer_count` to 0:
the cap counts one stretch of unattended retries, and the reopen ends it.

## Changing the time (PR #243 review)

A card written with the wrong time (the wrong year) could be taken by nobody, its owner
included, so nobody could finish, hand back or close it either.

GIVEN an open card
WHEN the person who opened it calls `ownmind_task_reschedule({ id, not_before })`
THEN in one UPDATE: `not_before` = the new time and a note
`[time changed <now> by <name>] waits until <time>` appended to the body; `defer_count` is
kept. The answer carries `not_before`, `defer_count`, `auto`, `too_early`, `needs_owner`.

GIVEN `not_before` null or an empty string
THEN the time is cleared, the note reads `... no longer waits; anyone can take it now`, and
the card can be claimed at once.

GIVEN a card not marked `auto`
WHEN its owner changes or clears its time
THEN in the same UPDATE the count starts over. Such a card has no cap, so the count only
decides the `needs_owner` mark: a card the cap handed back loses it (`auto` stays off), and
an ordinary card deferred 3 times is not marked once its time is cleared (PR #243 review).

GIVEN an `auto` card
THEN its count is kept. A scheduled run works under its owner's account, so the server cannot
tell the two apart; a reset here would let a run defer an `auto` card forever. The change
itself is not counted as a deferral: the tool's description and the runner recipe, not the
server, keep a run from postponing a card with it.

GIVEN anyone other than the person who opened the card, an admin included
THEN 403 `Only the person who opened card #<id> can change its time`; nothing changes.

GIVEN a card that is not open (claimed, done, reviewed)
THEN 409 naming its state; nothing changes. The holder of a claimed card defers it with
`retry_at` instead.

GIVEN a change refused although the card, read right after, is open (handed back between the
two statements)
THEN 409 `Card #<id> changed just now; change its time again`.

GIVEN no `not_before` key at all, a time without an offset, past the limit, or not later
than now
THEN 400; nothing changes. A forgotten argument does not free the card.

## Listing

GIVEN any list (`?project=`, `?mine=true`, `?all=true`, with or without `full=true`)
THEN every row carries `not_before`, `defer_count`, `too_early` (open and `not_before` >
NOW()) and `needs_owner` (open, not `auto`, no `not_before`, `defer_count` >= MAX_DEFERS —
a combination only the cap writes, since every deferral sets `not_before` and changing the
time of a card not marked `auto` starts its count over).

GIVEN a project list with claimed cards, open cards that can be taken, and open cards still
waiting
THEN they come in that order, oldest first inside each group.

## Deferring

GIVEN a card the caller holds
WHEN `ownmind_task_drop({ id, reason, retry_at })` with `retry_at` in the future
THEN in one UPDATE: status `open`, claim cleared, `not_before = retry_at`,
`defer_count + 1`, and a note `[deferred <now> by <name> until <retry_at>] <reason>` appended
to the body. The answer carries `not_before`, `defer_count`, `auto`, `needs_owner`.

GIVEN an `auto` card whose `defer_count` is already MAX_DEFERS
WHEN it is dropped with `retry_at`
THEN in the same UPDATE: status `open`, `not_before` NULL, `auto` FALSE, `defer_count`
unchanged (it counts deferrals that happened), and a note saying it was deferred too many
times and waits for its owner. The answer has `needs_owner: true`.

GIVEN a card that is not `auto`
THEN no cap applies.

GIVEN `retry_at` without an offset, unparseable, or not later than now
THEN 400; nothing changes.

GIVEN `ownmind_task_drop({ id, reason })` without `retry_at`
THEN behaviour is exactly as before: `not_before` and `defer_count` are untouched.

GIVEN the caller does not hold the card
THEN 403 as before.

## MCP

GIVEN `ownmind_task_drop` returns a deferred card
THEN the tool answer carries a notice in the person's words: until when it waits and how
many times it was deferred, or that OwnMind stopped the AI taking it on its own and that
whoever opened it, to go on, asks an AI in a conversation to take the card.

GIVEN `ownmind_task_reschedule` succeeds
THEN the tool answer carries a notice: the new time on the person's clock and that no AI
takes the card before it, or that the time was removed and an AI can take the card now; and
what is left for the person. A card that is not `auto`: no AI takes it on its own, so to have
it done they ask an AI in a conversation to take it. An `auto` card with a new time: OwnMind
does not move its run, so they ask an AI to move it. An `auto` card cleared: to have it done
now, they ask an AI to take it.

GIVEN the description of `ownmind_task_reschedule`
THEN it says only the person who opened the card can call it, when (that person says the time
is wrong, or the card can be worked now), never from a scheduled run, never to put off a card
(that is a deferral, which counts), and to move a run scheduled for the old time.

GIVEN the description of `ownmind_task_claim`
THEN it says that when the person who opened the card says it can be worked now or its time is
wrong, the time is changed or cleared with `ownmind_task_reschedule` first; and that a
scheduled run passes `scheduled_run: true`, takes only an open `auto` card nobody holds, and
stops when refused. The handler sends `scheduled_run` as a boolean, `false` unless the AI
passed `true`.

## Session-start context

GIVEN a card with `too_early`
THEN its line reads `- #16 — not before <local time with offset, e.g. 2026-12-18T11:00+08:00>
— title`, and the block says such a card cannot be claimed until then.

GIVEN a card with `needs_owner`
THEN its line reads `- #16 — deferred too many times, waits for its owner — title`.

## Console

GIVEN a card with `too_early`
THEN the card line shows `<local time> 以後才能做`.

GIVEN a card with `needs_owner`
THEN the card line shows that the AI deferred it `defer_count` times, that OwnMind stopped
the AI taking it on its own, and that whoever opened it asks an AI in a conversation to take
it. It names whoever opened the card, not "you": the team page shows the same card to people
who did not open it.

## The runner recipe

GIVEN the one-shot run of `docs/task-runner.md`
THEN it claims the card by id with `scheduled_run: true`; when refused as too early it
schedules itself again at the time the refusal names; refused because the card is not
`auto` (the cap applies to `auto` cards alone) or because someone holds it, it stops; after
a deferral it moves itself to the new `not_before`, unless the answer says `needs_owner`.
The daily routine claims with `scheduled_run: true` too. Both still hand back, without
`retry_at`, a card whose answer says `auto` is false: an older client does not send
`scheduled_run`. It never calls `ownmind_task_reschedule`: a card's time
is for the person who opened it to change.
