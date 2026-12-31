#!/bin/bash
# OwnMind sync update script — light sync only
#
# ⚠️ This script only syncs skills / hooks / settings — it is NOT a full upgrade flow.
#    For OwnMind version upgrades, run:
#       bash ~/.ownmind/scripts/bootstrap.sh
#    bootstrap automatically detects install / upgrade / repair and dispatches.
#
# Use case: after `git pull` or at the tail of install.sh, syncs files in ~/.ownmind/
# into each tool's directory.
# v1.17.81 added an observability pipeline (IR-038): update_started beacon + report-error,
# matching install / upgrade.

# The API key reaches curl on its standard input (`curl -K -`), never on its command line:
# on a Mac or Linux machine `ps` shows every account each process's command line, while a
# process's input is visible to its owner only. Quotes and backslashes are escaped for
# curl's config syntax by sed, which also gets the key on its input; bash's own
# ${var//…} replacement treats backslashes differently from one bash version to the next.
ownmind_curl_auth() {
  printf 'header = "Authorization: Bearer %s"\n' "$(printf '%s' "$1" | sed 's/[\\"]/\\&/g')"
}

OWNMIND_DIR="$HOME/.ownmind"
# A machine with no Node of its own runs the private one in runtime/current; no other PATH has it.
if [ -d "$OWNMIND_DIR/runtime/current/bin" ]; then PATH="$OWNMIND_DIR/runtime/current/bin:$PATH"; export PATH; fi

# v1.17.81 — load report-error helper.
if [ -f "$OWNMIND_DIR/scripts/install-helpers/report-error.sh" ]; then
  # shellcheck disable=SC1090
  . "$OWNMIND_DIR/scripts/install-helpers/report-error.sh"
else
  report_error() { :; }
fi

# v1.26.88 — Windows path normalization. Under Git Bash a POSIX path interpolated into
# `node -e` / `node -p` source reaches node.exe unconverted and resolves against the drive
# root. See install.sh and path-helpers.sh; bug report #15 (2026-08-06).
if [ -f "$OWNMIND_DIR/scripts/install-helpers/path-helpers.sh" ]; then
  # shellcheck disable=SC1091
  . "$OWNMIND_DIR/scripts/install-helpers/path-helpers.sh"
else
  to_win_path() { echo "$1"; }
fi
OWNMIND_DIR_WIN="$(to_win_path "$OWNMIND_DIR")"

# The log directory has to exist before anything below redirects into it. A failed `2>>`
# makes the command itself fail, which would turn "no log directory" into "the beacon
# never sends" — the same class of silent breakage this release is about. Created again
# further down for the same reason; both are idempotent.
mkdir -p "${HOME}/.ownmind/logs" 2>/dev/null || true

# v1.17.81 — update_started beacon (fire-and-forget + spool fallback).
send_update_beacon() {
  local trigger="$1"
  local claude_settings
  claude_settings="$(to_win_path "$HOME/.claude/settings.json")"
  [ -f "$HOME/.claude/settings.json" ] || return
  local api_key api_url
  api_key=$(node -p "try { require('$claude_settings').mcpServers.ownmind.env.OWNMIND_API_KEY } catch { '' }" 2>>"${HOME}/.ownmind/logs/update-err.log")
  api_url=$(node -p "try { require('$claude_settings').mcpServers.ownmind.env.OWNMIND_API_URL } catch { '' }" 2>>"${HOME}/.ownmind/logs/update-err.log")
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
  body=$(printf '{"ts":"%s","trigger":"%s","client_version":"update-script","platform":"%s","machine":"%s"}' \
    "$ts" "$trigger" "$platform" "$machine")
  if ownmind_curl_auth "$api_key" | curl -K - -fsS -m 5 -X POST \
    -H "Content-Type: application/json" \
    -d "$body" \
    "${api_url%/}/api/debug/install-check" >/dev/null 2>&1; then
    return
  fi
  # spool fallback (same as v1.17.80)
  local spool_dir="${HOME}/.ownmind/logs"
  mkdir -p "$spool_dir" 2>/dev/null || return
  printf '%s\n' "$body" >> "${spool_dir}/.upload-spool.jsonl" 2>/dev/null || true
}
# install.sh runs this script near its end and reports for itself; see OWNMIND_SYNC_FROM_INSTALLER there.
[ "${OWNMIND_SYNC_FROM_INSTALLER:-}" = 1 ] || send_update_beacon 'update_started'

echo "OwnMind sync (light path)"
echo "─────────────────────────────────────────────"

# --- 0. Root-level dependencies ---
# install.sh and interactive-upgrade.sh only run `npm install` inside ~/.ownmind/mcp/,
# so these explicit installs are the only path by which a root dependency reaches a
# user machine.
#
# v1.26.41: the guard used to be "does node_modules/<pkg> exist?", which meant a
# package was never touched again once present, so js-yaml stayed at 4.1.1 on
# machines carrying CVE-2026-59869. The install command was never the problem:
# `npm install js-yaml@^4.1.1` re-resolves and installs 4.3.0 even against a lock
# pinning 4.1.1. The guard simply never let it run. Gate on the installed version
# instead, so raising a floor here actually pushes the upgrade out.
#
# Anything unreadable counts as "below the floor" and triggers a reinstall: a
# missing helper, a missing node, a corrupt manifest. The cost is a redundant
# idempotent install; the cost of guessing the other way is a patch that never
# arrives. node's own diagnostics go to the update log rather than /dev/null so a
# permanently broken node leaves a trace instead of silently reinstalling forever.
#
# The log directory is created here rather than assumed. send_update_beacon above
# only creates it on its spool fallback, so on a machine whose beacon succeeds it
# may not exist — and a failed `2>>` redirect would make this function report
# "needs install" on every single sync. The npm install redirects below have
# depended on the same directory since v1.18.5.
mkdir -p "${HOME}/.ownmind/logs" 2>/dev/null || true

