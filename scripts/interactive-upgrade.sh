#!/usr/bin/env bash
# OwnMind interactive upgrade script (v1.17.0 P5)
#
# Usage: bash ~/.ownmind/scripts/interactive-upgrade.sh
# After the AI skill calls this, it reads stdout line by line to judge progress:
#   INFO:<code>:<message>   — progress message (paraphrase to user)
#   OK:<code>:<message>     — step succeeded
#   ERROR:<code>:<message>  — failure (AI guides repair based on code)
#   ASK:<code>:<message>    — needs user input
#
# On failure, performs rollback (restores from ~/.ownmind.bak.<timestamp>).

# The API key reaches curl on its standard input (`curl -K -`), never on its command line:
# on a Mac or Linux machine `ps` shows every account each process's command line, while a
# process's input is visible to its owner only. Quotes and backslashes are escaped for
# curl's config syntax by sed, which also gets the key on its input; bash's own
# ${var//…} replacement treats backslashes differently from one bash version to the next.
ownmind_curl_auth() {
  printf 'header = "Authorization: Bearer %s"\n' "$(printf '%s' "$1" | sed 's/[\\"]/\\&/g')"
}

set -u  # do not set -e; we want to control error paths ourselves

OWNMIND_DIR="${HOME}/.ownmind"
# A machine with no Node of its own runs the private one in runtime/current; no other PATH has it.
if [ -d "$OWNMIND_DIR/runtime/current/bin" ]; then PATH="$OWNMIND_DIR/runtime/current/bin:$PATH"; export PATH; fi
TS=$(date +%Y%m%d-%H%M%S)
BACKUP_DIR="${HOME}/.ownmind.bak.${TS}"

# v1.26.88 — the log lives OUTSIDE ${OWNMIND_DIR}.
# rollback() is `rm -rf "${OWNMIND_DIR}"` followed by `mv "${BACKUP_DIR}" "${OWNMIND_DIR}"`.
# While this file lived under ${OWNMIND_DIR}/logs/, every failure message that said
# "see ~/.ownmind/logs/upgrade-<TS>.log" named a file the same function had just deleted.
# Measured on TANK, 2026-08-06: 0 bytes, on the one failure anybody wanted to read.
# Bug report #15.
LOG_DIR="${HOME}/.ownmind-logs"
# The fallback must also be outside ${OWNMIND_DIR}. Falling back to ${OWNMIND_DIR}/logs
# would quietly restore the exact bug this block removes, and the covering test only reads
# the LOG_FILE= line — it would still pass.
mkdir -p "${LOG_DIR}" 2>/dev/null || LOG_DIR="$(mktemp -d 2>/dev/null || echo "${TMPDIR:-/tmp}")"
LOG_FILE="${LOG_DIR}/upgrade-${TS}.log"

# v1.26.7 — normalize paths for Node.exe on Windows + Git Bash.
# Without this, ${OWNMIND_DIR}=/c/Users/Vin/.ownmind makes require() fail with
# MODULE_NOT_FOUND. See path-helpers.sh.
if [ -f "${OWNMIND_DIR}/scripts/install-helpers/path-helpers.sh" ]; then
  # shellcheck disable=SC1091
  . "${OWNMIND_DIR}/scripts/install-helpers/path-helpers.sh"
else
  to_win_path() { echo "$1"; }
fi
OWNMIND_DIR_WIN="$(to_win_path "${OWNMIND_DIR}")"

STEP() { echo "INFO:$1:$2"; }
OK()   { echo "OK:$1:$2"; }
# v1.17.85 IR-038: FAIL uniformly appends a fallback report_error so any "uncovered FAIL path"
# leaves observability data behind. Bob (id=3) / Dana (id=6) ran update_started beacons
# on 2026-05-10 and 2026-05-11 but produced neither a post_install record nor any errors-spool
# entry — this was that observability gap.
# Use the _terminal suffix on `kind` so admins can tell it's a "terminal observation" (callers
# may also have called a more specific report_error — that's a _step-level observation; the
# FAIL fallback is the catch-all _terminal level).
# report_error is already noop-on-missing, so a second call is harmless.
FAIL() {
  echo "ERROR:$1:$2"
  report_error "upgrade_failed_terminal_$1" "$2: $(last_log_lines "${LOG_FILE:-}")" "${LOG_FILE:-}" 2>/dev/null || true
  exit 1
}

mkdir -p "${OWNMIND_DIR}/logs"

# v1.17.79 — load the report-error helper (IR-038 observability pipeline).
# If source fails (file missing / older install lacked it), fall back to no-op — never block upgrade.
if [ -f "${OWNMIND_DIR}/scripts/install-helpers/report-error.sh" ]; then
  # shellcheck disable=SC1090
  . "${OWNMIND_DIR}/scripts/install-helpers/report-error.sh"
else
  report_error() { :; }
fi

