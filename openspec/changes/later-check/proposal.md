# Write down replies that name a later check, and whether a card was left for it

Issue #242, part 2, second half. Part 1 is v1.33.24
(`openspec/changes/v1.33.24-a-card-that-waits-for-its-time/`), part 2's first half v1.33.27
(`openspec/changes/v1.33.27-a-card-remembers-its-conversation/`). It waited for PR #247, which
added `hooks/lib/turn-record.js`, the record of what a turn did that this check reads.

## Why

A check that can only be done days later is done by a scheduled run only if a card is written
for it. Since v1.33.27, in a DaaS session, `ownmind_task_create`'s description asks the AI to
write that card on its own. A description is a reminder (CLAUDE.md, inference 2): nothing tells
anyone when the AI says "after 12/18 11:00 I will look at the comparison" and writes no card.

The maintainer's decision for this half (issue #242, comment 7941242345): rules only, no model,
so it costs the user nothing; during the trial, only write it down, because a sentence that only
mentions a date could be read as a later check. Once the requester has read the record and the
false alarms are few, the AI is to be asked to write the missing card.

## What changes

1. `shared/later-check.js` (no I/O):
   - `findLaterChecks(text)`: the sentences of a reply that pair a later time with a check.
     - A later time: a date (1/5, 1／5, 12-18 with a two-digit day, 2026/01/05, 1 月 5 日) or a
       clock time (10:40) followed in the same clause by 之後 / 以後 / 過後 / 後 / 起 / 再 / 那天 /
       當天; a date then 到時 later in the sentence; an hour with 點 right before "after"
       (15 點後, not 第 1 點); or a word that points forward on its own (明天, 今晚, 隔天, 下週,
       三天後, tomorrow, next week, in 3 days).
     - A check: 驗收, 檢查, 確認, 再看, 再查, 才查得到, 觀察, check, verify and the like.
     - Read per clause (split at ，、：): the clause where the time ends and a clause with the
       check must not be about something done (已, 確認過, 驗收了, 通過後 not followed by 再/才),
       nor governed by a condition (如果, 萬一, if at the start; a condition governs its clause
       and the rest of the sentence), and the check's clause must not be a question. So
       「卡已經建好了，1/5 之後再查」 counts and 「11/26 驗收通過後關閉」 does not.
     - Not read at all: code, quotations, table rows, links, bare addresses, quoted words,
       bracketed questions, headings, and sentences about a state held since then (以來, 一直).
       ASCII ! and ? end a sentence only before a space ("MR !723", "?tab=" do not).
     - At most five sentences a reply.
   - `coverOf({ sentences, record })`, in this order: `card-this-turn` (a card with
     `not_before` written, its time moved, or a card handed back with `retry_at`, in this turn),
     `unknown` (the start of the turn was not found and no such card was seen), `card-earlier`
     (in one of the up to five turns read before), `card-named` (the sentence names its card,
     任務卡 #128), `schedule` (a scheduled task made in this turn), `schedule-named` (the
     sentence says the AI set one: 排程已排好, 提醒設好了; not the platform's own 排程),
     `card-no-time` (a card without a time), `missed`.
   - `LATER_CHECK_PROJECTS` moves here; `mcp/lib/task-create-description.js` re-exports it, so the
     description and the check cannot drift onto different projects.
2. `hooks/lib/later-check-step.js`: `runLaterCheck` redacts the reply, finds the sentences, and
   appends one line per reply that named a later check to `~/.ownmind/logs/later-check.jsonl`
   (owner-only, never uploaded, rotated at 1 MB): time, session, prompt id, project, the action
   above, up to three sentences of 300 characters, and `after_pushback: true` for a reply written
   after a hook sent the last one back. A sentence already recorded for the same message is not
   recorded again (a mark per session, prompt and sentence under `~/.ownmind/state/later-check/`,
   kept two days). The transcript is read only when a sentence was found.
3. `hooks/ownmind-reply-lint.js` runs it after the evidence check, before the
   `stop_hook_active` return: the evidence check asks for "not verified, and why", which is
   often "only after 1/5", and that correction is written after a pushback. The project is read
   the way the MCP reads it (`CLAUDE_PROJECT_DIR`, then `OWNMIND_PROJECT_DIR`, then the hook
   input's `cwd`); outside a trial project nothing more is loaded or read. Not when OwnMind is
   off for the conversation; not in a run nobody watches (`isAttended`, as the evidence check: a
   scheduled run's prompt says what to do later). Every failure lets the reply through. Nothing
   is printed and nothing is sent back.

## Measured before release (2026-12-31)

The requester's DaaS transcripts last written on or after 2026-12-23 (170 files; their turns go
back to September), replayed through the rules above: 3,271 replies, 114 with a later check.
22 were not `missed`: the sentence named its card (`card-named`, 15), the turn made a schedule
(`schedule`, 4), or the sentence said a schedule was set (`schedule-named`, 3). `card-named` and
`schedule-named` go by the sentence alone: neither was checked against a card with a time or a
schedule that exists. 92 were `missed`. Read one by
one by the AI that wrote this change, about 70 of the 92 were later checks; 16 were plainly not
(a product rule described, something that had happened, an estimate of when a run ends); about 6
could go either way. A dozen or so of the true ones were for later the same day (今晚 23:30 後再看),
where a card may be more than the person wants; that is for the next step to decide. None of the
114 had a card with a time in its turn or the five before. Those files hold one such card in all
(the trial card of 2026-12-30), and no sentence of its turn was read as a later check; the
description sentence came with v1.33.27 (tagged 2026-12-30, Taipei).

The rules were tuned on these same replies and on cases an independent review wrote, so the
trial decides, not this count. The test sentences are written for the tests; none is copied
from these transcripts.

## Known limits

- The project is the folder's name (as for the description sentence): a DaaS session started in
  a worktree folder with another name is not covered.
- Chinese and English only.
- A sentence about the past with no word that says so ("今天 09:30 換版後我確認正式機正常") is
  read as a later check.
- A card written in a later turn, after the reply, is not seen; the record says `missed`.
- It cannot tell a check the person does from one the AI does; both are recorded.
- Not verified: whether a scheduled run of the Claude desktop app counts as nobody watching.
  `isAttended` reads `CLAUDE_CODE_SESSION_ATTENDED`, then an `sdk-` entry point; a desktop run's
  entry point is `claude-desktop`. If such a run is read as attended, its sentences land in the
  record and are to be set aside when it is read (the record keeps the session id). To find out,
  print `$CLAUDE_CODE_SESSION_ATTENDED` and `$CLAUDE_CODE_ENTRYPOINT` from a scheduled run.
- The transcript is read once more on a turn with a later check (the evidence check has read
  it already); only in a trial project, only on those turns.

## Rollout

Client only; no server change. The record starts when the requester's machine is updated to the
release that carries it. After the trial, the requester reads the record (the AI reads it on
request) and the maintainer decides whether the hook should ask the AI to write the card.