needs_root_dep() {
  ! node "$OWNMIND_DIR/scripts/install-helpers/dep-floor-cli.mjs" "$OWNMIND_DIR" "$1" "$2" \
    >/dev/null 2>>"${HOME}/.ownmind/logs/update-err.log"
}

# v1.18.5: conditional-sync-cli.js needs js-yaml. Without it the module fails to load
# with ERR_MODULE_NOT_FOUND, the SessionStart hook silently fails, and the big skill
# (~/.claude/skills/ownmind-iron-rules/) stops updating.
# Floor 4.3.3 — four advisories: CVE-2026-59869 / GHSA-52cp-r559-cp3m
# (quadratic CPU via YAML merge-key chains), its 4.3.1 follow-up hardening the same
# shape in `!!omap` duplicate-key detection, and CVE-2026-84375 / GHSA-2883-xcg3-v3hh,
# where the merge-key cap does not count empty mappings and so never stops the walk.
#
# None of those three is reachable: iron-rule-frontmatter.js loads with JSON_SCHEMA, which
# carries neither the merge nor the omap type. The fourth is: CVE-2026-162278 /
# GHSA-2xrw-5p2q-h55j, aliases repeated inside a sequence used as a mapping key, needs no
# type at all. A 39 KB rule cost 4.3.2 about 200 MB under JSON_SCHEMA, and rules include
# team standards written by other accounts.
#
# Keep this in step with package.json: dep-floor-guard turns red when this floor drops
# below the one package.json declares.
if needs_root_dep js-yaml 4.3.3; then
  echo "   📦 Installing / updating conditional-sync dependency: js-yaml..."
  (cd "$OWNMIND_DIR" && npm install js-yaml@4.3.3 --no-save --ignore-scripts --silent --no-audit --no-fund 2>>"${HOME}/.ownmind/logs/update-err.log") \
    && echo "   ✅ js-yaml ready" \
    || echo "   ⚠️ js-yaml install failed (see ~/.ownmind/logs/update-err.log); big skill sync will fall back to skip — other features unaffected"
fi

# v1.19.14: device-fingerprint needs node-machine-id. Uses OS-level machine identifiers
# for a stable "same machine" identifier, replacing the v3 "hostname + MAC" design that
# was unstable under Docker / VPN.
if needs_root_dep node-machine-id 1.1.12; then
  echo "   📦 Installing / updating bug-report-tool dependency: node-machine-id..."
  (cd "$OWNMIND_DIR" && npm install node-machine-id@1.1.12 --no-save --ignore-scripts --silent --no-audit --no-fund 2>>"${HOME}/.ownmind/logs/update-err.log") \
    && echo "   ✅ node-machine-id ready" \
    || echo "   ⚠️ node-machine-id install failed; ownmind_report_bug will use a fallback fingerprint (less stable, still functional)"
fi

# --- 1. Sync Claude Code skills ---
if [ -d "$HOME/.claude" ]; then
  mkdir -p "$HOME/.claude/skills/ownmind-memory"
  cp "$OWNMIND_DIR/skills/ownmind-memory.md" "$HOME/.claude/skills/ownmind-memory/SKILL.md"
  # v1.17.0 P7: upgrade skill
  if [ -f "$OWNMIND_DIR/skills/ownmind-upgrade.md" ]; then
    mkdir -p "$HOME/.claude/skills/ownmind-upgrade"
    cp "$OWNMIND_DIR/skills/ownmind-upgrade.md" "$HOME/.claude/skills/ownmind-upgrade/SKILL.md"
  fi
  # v1.33.0: the monthly memory consolidation rules
  if [ -f "$OWNMIND_DIR/skills/ownmind-consolidate.md" ]; then
    mkdir -p "$HOME/.claude/skills/ownmind-consolidate"
    cp "$OWNMIND_DIR/skills/ownmind-consolidate.md" "$HOME/.claude/skills/ownmind-consolidate/SKILL.md"
  fi
  echo "[ OK ] Skills synced (ownmind-memory + ownmind-upgrade + ownmind-consolidate)"
fi