# v1.17.84 — Windows file-lock detection (vin-windows-test round 7).
# When the OwnMind MCP node process holds handles to ~/.ownmind/mcp/node_modules/*.js,
# `git pull` / `npm install` / `install.sh` attempting to overwrite hits EBUSY / EACCES.
# Scan the error log for lock patterns; if matched, change the error code to file_locked
# and give a clear "close Claude Code and re-run" message.
is_file_lock_error() {
  local log="$1"
  [ -f "$log" ] || return 1
  # v1.26.98 — 'it is in use' / 'being used by another' added: PowerShell's own wording when
  # Remove-Item cannot delete a locked directory is "... because it is in use.", which matched
  # none of the previous patterns. Kept identical to $script:FileLockPattern in the .ps1 (IR-022).
  grep -qiE 'EBUSY|EACCES|EPERM|Permission denied|in use by another|another process|file is locked|resource busy|access is denied|it is in use|being used by another' "$log"
}

# v1.26.98 — what the failing command actually said, folded onto one line for `detail`.
#
# Every report_error call below used to pass a hand-written guess: "git pull --ff-only failed
# (network or non-ff merge)". That sentence is what reaches the server and the admin console,
# and it is the same sentence whether the remote was unreachable, the branch had diverged, or
# a file was locked. On 2026-08-07 one machine failed a pull and nobody could say why, because
# the only record of it was that guess.
#
# git's real output is already being appended to the log file, and the log file is already
# passed as the context argument — but the context arrived empty on that report and this
# machine has no PowerShell to find out where it is lost. `detail` is a plain string that is
# known to arrive, so the reason goes there too. Belt and braces, deliberately.
REASON_CHARS=300
last_log_lines() {
  local log="${1:-}"
  [ -n "$log" ] && [ -f "$log" ] || { printf 'no log file'; return 0; }
  # Control characters stripped: a newline in this value produces a line that is not valid
  # JSON, and the whole report is then dropped on arrival.
  local text
  text=$(tail -n 5 "$log" 2>/dev/null | tr '\n' '|' | tr -d '\000-\037')
  [ -n "$text" ] || { printf 'log empty'; return 0; }
  # `cut` appends a newline of its own; command substitution at the call site would strip it,
  # but a function that returns one more character than its own cap is a trap for the next
  # caller that does not use `$(...)`.
  printf '%s' "$text" | cut -c "1-${REASON_CHARS}" | tr -d '\n'
}

# --- 0. Pre-check ---
STEP "check" "Checking OwnMind directory"
[ -d "${OWNMIND_DIR}" ] || FAIL "no_ownmind" "${OWNMIND_DIR} not found; run install.sh for fresh install"
# ARCHIVE_MODE: an install unpacked from a release archive by bootstrap on a machine without git
# (a .release file and no .git). It updates from the OwnMind server through
# shared/archive-update-cli.mjs, which stages the new release, swaps its code entries in (runtime/
# and the other runtime state are never moved) and re-runs install.sh; steps 1-4 below (backup,
# pull, npm, install re-run) are the git checkout's version of that, and are skipped. bootstrap.sh delegates archive installs here only while this file
# contains the literal ARCHIVE_MODE.
ARCHIVE_MODE=0
ARCHIVE_SWAPPED=0
# Set by step 4 when the installer ran to the end with parts missing; read before "Upgrade complete".
INSTALL_INCOMPLETE=0
# A swap journal without .release counts too: an update stopped part-way is resumed here.
if [ ! -e "${OWNMIND_DIR}/.git" ] && { [ -f "${OWNMIND_DIR}/.release" ] || [ -f "${OWNMIND_DIR}/.swap-journal.json" ]; }; then ARCHIVE_MODE=1; fi
[ "${ARCHIVE_MODE}" = "1" ] || [ -d "${OWNMIND_DIR}/.git" ] || FAIL "no_git" "${OWNMIND_DIR} is not a git repo; cannot upgrade"

# #98 — before the backup, not after it. The test above asks whether the directory is a
# repository; it has never asked whether the git executable exists, and those are different
# questions. On Windows the answer to the second one was found by backing up the whole of
# ~/.ownmind and then dying on the first git call with no ERROR: line and no report. The check
# below names every missing requirement at once and stops while nothing has been touched.
if [ -f "${OWNMIND_DIR}/scripts/install-helpers/preflight.sh" ]; then
  # shellcheck source=./install-helpers/preflight.sh
  . "${OWNMIND_DIR}/scripts/install-helpers/preflight.sh"
  ownmind_preflight_assert "upgrade" \
    || FAIL "preflight" "This machine is missing something OwnMind needs; nothing was changed"
else
  STEP "check" "preflight.sh is not in this checkout; skipping the environment check"
fi

