# Send a conclusion back when it does not match what the session's record shows

## Why

An AI tells the user "it is done", "no problem", "it is not live yet", and the session's own
record shows it never looked. OwnMind's reply check cannot see this: `readTranscriptTail` keeps
the text of the reply and drops every tool call and result. Three shapes were seen in real use
(rewritten here with invented data):

1. The AI read an uncommitted local draft and said a feature was not live. Another version had
   been merged and deployed.
2. The AI sent a file to a checker, got `status: failed`, `issue_count: 0`, and reported no
   problem. `failed` meant issues were waiting; the real count was in another field.
3. The AI marked "todo and handoffs" as handled without opening the handoff list.

The model-judged rule check does not help either: it runs detached and its verdict arrives with
the user's next message, after the wrong answer has been read and used.

## What changes

When a turn ends, before the reply-lint hook exits:

1. `shared/evidence-claims.js` (no I/O) finds sentences that state a conclusion and compares each
   with the record of the session. It names a suspicion only for facts a program can check:
   a failure in the results the reply does not mention, a handoff claim or wrap-up tile with no handoff lookup, a
   live / not-live claim with nothing remote looked at, "fixed" with nothing run after the last
   edit. No suspicion, no model call. A turn that looked nothing up is not a suspicion by itself
   (dropped after the trial, see below).
2. `hooks/lib/evidence-judge.js` asks the user's own model (IR-160, same `judge.json` choice as
   the rule check) two narrow questions about that sentence: is the assistant stating it as true
   now (`own`), and does anything in the record cover it (`covered`).
3. Only `own: yes` and `covered: no` sends the reply back (exit 2, reason on stderr). The reason
   tells the AI to look, then add one short correction or one sentence of evidence, not to resend
   the reply. For a contradicted "no problem" it asks for what was expected and what was seen.

Limits on the pushback:

- At most once per user message, keyed on session id + `prompt_id`. `stop_hook_active` cannot
  carry this: another hook's pushback sets it too. The key is claimed on disk before the reason is
  written; if it cannot be claimed, nothing is sent back.
- Not in a run nobody is watching (`claude -p`, the SDK; `CLAUDE_CODE_SESSION_ATTENDED=0`): the
  program that started it takes the last message as its answer and would get the correction instead.
- A pushback cannot carry notices meant for the user (they show on exit 0 only), so those wait on
  disk and appear when the correction ends. If the wording check would also send the reply back,
  only this check's instruction goes out: the two contradict each other.
- Every failure lets the reply through: no CLI, no sign-in, timeout (30 s), unreadable answer,
  unreadable transcript, a turn whose start was not found.
- `/ownmind-off` and `OWNMIND_REPLY_LINT_DISABLE` / `MODE=disable` turn it off with the rest.
  `MODE=warn` does not: it governs the wording checks. There is no switch of its own (owner's
  decision, 2026-12-23).

Every model answer is appended to `~/.ownmind/logs/evidence-check.jsonl` (owner-only, redacted,
never uploaded), with the first lines of the reply that followed a pushback, so false alarms can
be counted.

## Approaches considered

- Rules only: a week of real turns had 1,120 replies, 34 flagged, and many of the 24 read by hand
  were quotations or things checked in an earlier turn.
- Model only, on every reply with a conclusion: 276 calls a week, and an open question gave
  unstable verdicts on the small model.
- Rules first, model second (chosen).

## Known limits

- It can tell whether the AI looked, not whether it understood what it saw. Looking in the right
  place and misreading it, with no failure word in the result, is not caught.
- Claude Code only. The other tools have no Stop hook that can send a reply back.
- The user may read the wrong sentence for several seconds before the correction arrives.
- Conclusions are recognised in Chinese and English.

## Measured before release (2026-12-23)

- Five invented cases (three to send back, two to let through): haiku 15/15, the owner's agy model
  10/10. The question was tuned on these same cases.
- A week of the owner's real turns replayed (1,095): 24 reach a model, 8 are sent back. Read by
  hand, 6 were right, 1 was wrong, and 1 came from an unattended run, which is now skipped. The
  rules were tuned on this same week, so the trial decides, not this count.
- Live: a real Claude Code turn that ran only `git status` said the feature was not live, was sent
  back, fetched, and added a correction with the merged commit and the tag.
- Not tried: a real Windows machine, and how a pushback looks in the desktop app.

## The owner's trial (2026-12-23 to 2026-12-31)

15 replies were sent back. Each was read against its transcript: 4 were wrong, 10 were right as
first written, 1 could not be decided.

| Suspicion | Sent back | Found wrong |
|---|---|---|
| contradiction | 7 | 4 (1 undecided) |
| no-lookup | 7 | 0 |
| no-remote | 1 | 0 |

`no-lookup` was mostly a closing line after work an earlier turn had checked. The owner had it
removed (2026-12-31) and approved merging before the two weeks were up. All 4 that were wrong came
from `contradiction`, which stays; so do the suspicions behind the three incidents above. What is given up: a
conclusion with nothing looked up in the turn, wrong or not, now goes through. Handoffs are the
exception: `no-handoff-lookup` still fires on a turn with no calls.

## Rollout

The owner tried it alone first, with only the owner's Mac pointing its Stop hook at this branch.
The release after the merge is what gives it to everyone, and needs the owner's word. Server: no
change.