# --- 1b. Sync upgrade rules to other AI tools (skip ones that aren't installed) ---
UPGRADE_SNIPPET="$OWNMIND_DIR/skills/ownmind-upgrade-agents-snippet.md"
if [ -f "$UPGRADE_SNIPPET" ]; then
  RULE_WRITTEN=0
  RULE_FAILED=""
  # Returns 0 written, 1 not installed, 2 failed. The strip used to end in `|| true`, so a
  # node that could not run left the previous block in place and the append below added a
  # second one — while the summary said synced either way. This is the same defect
  # v1.26.140 fixed in update.ps1; it is stated rather than assumed here too.
  append_rule() {
    local target_file="$1"
    [ -d "$(dirname "$target_file")" ] || return 1
    if [ -f "$target_file" ]; then
      node -e "
        const fs = require('fs');
        const p = process.argv[1];
        let c = fs.readFileSync(p, 'utf8');
        c = c.replace(/<!--\\s*ownmind-upgrade-rule\\s*-->[\\s\\S]*?<!--\\s*\\/ownmind-upgrade-rule\\s*-->\\n?/g, '');
        fs.writeFileSync(p, c);
      " "$(to_win_path "$target_file")" 2>>"${HOME}/.ownmind/logs/update-err.log" || return 2
    fi
    # `cat` is checked on its own. A group's status is its LAST command's, so a snippet that
    # exists but cannot be read would write an empty rule block between the markers and
    # return 0 — counted as written. `[ -f ]` above tests existence, not readability.
    local snippet_body
    snippet_body="$(cat "$UPGRADE_SNIPPET")" || return 2
    { echo ''; echo '<!-- ownmind-upgrade-rule -->'; printf '%s\n' "$snippet_body"; echo '<!-- /ownmind-upgrade-rule -->'; } >> "$target_file" || return 2
  }
  for rule_target in \
    "$HOME/.codex/AGENTS.md" \
    "$HOME/.cursor/rules/ownmind.md" \
    "$HOME/.antigravity/rules/ownmind.md" \
    "$HOME/.opencode/AGENTS.md" \
    "$HOME/.windsurf/rules/ownmind.md" \
    "$HOME/.gemini/GEMINI.md"; do
    append_rule "$rule_target"
    case $? in
      0) RULE_WRITTEN=$((RULE_WRITTEN + 1)) ;;
      2) RULE_FAILED="$RULE_FAILED $rule_target" ;;
    esac
  done
  if [ -n "$RULE_FAILED" ]; then
    echo "[WARN] Upgrade rules synced to $RULE_WRITTEN AI tool(s); failed:$RULE_FAILED"
    echo "       see ${HOME}/.ownmind/logs/update-err.log"
  else
    echo "[ OK ] Upgrade rules synced to $RULE_WRITTEN detected AI tool(s)"
  fi
fi

# --- 1c. Sync the OwnMind rules block into every AI tool's instruction file ---
#
# v1.26.141. Before this, CLAUDE.md got these rules once, from a heredoc in install.sh, and
# then never again: the installer skipped the file if the word "OwnMind" appeared anywhere in
# it. Every machine's copy froze on its install date. Measured 2026-08-11 — one machine was
# still carrying a four-line block superseded three times, and no update script touched the
# file at all.
#
# One node helper for all three platforms. The marker-block job was written twice before,
# once here and once in PowerShell, and the two drifted until v1.26.140 found the PowerShell
# copy throwing on an empty file while this one handled it.
RULES_BLOCK="$OWNMIND_DIR/configs/ownmind-rules-block.md"
RULES_SYNC="$OWNMIND_DIR/scripts/install-helpers/sync-rules-block.cjs"
if [ -f "$RULES_BLOCK" ] && [ -f "$RULES_SYNC" ]; then
  BLOCK_WRITTEN=0
  BLOCK_FAILED=""
  BLOCK_LEGACY=""
  sync_rules_block() {
    local target_file="$1"
    local legacy_flag="$2"
    local result
    # shellcheck disable=SC2086
    result="$(node "$(to_win_path "$RULES_SYNC")" \
      --target "$(to_win_path "$target_file")" \
      --marker ownmind-rules \
      --snippet "$(to_win_path "$RULES_BLOCK")" \
      $legacy_flag 2>>"${HOME}/.ownmind/logs/update-err.log")" || return 2
    case "$result" in
      # `repaired:` is a successful write that also had to remove a broken marker the file
      # had picked up. It was falling through to the catch-all and being reported as a
      # failure — a working upgrade printing a warning teaches people to ignore warnings.
      written:*|repaired:*) return 0 ;;
      legacy-kept:*) return 3 ;;
      skipped:*) return 1 ;;
      *) return 2 ;;
    esac
  }
  sync_rules_block "$HOME/.claude/CLAUDE.md" --legacy-claude
  case $? in
    0) BLOCK_WRITTEN=$((BLOCK_WRITTEN + 1)) ;;
    3) BLOCK_WRITTEN=$((BLOCK_WRITTEN + 1)); BLOCK_LEGACY="$HOME/.claude/CLAUDE.md" ;;
    2) BLOCK_FAILED="$BLOCK_FAILED $HOME/.claude/CLAUDE.md" ;;
  esac
  for block_target in \
    "$HOME/.codex/AGENTS.md" \
    "$HOME/.cursor/rules/ownmind.md" \
    "$HOME/.antigravity/rules/ownmind.md" \
    "$HOME/.opencode/AGENTS.md" \
    "$HOME/.windsurf/rules/ownmind.md" \
    "$HOME/.gemini/GEMINI.md"; do
    sync_rules_block "$block_target" ""
    case $? in
      0|3) BLOCK_WRITTEN=$((BLOCK_WRITTEN + 1)) ;;
      2) BLOCK_FAILED="$BLOCK_FAILED $block_target" ;;
    esac
  done
  if [ -n "$BLOCK_FAILED" ]; then
    echo "[WARN] OwnMind rules written to $BLOCK_WRITTEN file(s); failed:$BLOCK_FAILED"
    echo "       see ${HOME}/.ownmind/logs/update-err.log"
  else
    echo "[ OK ] OwnMind rules written to $BLOCK_WRITTEN AI instruction file(s)"
  fi
  if [ -n "$BLOCK_LEGACY" ]; then
    echo "[NOTE] $BLOCK_LEGACY still has an older OwnMind section that you edited by hand."
    echo "       It was left alone. Delete the '# OwnMind 個人記憶系統' section when convenient."
  fi