# The API key and URL the installer was configured with, from ~/.claude/settings.json, into
# API_KEY and API_URL (empty when there are none). Step 4 re-runs install.sh with them and step 7
# uses them to dismiss the upgrade broadcasts.
read_settings_creds() {
  local claude_settings claude_settings_win creds
  API_KEY=""
  API_URL=""
  claude_settings="${HOME}/.claude/settings.json"
  claude_settings_win="$(to_win_path "${claude_settings}")"
  [ -f "${claude_settings}" ] || return 0
  creds=$(node -e "
    try {
      const s = JSON.parse(require('fs').readFileSync('${claude_settings_win}', 'utf8'));
      const srv = (s.mcpServers && s.mcpServers.ownmind) || {};
      const env = srv.env || {};
      console.log(env.OWNMIND_API_KEY || '');
      console.log(env.OWNMIND_API_URL || '');
    } catch { process.exit(0); }
  " 2>/dev/null)
  API_KEY=$(echo "${creds}" | sed -n '1p')
  API_URL=$(echo "${creds}" | sed -n '2p')
}

# The daily sync, then the completeness list: for the two paths below that do not run the installer.
# update.sh reports success whatever its steps did, so the machine is asked (bug report #35).
# Returns 0 when nothing is missing, 1 when update.sh itself failed, 2 when parts are missing.
sync_and_check() {
  OWNMIND_SYNC_FROM_INSTALLER=1 bash "${OWNMIND_DIR}/scripts/update.sh" >>"${LOG_FILE}" 2>&1 || return 1
  node "${OWNMIND_DIR_WIN}/scripts/install-helpers/install-artifacts.cjs" \
    --ownmind-dir "${OWNMIND_DIR_WIN}" --home "$(to_win_path "${HOME}")" >>"${LOG_FILE}" 2>&1 || return 2
}

if [ "${ARCHIVE_MODE}" = "1" ]; then
  # --- 1-4 (archive install). The update stages the new release in ${OWNMIND_DIR}/.next and then
  # swaps code entries only (mcp, hooks, scripts, ...); runtime/ and every other piece of
  # runtime state stay where they are. The previous release's code is kept in .prev.
  ARCHIVE_RELEASE=$(head -n 1 "${OWNMIND_DIR}/.release" 2>/dev/null | tr -d '[:space:]')
  ARCHIVE_SWAPPED=0
  ROLLBACK_FAILED=0
  BACKUP_DIR="${OWNMIND_DIR}/.prev"
  # Step 6 calls this when local verification fails. An archive update is never rolled back
  # automatically (a half-swapped tree is finished by the next run, not undone); the previous
  # code stays in .prev for a person to put back.
  rollback() {
    ROLLBACK_FAILED=0
    STEP "rollback" "Not rolled back automatically; the previous release's code is in ${OWNMIND_DIR}/.prev"
  }
  rollback_note() {
    printf 'not rolled back; the previous release code is in %s/.prev' "${OWNMIND_DIR}"
  }

  STEP "archive_mode" "Archive install (${ARCHIVE_RELEASE:-unknown release}); updating from the OwnMind server instead of git"
  read_settings_creds
  # Not inside a folder whose code is about to be swapped.
  cd "${HOME}" || true
  ARCHIVE_RESULT=$(node "${OWNMIND_DIR_WIN}/shared/archive-update-cli.mjs" --dir "${OWNMIND_DIR_WIN}" 2>>"${LOG_FILE}")
  echo "archive-update: ${ARCHIVE_RESULT}" >>"${LOG_FILE}"
  case "${ARCHIVE_RESULT}" in
    UPDATED*)
      ARCHIVE_SWAPPED=1
      OK "archive_update" "Updated ${ARCHIVE_RELEASE} -> ${ARCHIVE_RESULT#UPDATED }; install.sh re-ran from the new release" ;;
    CURRENT*)
      OK "archive_update" "Already on the server's release (${ARCHIVE_RESULT#CURRENT })"
      # Nothing was replaced, so no installer ran: repair what an earlier run left missing or old.
      if sync_and_check; then
        OK "install" "Skills, hooks and packages are up to date"
      else
        INSTALL_INCOMPLETE=1
        STEP "install" "Parts are missing or out of date — see ${LOG_FILE}"
      fi ;;
    "FAILED swap_pending"|"FAILED swap")
      report_error "upgrade_file_locked" "archive swap stopped: $(last_log_lines "${LOG_FILE}")" "${LOG_FILE}"
      FAIL "file_locked" "Files in ${OWNMIND_DIR} are in use by another process (likely Claude Code); the update stopped and the next run continues where it stopped. Close Claude Code completely, then re-run upgrade." ;;
    "FAILED reconfigure")
      report_error "upgrade_archive_install_failed" "install.sh failed after the swap: $(last_log_lines "${LOG_FILE}")" "${LOG_FILE}"
      FAIL "install" "The new release is in place but install.sh failed (see ${LOG_FILE}); the next update re-runs it. The previous release's code is in ${OWNMIND_DIR}/.prev" ;;
    *)
      report_error "upgrade_archive_failed" "archive update failed (${ARCHIVE_RESULT:-no output}): $(last_log_lines "${LOG_FILE}")" "${LOG_FILE}"
      FAIL "archive_update" "Archive update failed (${ARCHIVE_RESULT:-no output}); nothing was changed. See ${LOG_FILE}" ;;
  esac
else
# --- 1-4: a git checkout. Not indented, so the history of these steps stays readable.

