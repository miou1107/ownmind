# Tasks — an auto card past its time is marked; a recorded origin leaves a line (issue #242)

- [x] tests: `tests/task-not-before.test.js` (lists, init, the hook's order and cut, the
      session-start lines, the guide), `tests/task-not-before-real-db.test.js` (the mark by the
      database clock, init's order), `tests/task-origin.test.js` (the recorded line)
- [x] `shared/task-body.js` — `OVERDUE_AFTER_HOURS`
- [x] `src/routes/tasks.js` — `overdue()`, carried by every list
- [x] `src/routes/memory.js` — init's project cards carry it and list it first
- [x] `hooks/lib/fetch-project-tasks.js` — first, before the cut to five; keeps the mark and its time
- [x] `hooks/lib/render-session-context.js` — first again, the marked line, what to do
- [x] `hooks/ownmind-task-origin.js` — `task_origin_recorded` with the id alone
- [x] `mcp/index.js` — `ownmind_task_list` says what `overdue` means
- [x] `docs/task-runner.md` — two runs, the stop on `Task is not open`, the mark
- [x] CHANGELOG.md (未發版), FILELIST.md