fi

# --- 2. Sync hook scripts + hooks/lib modules ---
if [ -d "$HOME/.claude" ]; then
  HOOK_DIR="$HOME/.claude/hooks"
  mkdir -p "$HOOK_DIR/lib"
  mkdir -p "$HOOK_DIR/locales"
  # v1.26.139: `.js` as well as `.sh`.
  #
  # Only the shell hooks were copied, so `$HOOK_DIR` kept whatever `.js` files an earlier
  # install had left there — frozen at that version. Measured on Windows 2026-08-10: after
  # updating to 1.26.137, `~/.claude/hooks/ownmind-session-start.js` was still the 1.26.132
  # copy, three versions and two bug fixes behind, while the sync printed "Hook scripts
  # synced".
  #
  # Nothing on a current install runs those copies — install.ps1 wires the Node hooks by their
  # `~/.ownmind/hooks/` path and install.sh wires the shell ones — so this is a stale file
  # rather than a live fault. They are refreshed rather than deleted precisely because that
  # cannot be said of every machine: an install old enough to have pointed a hook at
  # `~/.claude/hooks/*.js` would lose it, silently, on its next update. Copying costs a few
  # files; deleting risks breaking a machine nobody is looking at.
  for hook_file in "$OWNMIND_DIR/hooks/"*.sh "$OWNMIND_DIR/hooks/"*.js "$OWNMIND_DIR/hooks/"*.cjs; do
    if [ -f "$hook_file" ]; then
      cp "$hook_file" "$HOOK_DIR/"
      chmod +x "$HOOK_DIR/$(basename "$hook_file")"
    fi
  done
  # v1.17.0 P3: the SessionStart hook needs the render module under lib/.
  #
  # v1.26.139: the failure is reported rather than silenced. `2>/dev/null || true` here meant a
  # lib/ that could not be copied — a permissions problem, a full disk — left the hooks running
  # against whatever modules were already on disk, with the line above still printing "synced".
  if [ -d "$OWNMIND_DIR/hooks/lib" ]; then
    if ! cp "$OWNMIND_DIR/hooks/lib/"*.js "$HOOK_DIR/lib/"; then
      echo "[WARN] hooks/lib modules could not be synced — the hooks may run against older copies"
    fi
  fi
  # gate-message-i18n task 7: hooks/locales holds the gate/lint/compliance message
  # dictionaries (hooks/lib/i18n.js reads them at runtime). Same silent-failure risk as
  # hooks/lib above, so it gets the same loud warning rather than a swallowed error.
  if [ -d "$OWNMIND_DIR/hooks/locales" ]; then
    if ! cp "$OWNMIND_DIR/hooks/locales/"*.json "$HOOK_DIR/locales/"; then
      echo "[WARN] hooks/locales dictionaries could not be synced — hook messages may render in a stale language or fall back to English"
    fi
  fi
  echo "[ OK ] Hook scripts synced"
fi

# --- 2a2. Reinstall the git hook wrappers (v1.26.104), stripping CR (v1.26.96) ---
#
# This used to repair CRLF only, on the reasoning that "install.sh owns their content".
# That reasoning cost v1.26.104 its enforcement: the auto-update path is `git pull` →
# `npm install` → this script, and it never runs install.sh. `~/.ownmind` IS the checkout,
# so the pull instantly replaces the hook logic under `hooks/`, while `git-hooks/` still
# holds the copies made whenever install.sh last ran — which can be many versions ago.
#
# When a release moves work from one wrapper to another, that split leaves the user with
# the new half and not the old one, and nothing says so. Copying from the checkout on every
# update is what keeps the two halves the same age.
#
# CR is stripped in the same pass: `.gitattributes` governs checkout only, so a machine that
# already holds these files as CRLF is never rewritten by git — normalised comparison hides
# it from `status` and `pull` alike.
GIT_HOOK_DIR="$HOME/.ownmind/git-hooks"
if [ -d "$GIT_HOOK_DIR" ]; then
  repaired=0
  for gh_name in pre-commit post-commit commit-msg pre-merge-commit; do
    gh="$GIT_HOOK_DIR/$gh_name"
    gh_src="$OWNMIND_DIR/hooks/ownmind-git-$gh_name"
    # Only ever refresh a hook that is already installed: creating one here would enable
    # OwnMind's git hooks on a machine whose owner never asked install.sh for them.
    #
    # The exception is pre-merge-commit, added after these hooks shipped. Every existing
    # install has pre-commit and none has this one, so "refresh only" would leave every
    # machine already using OwnMind's git hooks with merges unchecked forever — the same
    # trap v1.26.104 fell into. It is created only where pre-commit already exists, so the
    # consent question is unchanged: this machine's owner did ask for OwnMind's git hooks.
    if [ ! -f "$gh" ]; then
      case "$gh_name" in
        pre-merge-commit) [ -f "$GIT_HOOK_DIR/pre-commit" ] || continue ;;
        *) continue ;;
      esac
    fi
    if [ -f "$gh_src" ]; then
      if ! tr -d '\015' < "$gh_src" | cmp -s - "$gh"; then
        tr -d '\015' < "$gh_src" > "$gh.tmp" && mv "$gh.tmp" "$gh" && chmod +x "$gh" \
          && repaired=$((repaired + 1))
        continue
      fi
    fi
    case "$(tr -cd '\015' < "$gh" | wc -c | tr -d ' ')" in
      0) ;;
      *) tr -d '\015' < "$gh" > "$gh.tmp" && mv "$gh.tmp" "$gh" && chmod +x "$gh" && repaired=$((repaired + 1)) ;;
    esac
  done
  [ "$repaired" -gt 0 ] && echo "[ OK ] Repaired CRLF in $repaired git hook(s)"

  # Pass-through hooks (v1.30.43). With core.hooksPath pointing here, any hook name with no
  # file in this directory was skipped in silence — Git LFS's pre-push among them. Same
  # consent rule as pre-merge-commit above: created only where OwnMind's pre-commit is
  # already installed, because that owner did ask for OwnMind's git hooks. Same list as
  # install.sh.
  PASSTHROUGH_SRC="$OWNMIND_DIR/hooks/ownmind-git-passthrough"
  if [ -f "$GIT_HOOK_DIR/pre-commit" ] && [ -f "$PASSTHROUGH_SRC" ]; then
    passthrough_written=0
    for pt_name in pre-push post-checkout post-merge; do
      pt="$GIT_HOOK_DIR/$pt_name"
      if [ -f "$pt" ] && tr -d '\015' < "$PASSTHROUGH_SRC" | cmp -s - "$pt"; then
        continue
      fi
      # Never overwrite a hook that is not OwnMind's: `git lfs install` puts its own pre-push
      # here when a global hooks path is set.
      if [ -f "$pt" ] && ! grep -q 'OWNMIND-PASSTHROUGH-HOOK' "$pt"; then
        continue
      fi
      tr -d '\015' < "$PASSTHROUGH_SRC" > "$pt.tmp" && mv "$pt.tmp" "$pt" && chmod +x "$pt" \
        && passthrough_written=$((passthrough_written + 1))
    done
    [ "$passthrough_written" -gt 0 ] && echo "[ OK ] Installed $passthrough_written pass-through git hook(s); repository hooks such as Git LFS pre-push run again"
  fi