# --- 1. Backup ---
STEP "backup" "Backing up to ${BACKUP_DIR}"
if cp -r "${OWNMIND_DIR}" "${BACKUP_DIR}" >>"${LOG_FILE}" 2>&1; then
  OK "backup" "Backup complete"
else
  FAIL "backup_failed" "Backup failed (check disk space)"
fi

# v1.26.98 — rollback() used to report success by accident: `mv ... && OK` simply printed
# nothing when the move failed, and `rm -rf` was never checked at all, while every caller
# went on to emit a hard-coded "backup restored". FAIL forwards that same string to the
# server as the Detail of upgrade_failed_terminal_*, so a failed rollback produced a
# diagnostic record asserting a restore that never happened. Kept symmetric with the .ps1
# side (IR-022), where the Windows file-lock case makes this the common failure, not a rare one.
ROLLBACK_FAILED=0

# v1.26.98 — keep a copy of the error reporter outside ${OWNMIND_DIR}, and point the helper
# at it. rollback() deletes that directory; if the subsequent move then fails, the reporter
# it would use has just been deleted along with everything else, and report_error returns
# success having written nothing. Verified by running it both ways. ${LOG_DIR} already lives
# outside ${OWNMIND_DIR} (v1.26.88), so it is the natural place.
REPORT_HELPER_SRC="${OWNMIND_DIR}/scripts/install-helpers/report-error.cjs"
if [ -f "${REPORT_HELPER_SRC}" ] && cp "${REPORT_HELPER_SRC}" "${LOG_DIR}/report-error.cjs" 2>/dev/null; then
  OWNMIND_REPORT_HELPER="${LOG_DIR}/report-error.cjs"
  export OWNMIND_REPORT_HELPER
fi


rollback() {
  STEP "rollback" "Restoring backup ${BACKUP_DIR} -> ${OWNMIND_DIR}"
  ROLLBACK_FAILED=0
  # v1.26.98 — this attempt's output goes to its own file. Testing the shared ${LOG_FILE}
  # would read whatever earlier steps left there: an EACCES logged by `npm install` ten
  # minutes ago makes an unrelated rollback failure report itself as file-locked, and the
  # user is told to close Claude Code for a disk-space problem. Verified with both controls.
  # The .ps1 side matches the exception text for the same reason (IR-022).
  ROLLBACK_LOG="${LOG_FILE}.rollback"
  : > "${ROLLBACK_LOG}" 2>/dev/null || true
  if ! rm -rf "${OWNMIND_DIR}" >>"${ROLLBACK_LOG}" 2>&1; then
    ROLLBACK_FAILED=1
  elif ! mv "${BACKUP_DIR}" "${OWNMIND_DIR}" >>"${ROLLBACK_LOG}" 2>&1; then
    ROLLBACK_FAILED=1
  fi
  cat "${ROLLBACK_LOG}" >>"${LOG_FILE}" 2>/dev/null || true
  if [ "${ROLLBACK_FAILED}" -eq 1 ]; then
    if is_file_lock_error "${ROLLBACK_LOG}"; then
      ROLLBACK_KIND="rollback_file_locked"
    else
      ROLLBACK_KIND="rollback_failed"
    fi
    echo "ERROR:${ROLLBACK_KIND}:could not restore ${BACKUP_DIR} -> ${OWNMIND_DIR} ($(last_log_lines "${ROLLBACK_LOG}"))"
    report_error "upgrade_${ROLLBACK_KIND}" "Rollback failed ($(last_log_lines "${ROLLBACK_LOG}")); backup left at ${BACKUP_DIR}" "${ROLLBACK_LOG}"
  else
    OK "rollback" "Restored previous version"
  fi
}

# The tail every rollback caller appends to its failure message, so the message describes the
# machine's real state instead of the state the rollback was supposed to produce.
rollback_note() {
  if [ "${ROLLBACK_FAILED}" -eq 1 ]; then
    printf 'ROLLBACK ALSO FAILED - %s may be half-updated and the backup is still at %s; restore it manually' \
      "${OWNMIND_DIR}" "${BACKUP_DIR}"
  else
    printf 'backup restored'
  fi
}

# --- 2. git pull ---
# v1.17.79: detect a dirty working tree first (very common when the user's AI assistant has
# manually edited files inside OwnMind). If dirty, report_error + git fetch + reset --hard
# origin/main to force alignment (the backup is already taken as a safety net).
# Real case: vin-windows-test's AI edited mcp/start.cmd to add a fallback; the next
# `git pull --ff-only` was rejected outright and the whole upgrade stalled — the server saw nothing.
STEP "pull" "Pulling latest OwnMind"
cd "${OWNMIND_DIR}" || FAIL "cd_failed" "Cannot enter ${OWNMIND_DIR}"

