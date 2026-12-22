# Spec — a card that waits for its time

## Creating

GIVEN `ownmind_task_create({ ..., not_before: '2026-12-18T11:00:00+08:00' })`
THEN the card is stored with `not_before` = that instant.

GIVEN `not_before` without an offset (`2026-12-18T11:00`), or not a time at all
THEN 400 naming the expected form; nothing is written.

GIVEN no `not_before`
THEN the card is stored with `not_before` NULL, as before.

## Claiming

GIVEN an open card whose `not_before` is later than the database's NOW()
WHEN `ownmind_task_claim({ id })`
THEN the UPDATE that decides the claim matches no row, and the answer is 409 with an
`error` naming the card and the time (the MCP relays `error` only), and `not_before`.

GIVEN an open card whose `not_before` is NULL or has passed
THEN the claim succeeds as before.

GIVEN a card already claimed by the caller from another session
THEN the claim moves to this session as before; `not_before` plays no part.

## Listing

GIVEN any list (`?project=`, `?mine=true`, `?all=true`, with or without `full=true`)
THEN every row carries `not_before`, `defer_count`, `too_early` (open and `not_before` >
NOW()) and `needs_owner` (open, not `auto`, no `not_before`, `defer_count` > MAX_DEFERS).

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
THEN in the same UPDATE: status `open`, `not_before` NULL, `auto` FALSE, `defer_count + 1`,
and a note saying it was deferred too many times and waits for its owner. The answer has
`needs_owner: true`.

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
many times it was deferred, or that OwnMind stopped scheduled runs from taking it and its
owner decides.

## Session-start context

GIVEN a card with `too_early`
THEN its line reads `- #16 — not before <ISO time> — title`, and the block says such a card
cannot be claimed until then.

GIVEN a card with `needs_owner`
THEN its line reads `- #16 — deferred too many times, waits for its owner — title`.

## Console

GIVEN a card with `too_early`
THEN the card line shows `<local time> 以後才能做`.

GIVEN a card with `needs_owner`
THEN the card line shows that the AI deferred it N times and it waits for the person.