fi

# --- 2a3. Set the global git hooks path once git works (issue #200) ---
#
# install.sh skips `core.hooksPath` on a machine where git is not usable (a Mac without the
# developer tools, a Linux box without git) and installs the hook files all the same. If the
# owner installs git later, nothing ever came back to set the path, so the checks before every
# commit (the leaked-credential one among them) never ran, and the owner had no way to notice.
#
# Pending means install.sh said so (.hooks-path-pending), or this is a release-archive install
# (.release) that has never been settled: every machine without git was installed that way
# before the pending file existed. .hooks-path-settled is written once the path is set here or
# found already set, and install.sh writes it whenever it sets the path itself; after that an
# empty global path is the owner's choice and is left alone.
# Only an unset global path is filled in: a path somebody set since is theirs, and is left alone.
# BEGIN late-hooks-path
HOOKS_PATH_PENDING="$GIT_HOOK_DIR/.hooks-path-pending"
HOOKS_PATH_SETTLED="$GIT_HOOK_DIR/.hooks-path-settled"
if [ -f "$GIT_HOOK_DIR/pre-commit" ] \
   && { [ -f "$HOOKS_PATH_PENDING" ] || { [ -f "$OWNMIND_DIR/.release" ] && [ ! -f "$HOOKS_PATH_SETTLED" ]; }; }; then
  OWNMIND_GIT_NOW_USABLE=0
  if [ -f "$OWNMIND_DIR/scripts/install-helpers/preflight.sh" ]; then
    # shellcheck source=/dev/null
    . "$OWNMIND_DIR/scripts/install-helpers/preflight.sh"
    ownmind_git_usable && OWNMIND_GIT_NOW_USABLE=1
  fi
  if [ "$OWNMIND_GIT_NOW_USABLE" = 1 ]; then
    if [ -z "$(git config --global --get core.hooksPath 2>/dev/null || true)" ]; then
      if git config --global core.hooksPath "$GIT_HOOK_DIR"; then
        echo "[ OK ] git is usable now; set git global hooks path: $GIT_HOOK_DIR"
        rm -f "$HOOKS_PATH_PENDING"
        : > "$HOOKS_PATH_SETTLED" 2>/dev/null || true
      else
        echo "[WARN] could not set git global hooks path to $GIT_HOOK_DIR"
      fi
    else
      rm -f "$HOOKS_PATH_PENDING"
      : > "$HOOKS_PATH_SETTLED" 2>/dev/null || true
    fi
  fi
fi
# END late-hooks-path

# --- 2b. Sync usage scanner (needs shared/ module; kept under $OWNMIND_DIR for execution) ---
# P6 launchd / systemd invokes $OWNMIND_DIR/hooks/ownmind-usage-scanner.js.
if [ -f "$OWNMIND_DIR/hooks/ownmind-usage-scanner.js" ]; then
  chmod +x "$OWNMIND_DIR/hooks/ownmind-usage-scanner.js"
  echo "[ OK ] Usage scanner ready"
fi