# v1.26.98 — the `2>/dev/null` here turned a broken git into a silent "clean tree" (IR-002).
# `git status --porcelain` prints nothing when the tree is clean AND prints nothing when git
# itself fails, so an empty DIRTY was ambiguous — and the ambiguity always resolved the unsafe
# way, straight into `git pull --ff-only` on a tree whose state was never established.
# The exit code is the only thing that separates the two cases, so check it. Kept symmetric
# with the .ps1 side (IR-022).
# stderr goes to its own file rather than into DIRTY: git writes CRLF warnings there, and
# folding those into the value would make a clean tree look dirty and trigger a reset --hard.
# But it must be kept — reporting only an exit code repeats the mistake this release is about.
#
# v1.26.144 — `--untracked-files=no`. The branch below answers a dirty tree with
# `git reset --hard`, and reset acts on tracked files only: an untracked path is still
# there when it finishes, so it chooses the destructive branch again on the next upgrade,
# and the one after that. On a machine measured on 2026-08-11 the untracked entries were
# `bin/` and `reports/` — both written into the checkout by OwnMind itself, and both now
# ignored, so they no longer appear in status at all. What the listing below is for is the
# untracked paths that are *not* ours and *not* ignored: another machine carries a
# `standards/` nothing in this repository creates. Those stay visible in the log, because
# they are worth seeing; they no longer overwrite anything.
STATUS_ERR="${LOG_FILE}.status"
DIRTY=$(git status --porcelain --untracked-files=no 2>"${STATUS_ERR}")
STATUS_CODE=$?
cat "${STATUS_ERR}" >>"${LOG_FILE}" 2>/dev/null || true
if [ "${STATUS_CODE}" -ne 0 ]; then
  report_error "upgrade_git_status_failed" "git status --porcelain exited ${STATUS_CODE}: $(last_log_lines "${STATUS_ERR}")" "${STATUS_ERR}"
  # No rollback: nothing has been modified yet. The backup copy stays for sweep-old-backups.
  FAIL "git_status" "git status failed (exit ${STATUS_CODE}); the working tree state could not be established, so the upgrade stopped before changing anything. Check the local git installation, then re-run."
fi
# Recorded, not acted on. Whoever reads an upgrade log still gets to see what else is in
# the directory; the decision above is not theirs to make.
UNTRACKED=$(git status --porcelain --untracked-files=normal 2>/dev/null | grep '^??' || true)
if [ -n "${UNTRACKED}" ]; then
  {
    echo "[info] untracked paths present (not touched by this upgrade):"
    echo "${UNTRACKED}"
  } >>"${LOG_FILE}" 2>/dev/null || true
fi
if [ -n "${DIRTY}" ]; then
  STEP "pull_dirty" "Working tree has uncommitted changes; auto-aligning to the newest release (backup already saved)"
  echo "${DIRTY}" > "${LOG_FILE}.dirty"
  report_error "upgrade_dirty_tree" "tracked files modified (git status --porcelain --untracked-files=no non-empty); auto reset --hard to the newest release; tree: $(last_log_lines "${LOG_FILE}.dirty")" "${LOG_FILE}.dirty"
  # v1.30.48: the newest release tag on main, not main's tip (update-to-release.mjs).
  # A checkout already ahead of the release only loses its edits; it is not moved back.
  RELEASE=$(node scripts/install-helpers/update-to-release.mjs --print 2>>"${LOG_FILE}")
  ALIGN_TO="refs/tags/${RELEASE}"
  git merge-base --is-ancestor "${ALIGN_TO}" HEAD >>"${LOG_FILE}" 2>&1 && ALIGN_TO="HEAD"
  if case "${RELEASE}" in v[0-9]*) true ;; *) false ;; esac \
     && git reset --hard "${ALIGN_TO}" >>"${LOG_FILE}" 2>&1; then
    OK "pull" "Force-aligned to ${RELEASE} (dirty changes overwritten; previous state in backup)"
  else
    report_error "upgrade_git_pull_failed" "fetch + reset --hard to release '${RELEASE}' failed: $(last_log_lines "${LOG_FILE}")" "${LOG_FILE}"
    rollback
    FAIL "git_pull" "Force-align failed (network or permissions); $(rollback_note)"
  fi
# v1.30.48: the newest release tag on main, not main's tip. A checkout already ahead of it
# stays put (CURRENT); NO_RELEASE changes nothing.
elif PULL_RESULT=$(node scripts/install-helpers/update-to-release.mjs 2>>"${LOG_FILE}"); then
  echo "${PULL_RESULT}" >>"${LOG_FILE}"
  OK "pull" "Update complete (${PULL_RESULT})"
else
  # v1.26.144 — this branch used to be unreachable on macOS and Linux, because the tree was
  # always read as dirty and the reset above ran instead. Now it is the live path, so its
  # one realistic failure has to be legible: an untracked file whose name a new release has
  # started tracking makes `--ff-only` refuse ("would be overwritten by merge"). The reset
  # it replaced did not refuse — it overwrote the file and reported success — so refusing is
  # the safe direction, and naming the untracked paths is what turns a stalled upgrade into
  # one somebody can finish by hand.
  report_error "upgrade_git_pull_failed" "update to the newest release failed: $(last_log_lines "${LOG_FILE}")${UNTRACKED:+; untracked: $(echo "${UNTRACKED}" | tr '\n' ' ')}" "${LOG_FILE}"
  rollback
  FAIL "git_pull" "Update failed; $(rollback_note). Manual check: cd ~/.ownmind && git status"
