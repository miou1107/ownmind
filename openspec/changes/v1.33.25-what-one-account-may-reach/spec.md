# Spec — what one account may reach of another's

## The team narrative

GIVEN a member calls `GET /api/me/narrative` or `/insights`
THEN `project_friction_raw` holds only notes of their own sessions, up to 100 of them, whatever
the rest of the team wrote in the same period
AND `project_friction_scope` is `own`
AND every other section is as before: ranking, versions, activity and compliance counts are the
team's.

GIVEN an admin or a super admin calls it
THEN it holds the team's, and `project_friction_scope` is `team`.

GIVEN a caller whose role is unknown
THEN they are treated as a member. Without a usable id they get nobody's notes.

GIVEN the scope is `own`
THEN the prompt tells the model these are one person's and must not be written as the team's
AND the heading of that part of the page says it is drawn from one's own work log only.

## A scheduled run and the cards it may take

GIVEN `ownmind_task_claim({ id, scheduled_run: true })`
THEN the UPDATE takes only an open card marked `auto`, whose time has come, that the calling
account opened.

GIVEN an `auto` card someone else opened
THEN 409 `Card #<id> was opened by someone else; a scheduled run takes only cards its own account
opened (ownmind_task_list with mine=true lists them)`, decided before the card's time and its
holder are looked at, so the run does not schedule itself again for it. The card stays open.

GIVEN a card not marked `auto`
THEN the refusal is the one of v1.33.24, whoever opened it.

GIVEN no `scheduled_run`
THEN a person in a conversation takes any card they can see, as before.

GIVEN `ownmind_task_list({ mine: true, project })`
THEN the open and claimed cards the caller owns or holds in that project, up to 50. Without
`project` those of every project, as before, whichever project the session is in.

## Problem reports

GIVEN `POST /api/bug-reports`
THEN `title`, `description`, `component`, `reproduce_input` and every string in `context_blob` are
masked before the row is written:
- the key or the login the report was sent with, wherever it stands
- what looks like a key by its own form, and a password inside a URL
- what follows a name such as `password`, `token` or `API key` and a colon or an equals sign
- a value whose name says what it is: under a key such as `api_key`, or the item after a flag such
  as `--api-key` in a list

AND numbers, booleans, null, empty strings and everything else stay as written. A password told in
a sentence and a plain UUID with no such name in front are part of "everything else".

GIVEN a string in `conversation_snippets`
THEN e-mail addresses, phone numbers and ID numbers become labels as before, after the masking.

GIVEN masking changed a field
THEN the 201 answer lists it in `masked_fields`; the list is empty when nothing was changed.

GIVEN `component` gets longer than its column when masked
THEN it is cut to 64 characters.

GIVEN masking throws
THEN 500, and nothing is stored.

GIVEN `ownmind_report_bug` is called with `context_summary` as text
THEN it is sent, and stored, as `context_blob.summary`.

## Changing a password

GIVEN `POST /api/me/change-password` and `POST /api/admin/users/:id/password`
WHEN the current password is wrong
THEN 400 `舊密碼錯誤`, and it counts.

GIVEN ten of them within fifteen minutes for one account, on either route or both
THEN both routes answer that account 429 `密碼輸入錯誤太多次，請 15 分鐘後再試`, a right password
included, until the fifteen minutes are over. Nothing is changed.

GIVEN any other answer (changed, new password too short, not allowed)
THEN it does not count.

GIVEN another account, from the same address too
THEN it is not affected.

`AUTH_RATE_LIMIT_MAX` sets the number, as it does for logging in.

## `scripts/privacy-scan.js`

GIVEN nothing is staged, or `--since <ref>` and HEAD changes nothing since `<ref>`, or an empty
message file
THEN exit 1, saying that nothing was checked.

GIVEN `--since <ref>`
THEN what `<ref>` gained since the two parted is left out: only this branch's own lines are read.

GIVEN git counts N added lines and the scan could read fewer
THEN exit 1 with both numbers.

GIVEN a file that is not text and is new or has changed content
THEN it is named as not checked; exit 1 when nothing else was added.

GIVEN a change that only removes, renames or changes a file's mode, text or not
THEN exit 0, saying there is nothing new to check.

GIVEN a listed name right after a `\n`, `\t` or another such escape in a string
THEN it is a hit; a name inside a longer word is not, as before.

GIVEN `~/.ownmind/privacy-terms.txt` is missing
THEN the result says only e-mail addresses were checked, and does not say "nothing found".

GIVEN a wrong call, or a ref or file that cannot be read
THEN exit 2.

The user's own git settings (a diff tool, a converter, no prefix, no rename detection) do not
change any of this.