# --- 2c. Repair the scanner's schedule if it has died (v1.26.79) ---
# Syncing the scanner file says nothing about whether anything still runs it. member-5's
# machine had a current scanner on disk and no live schedule for three weeks.
#
# The exit code is deliberately not propagated. The update itself succeeded — files are
# synced — and failing the whole run would mislead mcp/index.js into logging update_failed
# and retrying. A failed repair is not swallowed either: the helper reports it to the
# server, so it lands on the error-report page instead of a terminal nobody is watching.
ENSURE_SCHEDULE="$OWNMIND_DIR/scripts/install-helpers/ensure-scanner-schedule.sh"
if [ -f "$ENSURE_SCHEDULE" ]; then
  # Captured rather than let through, so the helper's machine-readable line does not land
  # at column 0 in the middle of this script's own output.
  if SCHEDULE_RESULT="$(bash "$ENSURE_SCHEDULE" 2>&1)"; then
    echo "   Usage scanner schedule: $SCHEDULE_RESULT"
  else
    echo "   [ WARN ] $SCHEDULE_RESULT"
    echo "   [ WARN ] scanner schedule is not running and could not be repaired; reported to server"
  fi
fi

# --- 3. Ensure Claude Code settings.json has every hook entry ---
CLAUDE_SETTINGS="$HOME/.claude/settings.json"
CLAUDE_SETTINGS_WIN="$(to_win_path "$CLAUDE_SETTINGS")"
ERR_LOG="$HOME/.ownmind/logs/update-errors.log"
mkdir -p "$(dirname "$ERR_LOG")"

# --- 3.0b Ensure the MCP server is registered where Claude Code launches it ---
#
# v1.26.112 — this has to be in the updater, not only in install.sh.
#
# Nobody re-runs the installer. The auto-update path is `git pull` → `npm install` →
# `update.sh`, so a fix that lives only in install.sh reaches new users and nobody else —
# the exact trap v1.26.104 fell into with the git-hook wrappers. Every existing machine has
# `mcpServers.ownmind` in `~/.claude/settings.json` and nothing in `~/.claude.json`, which
# is the file Claude Code actually launches MCP servers from, so the `ownmind_*` tools do
# not exist in their sessions. Shipping the install-only fix would have let this release
# claim the repair while leaving every installed user exactly as broken as before.
#
# The credentials come from whatever the machine already has, via the shared resolver, so
# this neither invents nor moves a key — a machine with no credentials is left alone.
REGISTER_MCP="$OWNMIND_DIR/scripts/install-helpers/register-mcp.cjs"
if [ -f "$REGISTER_MCP" ]; then
  MCP_REG_OUT=$(node "$(to_win_path "$OWNMIND_DIR/scripts/install-helpers/register-mcp-cli.cjs")" --upgrade "$(to_win_path "$HOME")" 2>>"$ERR_LOG")
  case "$MCP_REG_OUT" in
    *VERIFIED*) echo "   MCP 已註冊到 ~/.claude.json（Claude Code 從這裡啟動它，重開 session 後生效）" ;;
    *ALREADY*)    : ;;
    *NOCREDS*|*NOENTRY*) : ;;
    *) echo "   [WARN] MCP 無法註冊到 ~/.claude.json，ownmind_* 工具在 Claude Code 裡不會出現" ;;
  esac
fi
# --- 3.3a Drop the WorktreeCreate hook older versions registered ---
# SessionStart lives in ensure-session-hook.cjs (3.4) and PreToolUse in
# ensure-pretooluse-hooks.cjs (3.3b); what used to be here besides those was a WorktreeCreate
# registration that broke EnterWorktree in every repo on the machine. Upgrades are the whole
# population affected, so the removal has to run here and not only on a fresh install — see
# remove-worktree-hook.cjs.
REMOVE_WORKTREE_HOOK="$OWNMIND_DIR/scripts/install-helpers/remove-worktree-hook.cjs"
if [ -f "$REMOVE_WORKTREE_HOOK" ] && [ -f "$CLAUDE_SETTINGS" ]; then
  if worktree_result=$(node "$(to_win_path "$REMOVE_WORKTREE_HOOK")" "$CLAUDE_SETTINGS_WIN" 2>>"$ERR_LOG"); then
    [ -n "$worktree_result" ] && echo "   $worktree_result"
  fi
fi
rm -f "$HOME/.claude/hooks/ownmind-worktree-setup.sh"

# A machine whose Node is the private runtime: .node-path names the node in runtime/current. The
# four hook helpers below then write that absolute node into the hook commands, as install.sh
# does with OWNMIND_PRIVATE_NODE; without it a hook entry they add would be a bare `node` that a
# machine with no node on PATH cannot start.
UPDATE_NODE_BIN=""
if [ -f "$OWNMIND_DIR/.node-path" ]; then
  update_node_path=$(head -n 1 "$OWNMIND_DIR/.node-path" 2>/dev/null | tr -d '\r')
  case "$update_node_path" in "$OWNMIND_DIR/runtime/"*) UPDATE_NODE_BIN="$update_node_path" ;; esac
fi