fi

# --- 3. npm install (MCP deps) ---
if [ -f "${OWNMIND_DIR}/mcp/package.json" ]; then
  STEP "npm_install" "Updating MCP dependencies"
  cd "${OWNMIND_DIR}/mcp" || true
  if npm install --silent --ignore-scripts >>"${LOG_FILE}" 2>&1; then
    OK "npm_install" "MCP dependencies updated"
  else
    if is_file_lock_error "${LOG_FILE}"; then
      report_error "upgrade_file_locked" "npm install hit file lock (likely Claude Code running): $(last_log_lines "${LOG_FILE}")" "${LOG_FILE}"
      rollback
      FAIL "file_locked" "Files in use by another process (likely Claude Code); $(rollback_note). Close Claude Code completely, then re-run upgrade."
    fi
    report_error "upgrade_npm_install_failed" "MCP npm install failed: $(last_log_lines "${LOG_FILE}")" "${LOG_FILE}"
    rollback
    FAIL "npm_install" "MCP npm install failed; $(rollback_note). Check ${LOG_FILE}"
  fi
fi

# --- 4. Re-run install.sh (read creds from existing ~/.claude/settings.json) ---
STEP "install" "Re-running install.sh (sync skills / hooks / scheduler)"
CLAUDE_SETTINGS="${HOME}/.claude/settings.json"
CLAUDE_SETTINGS_WIN="$(to_win_path "${CLAUDE_SETTINGS}")"
API_KEY=""
API_URL=""
if [ -f "${CLAUDE_SETTINGS}" ]; then
  CREDS=$(node -e "
    try {
      const s = JSON.parse(require('fs').readFileSync('${CLAUDE_SETTINGS_WIN}', 'utf8'));
      const srv = (s.mcpServers && s.mcpServers.ownmind) || {};
      const env = srv.env || {};
      console.log(env.OWNMIND_API_KEY || '');
      console.log(env.OWNMIND_API_URL || '');
    } catch { process.exit(0); }
  " 2>/dev/null)
  API_KEY=$(echo "${CREDS}" | sed -n '1p')
  API_URL=$(echo "${CREDS}" | sed -n '2p')
fi

if [ -z "${API_KEY}" ] || [ -z "${API_URL}" ]; then
  STEP "install" "No existing credentials; skipping install.sh re-run (skill/hook synced by update.sh)"
  STEP "install_fallback" "Running scripts/update.sh to sync skills + hooks"
  cd "${OWNMIND_DIR}"
  sync_status=0
  sync_and_check || sync_status=$?
  if [ "${sync_status}" -eq 0 ]; then
    OK "install" "update.sh complete (scheduler not re-registered; run install.sh manually if needed)"
  elif [ "${sync_status}" -eq 2 ]; then
    INSTALL_INCOMPLETE=1
    STEP "install" "update.sh finished but parts are missing or out of date — see ${LOG_FILE}"
  else
    rollback
    FAIL "install" "scripts/update.sh also failed; $(rollback_note)"
  fi
else
  cd "${OWNMIND_DIR}"
  # v1.26.88 — exit 2 means "install.sh ran to the end and found itself incomplete".
  # Do NOT roll back on 2: rollback() only replaces ${OWNMIND_DIR}, while install.sh has
  # already rewritten ~/.claude/settings.json, the hook scripts, the skill files and
  # git's core.hooksPath. Restoring the code alone would pair old code with new
  # configuration, and it cannot produce the missing artifacts anyway. The self-check
  # inside install.sh has already reported the condition to the server.
  install_status=0
  # The key goes through the environment, not the command line (install.sh reads it there
  # when the first argument is empty): `ps` shows every account each command line.
  # An upgrade must not pop the "memory has loaded" notification that a first install gets.
  OWNMIND_SKIP_FIRST_LOAD_WATCH=1 OWNMIND_INSTALL_KEY="${API_KEY}" bash install.sh "" "${API_URL}" >>"${LOG_FILE}" 2>&1 || install_status=$?
  if [ "${install_status}" -eq 0 ]; then
    OK "install" "Setup complete"
  elif [ "${install_status}" -eq 2 ]; then
    report_error "install_incomplete" "install.sh exited 2 (artifacts missing); not rolled back: $(last_log_lines "${LOG_FILE}")" "${LOG_FILE}"
    INSTALL_INCOMPLETE=1
    STEP "install" "Installation finished but is incomplete — see ${LOG_FILE}. Not rolled back (rollback cannot create the missing parts). Re-run: bash ~/.ownmind/scripts/bootstrap.sh"
  else
    rollback
    FAIL "install" "install.sh failed (see ${LOG_FILE}); $(rollback_note)"
  fi
fi
fi # end of steps 1-4 for a git checkout (ARCHIVE_MODE=0)

# --- 5. Re-register the scheduled task ---
case "$(uname -s)" in
  Darwin)
    if [ -f "${HOME}/Library/LaunchAgents/com.ownmind.usage-scanner.plist" ]; then
      STEP "reschedule" "Reloading launchd agent"
      launchctl unload "${HOME}/Library/LaunchAgents/com.ownmind.usage-scanner.plist" 2>/dev/null || true
      if launchctl load "${HOME}/Library/LaunchAgents/com.ownmind.usage-scanner.plist" 2>>"${LOG_FILE}"; then
        OK "reschedule" "launchd reload complete"
      else
        STEP "reschedule" "launchd reload failed; upgrade itself complete (handle manually)"
      fi
    fi
    ;;
  Linux)
    if command -v systemctl >/dev/null 2>&1; then
      STEP "reschedule" "Reloading systemd user timer"
      systemctl --user daemon-reload 2>/dev/null || true
      systemctl --user restart ownmind-usage-scanner.timer 2>/dev/null && OK "reschedule" "systemd timer restarted" || true
    fi
    ;;
