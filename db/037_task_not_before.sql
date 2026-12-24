-- A task card that waits for its time (issue #242, part 1).
--
-- `not_before`: the card is listed but cannot be claimed until then. The claim's own UPDATE
-- checks it (src/routes/tasks.js), so a card is never taken early by a race.
-- `defer_count`: how many times a session handed the card back with `retry_at` ("still cannot
-- be checked, try again then"). An `auto` card deferred shared/task-body.js MAX_DEFERS times
-- stops being taken by scheduled runs and waits for its owner.
--
-- Additive: existing cards get NULL and 0 and behave exactly as before.
ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS not_before  TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS defer_count INT NOT NULL DEFAULT 0;
