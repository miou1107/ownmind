# Tasks — a card that waits for its time (issue #242, part 1)

- [x] `db/037_task_not_before.sql` — `not_before TIMESTAMPTZ`, `defer_count INT NOT NULL DEFAULT 0`
- [x] `shared/task-body.js` — `MAX_DEFERS`, `parseTaskTime` (offset required),
      `normalizeTaskCreate` keeps `not_before`, `normalizeTaskDefer`, `deferNote`, `deferLimitNote`
- [x] `src/routes/tasks.js` — create stores it; claim refuses early in the same UPDATE and
      answers 409 naming the time; lists carry the four fields and sort waiting cards last;
      drop with `retry_at` defers, with the cap for `auto` cards
- [x] `src/routes/memory.js` — init's task lookup carries `not_before` / `needs_owner`
- [x] `hooks/lib/fetch-project-tasks.js`, `hooks/lib/render-session-context.js` — the two
      markers in the Task cards block
- [x] `mcp/index.js` — `not_before` on create, `retry_at` on drop, descriptions of claim and
      list; `mcp/lib/memory-keeping.js` — `taskDeferNotice`
- [x] console: `TaskCard` shows the two markers; `tasks-vm.js` decides them; zh/en/ja
- [x] `docs/task-runner.md` — a card that waits for its time
- [x] tests first: `tests/tasks.test.js`, `tests/task-not-before.test.js`,
      `tests/task-not-before-real-db.test.js` (real Postgres)
- [x] PR #243 review: `parseTaskTime` refuses a time past 9999-12-31T23:59:59Z in UTC with a
      400 naming the limit (was a 500); `normalizeTaskReschedule`, `rescheduleNote`,
      `PUT /:id/reschedule` (the person who opened an open card only), `ownmind_task_reschedule`
      with `taskRescheduleNotice`, `docs/task-runner.md` (a run never calls it),
      `docs/setup-claude-code.md` tool table; tests first in `tests/task-not-before.test.js`
      and `tests/task-not-before-real-db.test.js`
- [x] PR #243 second review: a claim leaves `defer_count` alone, so a card waiting for its
      owner keeps its mark when handed back; `scheduled_run: true` on the claim takes only an
      open `auto` card nobody holds (`ownmind_task_claim`, both prompts of
      `docs/task-runner.md`); changing the time of a card not marked `auto` starts its count
      over; tests first in `tests/task-not-before.test.js` and
      `tests/task-not-before-real-db.test.js`
- [x] CHANGELOG, FILELIST (未發版)
- [ ] Deploy: migration 037 runs at start. Vin's call.

Numbering: planned as v1.33.22 with migration 037; v1.33.22 went to the server move to Node 24 (PR #244),
v1.33.23 went to the wrap-up pane scroll fix (PR #249), so this change is now v1.33.24. Migration 037 is still free on main.