esac

# --- 6. Local verification + server round-trip + cleanup ---
if [ -x "${OWNMIND_DIR}/scripts/verify-upgrade.sh" ]; then
  STEP "verify_local" "Verifying local components"
  if bash "${OWNMIND_DIR}/scripts/verify-upgrade.sh" --local >>"${LOG_FILE}" 2>&1; then
    OK "verify_local" "Local components present"
  else
    # NOTE: the .ps1 side stopped rolling back here in v1.17.66 ("verify is a post-hoc health
    # check, it does not gate the upgrade") but this side still does. Left as-is rather than
    # changed silently — see the PR discussion; only the message is made truthful here.
    rollback
    FAIL "verify_local" "Local verification failed (missing files); $(rollback_note). See ${LOG_FILE}"
  fi

  STEP "verify_server" "Verifying server connectivity (write/read + iron rule)"
  if bash "${OWNMIND_DIR}/scripts/verify-upgrade.sh" --server >>"${LOG_FILE}" 2>&1; then
    OK "verify_server" "Server reachable"
  else
    STEP "verify_server" "Server verification failed (possible network blip); upgrade itself complete. See ${LOG_FILE}"
  fi

  STEP "cleanup" "Cleaning up test data"
  bash "${OWNMIND_DIR}/scripts/verify-upgrade.sh" --cleanup >>"${LOG_FILE}" 2>&1 \
    && OK "cleanup" "Test data cleaned" \
    || STEP "cleanup" "Cleanup failed (super_admin can clear __upgrade_test__ later)"
fi

# --- 7. Tell the server we finished upgrading → proactively dismiss upgrade_reminder broadcasts ---
# v1.17.18: moved dismiss from the AI skill into the script (IR-027 "only logic works").
# Previously this relied on the AI calling /api/broadcast/dismiss after seeing OK:done:*;
# when missed, the broadcast never dismissed and the user kept seeing the upgrade prompt every session.
VERSION=$(node -p "require('${OWNMIND_DIR_WIN}/package.json').version" 2>/dev/null || echo "unknown")

