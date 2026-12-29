# Tasks — a card remembers its conversation, and its result comes back (issue #242, part 2, first half)

- [x] tests first: `tests/task-origin.test.js`, `tests/task-origin-real-db.test.js` (real Postgres),
      then `tests/task-origin-client.test.js` (the real MCP client)
- [x] `db/038_task_origin_result_seen.sql` — `origin JSONB`, `result_seen_at TIMESTAMPTZ`, the
      backfill only in the run that adds the column, partial index `tasks_unseen_result_idx`
- [x] `shared/task-body.js` — `ORIGIN_WINDOW_MINUTES`, `ORIGIN_LIMITS`, `normalizeTaskOrigin`,
      `MAX_UNSEEN_RESULTS`, `RESULT_PREVIEW_LENGTH`, `previewResult`
- [x] `src/routes/tasks.js` — `PUT /:id/origin`, `GET /?results=unseen`, `PUT /:id/result-seen`;
      done by the owner of a card not marked `auto` stamps seen; reopen clears; `ownerOnly` on
      every list
- [x] `hooks/ownmind-task-origin.js` — the PostToolUse hook
- [x] `scripts/install-helpers/add-post-tool-use-hook.cjs` — adds and repairs the second entry
      (install.sh, install.ps1, scripts/update.sh, scripts/update.ps1 already run it); zero-touch
      fixture and step 4
- [x] `hooks/lib/fetch-project-tasks.js` `fetchUnseenResults`; `hooks/lib/render-session-context.js`
      `taskResultLines`; both entry points
- [x] `mcp/index.js` — `ownmind_task_result_seen`; `mcp/lib/task-create-description.js` — the
      DaaS-only sentence
- [x] `docs/task-runner.md`, `docs/setup-claude-code.md`
- [x] CHANGELOG, FILELIST (v1.33.27)
- [ ] Next PR, after PR #247: the rule-based check that a reply naming a later check was followed
      by a card (Stop hook, log only during the trial). Not in this change.
- [ ] Deploy: migration 038 runs at start. the maintainer's call.

Numbering: planned as v1.33.27 with migration 038, the next free ones on main at v1.33.26 (fa87ff09).
If another change takes v1.33.27 first, rename the folder; 038 stays as long as it is free.
