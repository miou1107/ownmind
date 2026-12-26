# What one account may reach of another's

Follow-ups to the check of 2026-12-25, in which an AI read the code and the running system. An AI
found these and an AI confirmed them against the code; no person has.

## Why

Five places gave away, or kept, more than they needed to:

1. **The team narrative** (`GET /api/me/narrative` and `/insights`) sent every member the
   `friction_points` of the whole team: what a person wrote about where their own session got
   stuck. The page shows only the prose an LLM makes of them, but the text itself was in the
   answer. The list is cut at 100 rows for the whole team, so a member's own notes could be
   missing from it while other people's were there.
2. **A scheduled run took anyone's `auto` card.** The body of a card is all such a run is told to
   do, nobody is watching it, and it uses the account and the machine of whoever scheduled it.
   Any member who could write a card in that project could write its instructions.
3. **A problem report was stored as written.** Only the conversation in it was looked at, and
   only for e-mail addresses, phone numbers and ID numbers. What is reported is often a setup
   file, a command or a sign-in that failed, so a key pasted into the description stayed there.
4. **Changing a password had no limit of its own.** Both routes check the current password and
   say whether it was right. Logging in, setting a first password and confirming a password each
   allow ten tries in fifteen minutes; these two had only the 200 requests a minute of `/api`.
5. **`scripts/privacy-scan.js` passed without reading anything.** With nothing staged (the change
   is already committed, or `git add` has not run) it printed "0 added line(s) checked, nothing
   found." and exited 0.

Tests, documents and change folders are held to the rule `scripts/privacy-scan.js` already applies
to new lines: invented names and placeholder addresses.

## What changes

1. A member's narrative holds their own notes; admins read the team's. The limit is in the
   statement, before the `LIMIT`. `sections.project_friction_scope` says whose they are
   (`own` or `team`). The prompt forbids writing one person's as the team's, and the heading on
   the page says so to a member, since the rest of the page is the team's.
2. `ownmind_task_claim` with `scheduled_run: true` takes only a card the same account opened. The
   refusal says so and names the list to use. A person in a conversation still takes a card
   anyone opened. The daily routine in `docs/task-runner.md` asks for `mine: true` and its
   project; `GET /api/tasks` and the tool now take the two together.
3. Title, description, component, reproduce input and the whole context of a report go through
   `hooks/lib/redact.js`, the module the reply check runs before a reply leaves the machine, with
   the key the report was sent with as a known secret. The answer names the fields it changed
   (`masked_fields`). Still fail-closed. In that module a name may now be two words
   ("API key: ..."). A `context_summary` sent as text is kept as text, where it used to be taken
   apart into single characters.
4. `src/middleware/password-check-limiter.js`: ten wrong current passwords in fifteen minutes,
   per account, one count for both routes.
5. The scan fails when it read nothing, or fewer lines than git counts; names the files that are
   not text; takes `--since <ref>` for commits made already; and finds a listed name written right
   after a `\n` in a string.
6. Colleagues' names in tests, documents and change folders are `member-N` and the like, and
   addresses use placeholder domains.
7. Test servers listen on 127.0.0.1, the address the tests dial. On the wildcard address two test
   files running at once could be given the same port, and one then got the other's answers.

## What does not change

- What an admin sees, and what a person can do in a conversation.
- Reports stored already are not rewritten.
- The name of the owner, under which this repository is published.

## Decisions taken here (reviewer may change)

- The limit on wrong passwords counts per account, not per address: the routes know who asks,
  one office shares an address, and the account is what is guessed at. Whoever is held up waits
  fifteen minutes at most, and an admin can reset the password meanwhile.
- Only a wrong current password counts. A change that went through, and a new password refused
  for its length, do not.
- The masking goes by how a value is written. It errs towards blanking and will now and then take
  something that is no secret, such as the word after `token:` in an error message;
  `masked_fields` is there so the AI can say it in words. It does not recognise a password told in
  a sentence, or another account's key, a plain UUID, with no name in front. The tool therefore
  asks the AI to leave values out in the first place.
- `src/` imports from `hooks/lib/` here for the first time. The image copies `hooks/` whole, and a
  second list of what a key looks like is how one of the two ends up weaker.
- A routine set up from the older recipe may stop every day at a card someone else opened. The
  refusal tells it which list to use; the recipe says to replace the prompt.
- The scope goes into the heading, in brackets, rather than into a note under the list, so that it
  is read first. The wording waits for the owner's approval.