if [ -n "${API_KEY}" ] && [ -n "${API_URL}" ] && [ "${VERSION}" != "unknown" ]; then
  STEP "dismiss" "Dismissing stale upgrade broadcasts"
  ACTIVE=$(ownmind_curl_auth "${API_KEY}" | curl -K - -sf --max-time 5 \
    -H "X-Ownmind-Version: ${VERSION}" \
    "${API_URL}/api/broadcast/active?tool=claude-code&client_version=${VERSION}" 2>/dev/null || echo "[]")
  IDS=$(echo "${ACTIVE}" | node -e '
    let buf = "";
    process.stdin.on("data", d => buf += d);
    process.stdin.on("end", () => {
      try {
        const arr = JSON.parse(buf || "[]");
        if (!Array.isArray(arr)) return;
        for (const b of arr) {
          if (b && b.type === "upgrade_reminder" && b.id) console.log(b.id);
        }
      } catch {}
    });
  ' 2>/dev/null)
  COUNT=0
  if [ -n "${IDS}" ]; then
    while IFS= read -r ID; do
      [ -z "$ID" ] && continue
      ownmind_curl_auth "${API_KEY}" | curl -K - -sf --max-time 3 -X POST \
        -H "Content-Type: application/json" \
        -d "{\"broadcast_id\":${ID},\"tool\":\"claude-code\"}" \
        "${API_URL}/api/broadcast/dismiss" >/dev/null 2>&1 \
        && COUNT=$((COUNT + 1))
    done <<< "${IDS}"
  fi
  OK "dismiss" "Upgrade broadcasts dismissed (${COUNT})"
fi

# v1.17.70: at the tail of a successful upgrade, sweep ~/.ownmind.bak.<ts>/ older than N days
# (IR-027 logic gating). Default 7 days; override with the OWNMIND_BACKUP_RETENTION_DAYS env var.
# Safety: if the sweep fails (permissions / disk), it does not affect the upgrade result.
# Design choice: single sweep, no pre-count via wc (avoids count-vs-delete race + filename
# special-char noise from wc).
RETENTION_DAYS="${OWNMIND_BACKUP_RETENTION_DAYS:-7}"
STEP "sweep" "Sweeping backups older than ${RETENTION_DAYS} days (if any)"
# Also the directories bootstrap set aside as broken (.ownmind.broken.<ts>) and the release an
# archive update replaced (.ownmind.prev); the helper unlinks runtime/current before deleting.
# The find below is for a release that does not have the helper yet.
SWEEP_HELPER="${OWNMIND_DIR}/scripts/install-helpers/sweep-old-trees.sh"
if [ -f "${SWEEP_HELPER}" ]; then
  # shellcheck source=./install-helpers/sweep-old-trees.sh
  . "${SWEEP_HELPER}"
  ownmind_sweep_old_trees "${HOME}" "${RETENTION_DAYS}"
else
  find "${HOME}" -maxdepth 1 -type d -name '.ownmind.bak.*' -mtime +"${RETENTION_DAYS}" -exec rm -rf {} + 2>/dev/null || true
fi
OK "sweep" "Old backup sweep complete"

# Bug report #35: this used to say "Upgrade complete" whatever step 4 had found. The self-check
# runs first because FAIL exits; it is what tells the server which parts are missing.
if [ "${INSTALL_INCOMPLETE}" = "1" ]; then
  node "${OWNMIND_DIR}/scripts/install-helpers/self-check.cjs" --trigger=post_upgrade || true
  echo "FIX:retry_upgrade:bash ~/.ownmind/scripts/bootstrap.sh"
  FAIL "install_incomplete" "Version ${VERSION} is in place, but some parts are missing or out of date (named in ${LOG_FILE}). Run the upgrade again"
fi

if [ "${ARCHIVE_MODE}" = "1" ] && [ "${ARCHIVE_SWAPPED}" != "1" ]; then
  OK "done" "Upgrade complete -> version ${VERSION} (already the server's release; nothing replaced)"
else
  OK "done" "Upgrade complete -> version ${VERSION}. Backup kept at ${BACKUP_DIR} (auto-swept after ${RETENTION_DAYS} days)"
fi

# v1.17.86 — upgrade_complete beacon (IR-038 observability backfill).
# Earlier than self-check, with a small payload that can't stall — the server at least sees
# "this user finished upgrading, version X".
# Scenario: Bob / Dana reached 1.17.84 but install_check_logs had no post_install row
# (collector_heartbeat confirmed the upgrade landed). Possible cause: self-check ran, upload
# failed and spooled for the next drain, but the user quit Claude Code right after the
# upgrade — so the next drain never happened. upgrade_complete sends earlier + simple
# fail-fast 5s timeout + spool fallback, sidestepping that race.
send_upgrade_complete_beacon() {
  local version="$1"
  # v1.26.88 — to_win_path, or node.exe never finds it under Git Bash and this beacon
  # silently returns empty credentials on every Windows machine. Bug report #15.
  local claude_settings
  claude_settings="$(to_win_path "$HOME/.claude/settings.json")"
  [ -f "$HOME/.claude/settings.json" ] || return
  local api_key api_url
  api_key=$(node -p "try { require('$claude_settings').mcpServers.ownmind.env.OWNMIND_API_KEY } catch { '' }" 2>>"${LOG_FILE:-/dev/null}")
  api_url=$(node -p "try { require('$claude_settings').mcpServers.ownmind.env.OWNMIND_API_URL } catch { '' }" 2>>"${LOG_FILE:-/dev/null}")
  [ -n "$api_key" ] && [ -n "$api_url" ] || return
  local ts machine platform body
  ts="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
  machine="$(hostname 2>/dev/null || echo unknown)"
  case "$OSTYPE" in
    darwin*) platform='darwin' ;;
    linux*) platform='linux' ;;
    msys*|cygwin*|win32*) platform='win32' ;;
    *) platform="$OSTYPE" ;;
  esac
  body=$(printf '{"ts":"%s","trigger":"upgrade_complete","client_version":"%s","platform":"%s","machine":"%s"}' \
    "$ts" "$version" "$platform" "$machine")
  if ownmind_curl_auth "$api_key" | curl -K - -fsS -m 5 -X POST \
    -H "Content-Type: application/json" \
    -d "$body" \
    "${api_url%/}/api/debug/install-check" >/dev/null 2>&1; then
    return
  fi
  # spool fallback (same pattern as v1.17.80)
  local spool_dir="${HOME}/.ownmind/logs"
  mkdir -p "$spool_dir" 2>/dev/null || return
  printf '%s\n' "$body" >> "${spool_dir}/.upload-spool.jsonl" 2>/dev/null || true
}
send_upgrade_complete_beacon "${VERSION}"

# v1.17.63: after upgrade, run self-check to capture the current local state, write the log,
# and upload. Any failure does NOT block the upgrade message.
SELF_CHECK_SCRIPT="${OWNMIND_DIR}/scripts/install-helpers/self-check.cjs"
if [ -f "${SELF_CHECK_SCRIPT}" ]; then
  node "${SELF_CHECK_SCRIPT}" --trigger=post_upgrade || true
fi

exit 0
