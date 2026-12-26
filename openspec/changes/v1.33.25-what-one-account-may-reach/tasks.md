# Tasks — what one account may reach of another's

- [x] `src/utils/pitfalls-scope.js` `sessionNotesOwner`; `src/routes/me-narrative.js` limits the
      notes in the statement and reports `project_friction_scope`; `src/lib/llm-narrative.js` rule 5
- [x] `client/src/pages/Portal/NarrativePage.jsx` — the heading names the scope to a member;
      `narrative.s.project_friction_own` in zh/en/ja
- [x] `src/routes/tasks.js` — a scheduled claim takes only the account's own card; `mine` and
      `project` together; `mcp/index.js` list and claim; `docs/task-runner.md` both prompts
- [x] `src/utils/bug-report-helpers.js` `maskReportSecrets`, `maskedFields`;
      `src/routes/bug-reports.js`; `hooks/lib/redact.js` names of two words; `mcp/index.js`
      `ownmind_report_bug` (description, `context_summary` as text)
- [x] `src/middleware/password-check-limiter.js`; `src/routes/me.js`, `src/routes/admin.js`
- [x] `scripts/privacy-scan.js` — `--since`, what git counts against what was read, files that are
      not text, a name after an escape
- [x] names and addresses in tests, documents and change folders
- [x] test servers on 127.0.0.1
- [x] tests first; each behaviour taken out again in a copy to see its test fail
- [x] the page opened as a member and as an admin, on this version and on the one before
- [x] CHANGELOG, FILELIST, version 1.33.25
- [x] The wording of the heading: kept as written, the owner's call of 2026-12-26
- [ ] Merge, tag, deploy: the owner's call. No migration.