# --- 3.3b PreToolUse iron-rule hooks (v1.26.105, delegated to the shared implementation) ---
ENSURE_PRE_HOOK="$OWNMIND_DIR/scripts/install-helpers/ensure-pretooluse-hooks.cjs"
if [ -f "$ENSURE_PRE_HOOK" ]; then
  # v1.30.15 — no --bash; the helper decides by platform. Measured on TANK (Windows 10, no
  # WSL): this line rewrote a working `node …ownmind-iron-rule-check.js` into
  # `bash ~/.claude/hooks/ownmind-iron-rule-check.sh`, which is the WSL launcher there and
  # fails with a relay error on every tool call. A sync turned the iron-rule gate off, said
  # "repaired", and nothing afterwards disagreed. See buildPreCmd in
  # ensure-pretooluse-hooks.cjs for why the branch is there and not here.
  if pre_hook_result=$(node "$ENSURE_PRE_HOOK" "$CLAUDE_SETTINGS" --ownmind-dir "$OWNMIND_DIR" ${UPDATE_NODE_BIN:+--node-bin "$UPDATE_NODE_BIN"} 2>&1); then
    echo "   PreToolUse iron-rule hook: $pre_hook_result"
  else
    echo "   [FAIL] PreToolUse iron-rule hook: $pre_hook_result"
  fi
fi

# --- 3.4 SessionStart hook (v1.26.86, delegated to the shared implementation) ---
ENSURE_HOOK="$OWNMIND_DIR/scripts/install-helpers/ensure-session-hook.cjs"
if [ -f "$ENSURE_HOOK" ]; then
  if hook_result=$(node "$ENSURE_HOOK" --ownmind-dir "$OWNMIND_DIR" ${UPDATE_NODE_BIN:+--node-bin "$UPDATE_NODE_BIN"} 2>&1); then
    echo "   SessionStart hook: $hook_result"
  else
    echo "   [FAIL] SessionStart hook: $hook_result"
  fi
fi

# --- 3.4a OwnMind monitor mod (v1.30.45, shared implementation) ---
# Runs on every update, so machines installed before v1.30.45 get the mod on their next
# auto-update, and a moved or hand-installed copy is replaced. See ensure-monitor-mod.cjs.
ENSURE_MOD="$OWNMIND_DIR/scripts/install-helpers/ensure-monitor-mod.cjs"
if [ -f "$ENSURE_MOD" ]; then
  if mod_result=$(node "$ENSURE_MOD" --ownmind-dir "$OWNMIND_DIR" 2>&1); then
    echo "   OwnMind mods: $mod_result"
  else
    echo "   [FAIL] OwnMind mods: $mod_result"
  fi
fi

# --- 3.4b Background credentials (v1.26.87, delegated to the shared implementation) ---
# The key can be valid, the MCP can be uploading, and every scheduled run can still be
# blind — launchd / Task Scheduler do not inherit a shell's environment.
ENSURE_KEY_FILE="$OWNMIND_DIR/scripts/install-helpers/ensure-key-file.cjs"
if [ -f "$ENSURE_KEY_FILE" ]; then
  if key_result=$(node "$ENSURE_KEY_FILE" --ownmind-dir "$OWNMIND_DIR" 2>&1); then
    echo "   Background credentials: $key_result"
  else
    echo "   [FAIL] Background credentials: $key_result"
  fi
fi

# --- 3.5 v1.18.3 fix: existing v1.17.96 users were missing the reply-lint Stop hook on upgrade ---
# install.sh originally ran add-stop-hook, but update.sh didn't. Users upgrading v1.17.95 →
# v1.17.96 (Vin's machine included) never had Stop hook registered — reply-lint never caught
# IR-036/037. Idempotent: the helper skips when already present.
ADD_STOP_HOOK_HELPER="$OWNMIND_DIR/scripts/install-helpers/add-stop-hook.cjs"
if [ -f "$ADD_STOP_HOOK_HELPER" ] && [ -f "$CLAUDE_SETTINGS" ]; then
  STOP_RESULT=$(node "$ADD_STOP_HOOK_HELPER" "$CLAUDE_SETTINGS" --ownmind-dir "$OWNMIND_DIR" ${UPDATE_NODE_BIN:+--node-bin "$UPDATE_NODE_BIN"} 2>&1)
  echo "   Stop reply-lint hook: $STOP_RESULT"
fi

# Same idea — backfill the PostToolUse banner hook (v1.17.71) so it's never missed either.
ADD_POST_HOOK_HELPER="$OWNMIND_DIR/scripts/install-helpers/add-post-tool-use-hook.cjs"
if [ -f "$ADD_POST_HOOK_HELPER" ] && [ -f "$CLAUDE_SETTINGS" ]; then
  POST_RESULT=$(node "$ADD_POST_HOOK_HELPER" "$CLAUDE_SETTINGS" --ownmind-dir "$OWNMIND_DIR" ${UPDATE_NODE_BIN:+--node-bin "$UPDATE_NODE_BIN"} 2>&1)
  echo "   PostToolUse banner hook: $POST_RESULT"
fi

# --- 4. Gemini CLI hooks ---
if [ -d "$HOME/.gemini" ]; then
  GEMINI_SETTINGS="$HOME/.gemini/settings.json"
  GEMINI_SETTINGS_WIN="$(to_win_path "$GEMINI_SETTINGS")"
  node -e "
    const fs = require('fs');
    const { loadOrSkip } = require('$OWNMIND_DIR_WIN/scripts/install-helpers/load-settings-safe.cjs');
    const path = '$GEMINI_SETTINGS_WIN';
    const s = loadOrSkip(path, {});
    if (!s.hooks) s.hooks = {};
    if (!s.hooks.SessionStart) s.hooks.SessionStart = [];
    const exists = s.hooks.SessionStart.some(h =>
      (h.command || '').includes('ownmind') ||
      (h.hooks && h.hooks.some(hh => (hh.command || '').includes('ownmind')))
    );
    if (!exists) {
      s.hooks.SessionStart.push({
        type: 'command',
        command: 'bash ~/.claude/hooks/ownmind-session-start.sh'
      });
      const tmp = path + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
      fs.renameSync(tmp, path);
      console.log('   ✅ Gemini CLI SessionStart hook added');
    }
  " 2>>"$ERR_LOG"
