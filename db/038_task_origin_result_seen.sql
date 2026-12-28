-- A task card remembers its conversation, and its result comes back (issue #242, part 2).
--
-- `origin`: where the card was written — {session_id, cwd, machine} of the Claude Code
-- conversation. Written once by hooks/ownmind-task-origin.js, within 10 minutes of the create
-- (src/routes/tasks.js, PUT /:id/origin). Returned only to the card's owner.
-- `result_seen_at`: when the owner was told the card's result. NULL on a done or reviewed card
-- means the next conversation in its project lists it (GET /api/tasks?results=unseen) until
-- the AI calls ownmind_task_result_seen. Not report_shown_at, which belongs to the monthly
-- memory-consolidation report (the maintainer).
--
-- The backfill marks every card already closed as seen at its close, so the first start after
-- the upgrade does not list months of old cards. It runs only in the run that adds the
-- column: a second run of this file (a hand-run script, a lost record) must not mark a result
-- finished since then as seen.
--
-- Additive: existing open cards get NULL and behave exactly as before.
ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS origin JSONB;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_name = 'tasks' AND column_name = 'result_seen_at'
       AND table_schema = current_schema()
  ) THEN
    ALTER TABLE tasks ADD COLUMN result_seen_at TIMESTAMPTZ;
    UPDATE tasks SET result_seen_at = COALESCE(done_at, updated_at, NOW())
     WHERE status IN ('done', 'reviewed');
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS tasks_unseen_result_idx
  ON tasks (user_id, project, done_at DESC)
  WHERE result_seen_at IS NULL AND status IN ('done', 'reviewed');