fi

# --- 5. GitHub Copilot hooks ---
if [ -d "$HOME/.github" ] || command -v gh &>/dev/null; then
  GH_HOOKS_DIR="$HOME/.github/hooks"
  GH_HOOKS_FILE="$GH_HOOKS_DIR/hooks.json"
  GH_HOOKS_FILE_WIN="$(to_win_path "$GH_HOOKS_FILE")"
  mkdir -p "$GH_HOOKS_DIR"
  node -e "
    const fs = require('fs');
    const { loadOrSkip } = require('$OWNMIND_DIR_WIN/scripts/install-helpers/load-settings-safe.cjs');
    const path = '$GH_HOOKS_FILE_WIN';
    const s = loadOrSkip(path, { version: 1, hooks: {} });
    if (!s.hooks) s.hooks = {};
    if (!s.hooks.sessionStart) s.hooks.sessionStart = [];
    const exists = s.hooks.sessionStart.some(h => (h.command || '').includes('ownmind'));
    if (!exists) {
      s.hooks.sessionStart.push({ command: 'bash ~/.claude/hooks/ownmind-session-start.sh' });
      const tmp = path + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
      fs.renameSync(tmp, path);
      console.log('   ✅ GitHub Copilot sessionStart hook added');
    }
  " 2>>"$ERR_LOG"
fi

# --- 6. Cursor hooks ---
if [ -d "$HOME/.cursor" ]; then
  CURSOR_HOOKS="$HOME/.cursor/hooks.json"
  CURSOR_HOOKS_WIN="$(to_win_path "$CURSOR_HOOKS")"
  node -e "
    const fs = require('fs');
    const { loadOrSkip } = require('$OWNMIND_DIR_WIN/scripts/install-helpers/load-settings-safe.cjs');
    const path = '$CURSOR_HOOKS_WIN';
    const s = loadOrSkip(path, { version: 1, hooks: {} });
    if (!s.hooks) s.hooks = {};
    if (!s.hooks['session-start']) s.hooks['session-start'] = [];
    const exists = s.hooks['session-start'].some(h => (h.command || '').includes('ownmind'));
    if (!exists) {
      s.hooks['session-start'].push({ command: 'bash ~/.claude/hooks/ownmind-session-start.sh' });
      const tmp = path + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
      fs.renameSync(tmp, path);
      console.log('   ✅ Cursor session-start hook added');
    }
  " 2>>"$ERR_LOG"
fi

# --- 6c. Point this machine at the server's current address (2026-09-14) ---
# The memories moved hosts. The old address still answers only because a proxy in front of
# it forwards to the new one, and that proxy is one line in one nginx file holding up
# everybody. Nothing on the server can reach into a laptop, so the switch happens here,
# in the update that already runs unattended. It rewrites one known address and leaves a
# self-hosted one alone.
MIGRATE_URL="$OWNMIND_DIR/scripts/install-helpers/migrate-api-url.cjs"
if [ -f "$MIGRATE_URL" ]; then
  node "$MIGRATE_URL" 2>>"${HOME}/.ownmind/logs/update-err.log" || true
fi

# --- 6d. Config files holding the API key: owner-only (v1.30.44) ---
# Every save above goes through a fresh temporary file, which takes the umask (normally
# readable by every account on the machine). This takes group and other access away from
# each file that holds the key; permissions only, never content. Does nothing on Windows.
SECURE_KEYS="$OWNMIND_DIR/scripts/install-helpers/secure-key-files.cjs"
if [ -f "$SECURE_KEYS" ]; then
  node "$SECURE_KEYS" >>"${HOME}/.ownmind/logs/update-err.log" 2>&1 || true
fi

# --- 7. Have the machine report its own health (v1.26.81, moved to the tail in v1.26.105) ---
# The self-check has only ever run during install and manual upgrade. member-5's last full
# report is dated 2026-05-29; his machine auto-updated daily for two months afterwards and
# told us nothing, while his scanner sat dead. The report he did send in May already
# contained the answer to the question that took a week to work out
# (`bash_resolution.selected === 'WSL_RELAY'`).
#
# It runs LAST, after every repair above. It used to sit in section 2d, ahead of all of
# them, so it reported the state this script was about to fix: one alert per machine, about
# a machine that is healthy by the time anybody reads it. install.sh has always run its
# artifact check at the tail for exactly this reason.
#
# `--quick` drops the one check that scans every local database. Fire-and-forget, in the
# background, never blocking the update.
SELF_CHECK="$OWNMIND_DIR/scripts/install-helpers/self-check.cjs"
# An installer that ran this script checks the machine itself, right after it.
if [ "${OWNMIND_SYNC_FROM_INSTALLER:-}" != 1 ] && [ -f "$SELF_CHECK" ]; then
  (node "$SELF_CHECK" --trigger=auto_update --quick >/dev/null 2>&1 &) || true
fi

# --- Mark that the SessionStart hook is installed (avoids repeated iron-rule-check upgrades) ---
touch "$HOME/.ownmind/.session-hook-installed"

echo "─────────────────────────────────────────────"
echo "OwnMind sync complete"
