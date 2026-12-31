#!/bin/bash
# OwnMind 一鍵安裝腳本
# 用法: curl -sL https://raw.githubusercontent.com/miou1107/ownmind/main/install.sh | bash -s -- YOUR_API_KEY YOUR_API_URL

# The API key reaches curl on its standard input (`curl -K -`), never on its command line:
# on a Mac or Linux machine `ps` shows every account each process's command line, while a
# process's input is visible to its owner only. Quotes and backslashes are escaped for
# curl's config syntax by sed, which also gets the key on its input; bash's own
# ${var//…} replacement treats backslashes differently from one bash version to the next.
ownmind_curl_auth() {
  printf 'header = "Authorization: Bearer %s"\n' "$(printf '%s' "$1" | sed 's/[\\"]/\\&/g')"
}

# The output grammar the AI reads (see scripts/bootstrap.sh):
#   ERROR:<code>:<message> then FIX:<code>:<command>   a stop the AI can repair and retry
#   ASK:<code>:<sentence>                              a stop only the person can resolve
#   NEXT:<kind>[:<detail>]                             what to do after a successful install
#
# ownmind_ask_line CODE "ASK:CODE:<English sentence>" prints the sentence in the person's own
# language when a node and the OwnMind checkout's install-messages.cjs exist, and the English
# literal otherwise. ownmind_say KEY "<English sentence>" does the same for a bare sentence.
# The English must equal hooks/locales/en.json (tests/install-messages.test.js checks that).
ownmind_messages_cli() {
  local helper="$HOME/.ownmind/scripts/install-helpers/install-messages.cjs" node_bin="${OWNMIND_NODE:-node}"
  [ -f "$helper" ] && command -v "$node_bin" >/dev/null 2>&1 || return 1
  "$node_bin" "$helper" "$@" 2>/dev/null
}
ownmind_ask_line() {
  local line
  if line=$(ownmind_messages_cli ask "$1") && [ -n "$line" ]; then printf '%s\n' "$line"; else printf '%s\n' "$2"; fi
}
ownmind_say() {
  local line
  if line=$(ownmind_messages_cli say "$1") && [ -n "$line" ]; then printf '%s\n' "$line"; else printf '%s\n' "$2"; fi
}

# The command that runs the installer again: the server's own install.sh, with the key left as
# <KEY> for the AI to fill in from the install message. $1 is an optional environment prefix for
# the bash side of the pipe.
ownmind_retry_cmd() {
  printf 'curl -fsSL %s/install.sh | %sbash -s -- <KEY> %s' "${API_URL:-<API_URL>}" "${1:-}" "${API_URL:-<API_URL>}"
}

# Prints the NEXT line and, when bootstrap asked for it (OWNMIND_NEXT_FILE), keeps a copy there so
# bootstrap can print it again as the very last line of its own run.
ownmind_emit_next() {
  echo "$1"
  if [ -n "${OWNMIND_NEXT_FILE:-}" ]; then printf '%s\n' "$1" > "$OWNMIND_NEXT_FILE" 2>/dev/null || true; fi
}

set -eE  # -E so the ERR trap below also fires inside shell functions

# The key may also arrive in OWNMIND_INSTALL_KEY with an empty first argument: that is how
# interactive-upgrade.sh re-runs this script without putting the key on a command line.
API_KEY="${1:-${OWNMIND_INSTALL_KEY:-}}"
API_URL="${2:-}"

if [ -z "$API_KEY" ]; then
  echo "ERROR:missing_args:API Key and API URL required"
  echo "FIX:rerun_with_args:curl -fsSL <API_URL>/install.sh | bash -s -- <KEY> <API_URL>"
  echo "Usage:   bash install.sh YOUR_API_KEY YOUR_API_URL"
  echo "Example: bash install.sh abc123 https://your-server.com/ownmind"
  exit 1
fi

if [ -z "$API_URL" ]; then
  echo "ERROR:missing_args:API URL required"
  echo "FIX:rerun_with_args:curl -fsSL <API_URL>/install.sh | bash -s -- <KEY> <API_URL>"
  echo "Usage:   bash install.sh YOUR_API_KEY YOUR_API_URL"
  echo "Example: bash install.sh abc123 https://your-server.com/ownmind"
  exit 1
fi

# Every node program below reads the key from here, never from its own program text or
# arguments: those are the process's command line, which any account can read with `ps`.
export OWNMIND_INSTALL_KEY="$API_KEY"

# When this run began. The watcher started at the end asks the server whether memory has loaded
# since this moment, so a load from before the install never counts as the install working.
OWNMIND_INSTALL_STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

echo "OwnMind installer"
echo "─────────────────────────────────────────────"

# --- v1.17.78 IR-038：install_started beacon（觀測管道補洞）---
# install.sh 中段任何 set -e 失敗都會直接 exit，end-of-file self-check 跑不到，
# admin 看不到 user 試過裝。送一個輕量 beacon 至少留紀錄。fire-and-forget。
send_install_beacon() {
  local trigger="$1"
  if [ -z "$API_URL" ] || [ -z "$API_KEY" ]; then return; fi
  local ts machine platform body
  ts="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
  machine="$(hostname 2>/dev/null || echo unknown)"
  case "$OSTYPE" in
    darwin*) platform='darwin' ;;
    linux*) platform='linux' ;;
    msys*|cygwin*|win32*) platform='win32' ;;
    *) platform="$OSTYPE" ;;
  esac
  body=$(printf '{"ts":"%s","trigger":"%s","client_version":"install-script","platform":"%s","machine":"%s"}' \
    "$ts" "$trigger" "$platform" "$machine")
  if ownmind_curl_auth "$API_KEY" | curl -K - -fsS -m 5 -X POST \
    -H "Content-Type: application/json" \
    -d "$body" \
    "${API_URL%/}/api/debug/install-check" >/dev/null 2>&1; then
    return
  fi
  # v1.17.80（vin-windows-test 第四輪）：POST 失敗 → spool 到 .upload-spool.jsonl
  # 下次 self-check retrySpool() 自動補傳，不再 fire-and-forget 丟資料。
  local spool_dir="${HOME}/.ownmind/logs"
  mkdir -p "$spool_dir" 2>/dev/null || return
  printf '%s\n' "$body" >> "${spool_dir}/.upload-spool.jsonl" 2>/dev/null || true
}
send_install_beacon 'install_started'

# v1.17.79 — 載入 report-error helper（IR-038 觀測管道）
# 注意：第一次安裝時 ~/.ownmind 還沒 clone 下來，helper 還不存在 — 後續 clone 後可用。
# 設一個本地 fallback 先擋著，clone 完才覆蓋。
report_error() { :; }
maybe_load_report_error() {
  local h="${HOME}/.ownmind/scripts/install-helpers/report-error.sh"
  if [ -f "$h" ]; then
    # shellcheck disable=SC1090
    . "$h"
  fi
}

# --- sqlite3 偵測（v1.17.14，Tier 2 scanner 需要）---
# Mac 預設內建 sqlite3，Linux 多半要 apt install。Windows（Git Bash）交由 install.ps1 處理。
if ! command -v sqlite3 >/dev/null 2>&1; then
  echo "[WARN] sqlite3 CLI not found (required by Tier 2 usage scanner: Cursor / Antigravity / OpenCode)"
  case "$OSTYPE" in
    linux*) echo "       Install: sudo apt install sqlite3 (Debian/Ubuntu) or sudo dnf install sqlite (Fedora/RHEL)" ;;
    darwin*) echo "       macOS usually ships sqlite3; install with: brew install sqlite" ;;
    msys*|cygwin*|win32*) echo "       Windows: install.ps1 installs via winget, or download from https://www.sqlite.org/download.html" ;;
  esac
  echo "       Skipping does not affect Claude Code / Codex usage; only Tier 2 session counts are unavailable"
fi

# --- 偵測作業系統 ---
IS_WINDOWS=false
if [[ "$OSTYPE" == "msys" || "$OSTYPE" == "cygwin" || "$OSTYPE" == "win32" ]]; then
  IS_WINDOWS=true
  echo "[INFO] Detected Windows environment (Git Bash)"
fi

# --- Node.js (>= v20; required by the scanner and the MCP server) ---
# macOS: a machine with no usable node gets a private Node in ~/.ownmind/runtime, downloaded
# by scripts/install-helpers/ensure-node-runtime.sh with no password and no dialog. That helper
# lives in the OwnMind checkout, which on a first install is cloned further down; in that case
# the step is deferred until the clone is there (NODE_STEP_PENDING).
# Linux and Windows keep the manual remedies below.
ownmind_node_usable() {
  local v
  v=$(node --version 2>/dev/null) || return 1
  v=${v#v}
  v=${v%%.*}
  case "$v" in ''|*[!0-9]*) return 1 ;; esac
  [ "$v" -ge 20 ]
}

NODE_HELPER="$HOME/.ownmind/scripts/install-helpers/ensure-node-runtime.sh"
NODE_STEP_PENDING=0
run_node_step() {
  # shellcheck disable=SC1090
  . "$NODE_HELPER"
  # grammar-allow: ownmind_ensure_node has already printed its own ERROR with FIX or ASK
  ownmind_ensure_node "$API_URL" "$API_KEY" || exit 1
  NODE_STEP_PENDING=0
}

case "$OSTYPE" in
  darwin*)
    if [ -f "$NODE_HELPER" ]; then
      run_node_step
    elif ownmind_node_usable || [ ! -d "$HOME/.ownmind" ]; then
      NODE_STEP_PENDING=1
    else
      echo "ERROR:node_missing:Node.js is missing or too old, and this OwnMind checkout is too old to install one. Running the installer again brings the checkout up to date and installs a private Node.js."
      echo "FIX:retry_install:$(ownmind_retry_cmd)"
      exit 1
    fi
    ;;
  *)
    if ! command -v node >/dev/null 2>&1; then
      echo "[WARN] Node.js not found (required by OwnMind)"
      case "$OSTYPE" in
        linux*)
          echo "ERROR:node_missing:Linux: install Node.js v20+ manually and re-run:"
          echo "        Debian/Ubuntu: sudo apt install nodejs npm"
          echo "        Fedora/RHEL:   sudo dnf install nodejs npm"
          echo "        Or via nvm (recommended for version flexibility): https://github.com/nvm-sh/nvm"
          ownmind_ask_line unsupported_os "ASK:unsupported_os:The installer only supports macOS and Windows for now, so it cannot install on this computer's system."
          exit 1
          ;;
        msys*|cygwin*|win32*)
          # grammar-allow: Git Bash is not a supported installer; the message names install.ps1 for the machine's owner
          echo "ERROR:wrong_installer:Windows: run install.ps1 instead (it auto-installs Node.js via winget)"
          exit 1
          ;;
        *)
          echo "ERROR:unknown_os:Unknown OS ($OSTYPE); install Node.js v20+ manually and retry"
          ownmind_ask_line unsupported_os "ASK:unsupported_os:The installer only supports macOS and Windows for now, so it cannot install on this computer's system."
          exit 1
          ;;
      esac
    fi
    # Node version check (>= v20, required by scanner / mcp)
    NODE_VER=$(node --version 2>/dev/null | sed 's/^v//')
    NODE_MAJOR=$(echo "$NODE_VER" | cut -d. -f1)
    if [ -n "$NODE_MAJOR" ] && [ "$NODE_MAJOR" -lt 20 ] 2>/dev/null; then
      echo "ERROR:node_too_old:Node.js too old (v$NODE_VER); OwnMind requires v20+. Upgrade and retry"
      ownmind_ask_line unsupported_os "ASK:unsupported_os:The installer only supports macOS and Windows for now, so it cannot install on this computer's system."
      exit 1
    fi
    ;;
esac

# --- 1. Clone MCP Server ---
OWNMIND_DIR="$HOME/.ownmind"

# safe_cp — 避免升級情境下 source == dest 時 macOS cp 報「identical」錯
# 用法：safe_cp SRC DEST_DIR_OR_FILE
safe_cp() {
  local src="$1"
  local dest="$2"
  local resolved
  if [ -d "$dest" ]; then
    resolved="$dest/$(basename "$src")"
  else
    resolved="$dest"
  fi
  [ -f "$src" ] || return 1
  if [ "$src" -ef "$resolved" ] 2>/dev/null; then
    return 0
  fi
  cp "$src" "$dest"
}
# v1.30.48: installs and re-installs land on the newest release tag on main, not main's tip,
# the same as every automatic update (scripts/install-helpers/update-to-release.mjs). The
# upgraders re-run this script after moving to the release; a plain `git pull` here used to
# carry them on to main's tip. A checkout too old to have the helper falls back to the pull
# once, and the helper takes over from its next update.
RELEASE_HELPER="scripts/install-helpers/update-to-release.mjs"
# An archive install (a .release file and no .git: unpacked by bootstrap.sh on a machine without
# git) is updated by shared/archive-update.js from the OwnMind server, never here. It is also
# what bootstrap.sh has just unpacked when it runs this script, so it is used as it is.
# A swap journal without .release counts too: an update stopped part-way is still an archive install.
if [ -d "$OWNMIND_DIR" ] && { [ -f "$OWNMIND_DIR/.release" ] || [ -f "$OWNMIND_DIR/.swap-journal.json" ]; } && [ ! -e "$OWNMIND_DIR/.git" ]; then
  echo "[INFO] Archive install $(head -n 1 "$OWNMIND_DIR/.release" 2>/dev/null | tr -d '[:space:]'); updates come from the OwnMind server"
elif [ -d "$OWNMIND_DIR" ]; then
  echo "[INFO] Updating OwnMind MCP server"
  if [ -f "$OWNMIND_DIR/$RELEASE_HELPER" ]; then
    if ! (cd "$OWNMIND_DIR" && node "$RELEASE_HELPER" >/dev/null); then
      maybe_load_report_error
      report_error "install_git_pull_failed" "update to the newest release failed (existing OwnMind directory cannot be updated)"
      echo "ERROR:update_failed:Updating OwnMind failed. Run bootstrap.sh or fix manually"
      echo "FIX:retry_install:$(ownmind_retry_cmd)"
      exit 1
    fi
  elif ! git -C "$OWNMIND_DIR" pull -q; then
    maybe_load_report_error
    report_error "install_git_pull_failed" "git pull failed (existing OwnMind directory cannot be updated)"
    echo "ERROR:update_failed:git pull failed. Run bootstrap.sh or fix manually"
    echo "FIX:retry_install:$(ownmind_retry_cmd)"
    exit 1
  fi
else
  echo "[INFO] Cloning OwnMind MCP server"
  if ! git clone -q https://github.com/miou1107/ownmind.git "$OWNMIND_DIR"; then
    report_error "install_git_clone_failed" "git clone github.com/miou1107/ownmind failed"
    echo "ERROR:git_clone:git clone failed (network or GitHub access)"
    ownmind_ask_line no_network "ASK:no_network:The installer could not reach the OwnMind server or GitHub. Check that this computer is online, then paste the same install message to the AI again."
    exit 1
  fi
  # The node step deferred above needs the clone, and the release lookup below needs node.
  [ "$NODE_STEP_PENDING" = "1" ] && [ -f "$NODE_HELPER" ] && run_node_step
  # A fresh clone is main's tip; step back to the newest release. Nothing local to lose.
  if RELEASE=$(cd "$OWNMIND_DIR" && node "$RELEASE_HELPER" --print) \
     && case "$RELEASE" in v[0-9]*) true ;; *) false ;; esac; then
    git -C "$OWNMIND_DIR" reset -q --hard "refs/tags/$RELEASE" || echo "[WARN] Could not move to release $RELEASE; installing main"
  else
    echo "[WARN] No release found (${RELEASE:-helper failed}); installing main's latest commit"
  fi
fi
# An existing checkout that was too old to carry the node helper has just been updated and now
# does; a checkout that still lacks it (and a node that works) simply carries on.
[ "$NODE_STEP_PENDING" = "1" ] && [ -f "$NODE_HELPER" ] && run_node_step
maybe_load_report_error

# Stderr from every step below goes here, never to /dev/null. `set -e` plus a discarded
# stderr is how a fatal error produced no output at all for four months.
# This lives outside ~/.ownmind so an upgrade rollback cannot delete it.
#
# v1.30.15 — moved up from below the dependency install. It used to be created after
# `npm install`, which is why that one step had nowhere to write and sent npm's stderr to
# /dev/null instead: the log the policy comment describes did not exist yet at that line.
INSTALL_LOG_DIR="$HOME/.ownmind-logs"
mkdir -p "$INSTALL_LOG_DIR" 2>/dev/null || true
INSTALL_LOG="$INSTALL_LOG_DIR/install-$(date +%Y%m%d-%H%M%S).log"
# INSTALL_LOG_IS_FILE says whether there is a file to read back, which is a different question
# from whether there is somewhere to write. The fallback below writes fine and reads wrong:
# on a terminal /dev/stderr is a character device, so `-s` is false and a reader concludes
# "nothing was captured" while the error is on screen; under `bash install.sh > out.log 2>&1`
# it is that transcript, so a reader tails git clone progress and calls it npm's error.
INSTALL_LOG_IS_FILE=1
: > "$INSTALL_LOG" 2>/dev/null || { INSTALL_LOG="/dev/stderr"; INSTALL_LOG_IS_FILE=0; }
# A log that cannot even be created, or one npm wrote ENOSPC into, means the disk is full: the one
# stop the AI cannot repair, so it is reported as an ASK rather than a FIX.
install_log_says_disk_full() {
  if [ "$INSTALL_LOG_IS_FILE" != "1" ]; then return 0; fi
  grep -qiE 'ENOSPC|No space left' "$INSTALL_LOG" 2>/dev/null
}

echo "[INFO] Installing dependencies"
cd "$OWNMIND_DIR/mcp"
# `-q` keeps the progress noise off a successful install; the failure path needs the opposite,
# so the whole stream is kept and the tail is printed when it goes wrong. npm is the only thing
# that knows why npm failed — a proxy refusal, a permissions error under node_modules, a
# registry outage and a lockfile conflict all used to arrive as the same canned suggestion.
npm_status=0
if [ "$INSTALL_LOG_IS_FILE" = "1" ]; then
  # `|| npm_status=$?` rather than a bare call: `set -e` would abort here before the branch
  # below could say anything, which is the shape of failure this whole change exists to end.
  npm install -q >>"$INSTALL_LOG" 2>&1 || npm_status=$?
else
  # No redirect at all when there is no log file. The obvious alternative, redirecting to
  # /dev/stderr, is worse than doing nothing: measured under Git Bash, `>>/dev/stderr` fails
  # with "No such file or directory", and a failed redirect means npm never runs — so the step
  # that exists to preserve npm's diagnosis would instead prevent npm from producing one.
  npm install -q || npm_status=$?
fi
if [ "$npm_status" -ne 0 ]; then
  report_error "install_npm_failed" "npm install in ${OWNMIND_DIR}/mcp failed"
  if [ "$INSTALL_LOG_IS_FILE" = "1" ] && [ -s "$INSTALL_LOG" ]; then
    echo "ERROR:npm_install:npm install failed. What npm said:"
    tail -n 20 "$INSTALL_LOG" | sed 's/^/       /'
    echo "       Full log: $INSTALL_LOG"
  elif [ "$INSTALL_LOG_IS_FILE" = "1" ]; then
    echo "ERROR:npm_install:npm install failed, and npm wrote no output at all."
  else
    # The fallback case: npm ran unredirected, so its output is already above. Saying so is the
    # honest line — there is no file to tail, and pointing at /dev/stderr would either find a
    # terminal or find the transcript of this whole run.
    echo "ERROR:npm_install:npm install failed. npm's error is printed above; $INSTALL_LOG_DIR could not be written to."
  fi
  echo "       If it names no cause, try: npm install -g npm@latest and retry"
  # A full disk is the one npm failure the AI cannot repair.
  if install_log_says_disk_full; then
    ownmind_ask_line disk_full "ASK:disk_full:This computer is out of disk space, so the installer stopped. Free at least 500 MB, then paste the same install message to the AI again."
  else
    echo "FIX:retry_install:$(ownmind_retry_cmd)"
  fi
  exit 1
fi

# --- v1.26.88 Windows path normalization + a place for Node's stderr to go ---
#
# Under Git Bash, $HOME is a POSIX path (/c/Users/Vin). Paths passed to node as ARGUMENTS
# are converted by the MSYS runtime, but paths interpolated into the source text of
# `node -e` are not: node.exe resolves the leading slash against the drive root and fails
# with ENOENT. Bug report #15 (2026-08-06) traced a silent, complete abort of this script
# to exactly that, on the block that writes the PreToolUse hook.
#
# path-helpers.sh has existed since v1.26.7 for this reason and was only ever wired into
# interactive-upgrade.sh. Everything below that embeds a path in Node source must use it.
if [ -f "$OWNMIND_DIR/scripts/install-helpers/path-helpers.sh" ]; then
  # shellcheck disable=SC1091
  . "$OWNMIND_DIR/scripts/install-helpers/path-helpers.sh"
else
  to_win_path() { echo "$1"; }
fi

# Report the step that just failed, then let `set -e` do its job. Without this the user
# sees a script that simply stops.
on_install_error() {
  local line="$1"
  echo "[FAIL] install.sh aborted at line ${line}"
  echo "       Details: $INSTALL_LOG"
  if [ -s "$INSTALL_LOG" ]; then
    echo "       Last error:"
    tail -n 5 "$INSTALL_LOG" | sed 's/^/         /'
  fi
  report_error "install_aborted" "install.sh aborted at line ${line}" "$INSTALL_LOG" 2>/dev/null || true
  echo "ERROR:install_aborted:install.sh aborted at line ${line}"
  if install_log_says_disk_full; then
    ownmind_ask_line disk_full "ASK:disk_full:This computer is out of disk space, so the installer stopped. Free at least 500 MB, then paste the same install message to the AI again."
  else
    echo "FIX:retry_install:$(ownmind_retry_cmd)"
  fi
}
trap 'on_install_error "$LINENO"' ERR


# --- 決定 MCP command / args ---
#
# v1.26.94: the path is handed to Node as an argv element. It used to be interpolated into
# the source text, and on Windows that silently destroyed it.
#
# `cygpath -w` returns backslashes, so after bash finished substituting, Node was compiling:
#
#     const p = 'C:\Users\Vin\.ownmind\mcp\start.cmd'.replace(/\\/g, '\\\\');
#
# `\U`, `\V`, `\.`, `\m`, `\s` are not escape sequences. JavaScript drops the backslash and
# keeps the letter, so `p` was already `C:UsersVin.ownmindmcpstart.cmd` before `.replace`
# ran — and `.replace`, whose whole job was to double the backslashes, had none left to
# double. Every `bootstrap.sh` upgrade wrote that broken command into settings.json.
#
# It stayed invisible because Claude Code launches the MCP server from `~/.claude.json`,
# which no installer writes (v1.26.91). The broken value sat in the file nothing read.
#
# Escaping cannot fix this: the string is destroyed by the JS parser, not by the shell.
# argv is the only shape that has no quoting layer to get wrong — the same conclusion
# path-helpers.sh already records ("passing the path as an argv element is the escape-proof
# shape"). Both branches use it, so there is no per-platform rule to remember.
if [ "$IS_WINDOWS" = true ]; then
  # Windows: 用 cmd.exe 透過 start.cmd 啟動，避免 Claude Code 找不到 node
  OWNMIND_DIR_WIN=$(cygpath -w "$OWNMIND_DIR" 2>/dev/null || echo "$OWNMIND_DIR")
  START_CMD_WIN="${OWNMIND_DIR_WIN}\\mcp\\start.cmd"
  MCP_ENTRY=$(node -e "
    console.log(JSON.stringify({ command: 'cmd.exe', args: ['/c', process.argv[1]] }));
  " "$START_CMD_WIN")
else
  # Unreachable on Windows (that is the branch above), but routed through to_win_path all
  # the same: it is identity off Windows, and one uniform rule is cheaper to hold than an
  # exception nobody remembers is safe.
  MCP_ENTRY_PATH_WIN="$(to_win_path "$OWNMIND_DIR/mcp/index.js")"
  # Issue #200: a Mac whose only Node is the private runtime (OWNMIND_PRIVATE_NODE=1) has no
  # `node` on the PATH an editor starts MCP servers with. Section 2a already names that
  # runtime by its absolute path for Claude Code; this entry is the one Cursor gets, and it
  # kept bare `node`, so Cursor's OwnMind server never started on such a machine. Every other
  # machine keeps bare `node`, which lets an nvm user switch versions without re-installing.
  MCP_ENTRY_NODE='node'
  if [ "${OWNMIND_PRIVATE_NODE:-}" = 1 ] && [ -n "${OWNMIND_NODE:-}" ]; then
    MCP_ENTRY_NODE="$OWNMIND_NODE"
  fi
  MCP_ENTRY=$(node -e "
    console.log(JSON.stringify({ command: process.argv[2], args: [process.argv[1]] }));
  " "$MCP_ENTRY_PATH_WIN" "$MCP_ENTRY_NODE")
fi

# --- 2. Claude Code MCP 設定 ---
CLAUDE_SETTINGS="$HOME/.claude/settings.json"
CLAUDE_SETTINGS_WIN="$(to_win_path "$CLAUDE_SETTINGS")"
if [ -f "$CLAUDE_SETTINGS" ]; then
  # v1.26.91: this used to skip the whole block when the file already contained the string
  # "ownmind", on the assumption that an existing entry needs nothing. But the entry is
  # where the API key lives, so every re-run that meant to change the key — switching
  # accounts, rotating a credential, correcting one typed wrong — did nothing at all and
  # then went on to print an installation summary. The condition asked whether OwnMind was
  # configured; the question that mattered was whether it was configured with THIS key.
  #
  # Now it always writes, and merges rather than replaces so an existing entry keeps any
  # field this installer does not manage.
  echo "[INFO] Configuring Claude Code MCP"
  node -e "
    const fs = require('fs');
    const entry = $MCP_ENTRY;
    const p = '$CLAUDE_SETTINGS_WIN';
    const settings = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!settings.mcpServers) settings.mcpServers = {};
    const prev = settings.mcpServers.ownmind || {};
    const prevEnv = prev.env || {};
    const nextKey = process.env.OWNMIND_INSTALL_KEY;
    settings.mcpServers.ownmind = {
      ...prev,
      ...entry,
      env: {
        ...prevEnv,
        OWNMIND_API_URL: '$API_URL',
        OWNMIND_API_KEY: nextKey,
        OWNMIND_TOOL: 'claude-code'
      }
    };
    const _tmp = p + '.tmp';
    fs.writeFileSync(_tmp, JSON.stringify(settings, null, 2));
    fs.renameSync(_tmp, p);
    // v1.26.134 — read it back, and let the file decide what gets printed.
    //
    // These three lines used to report on prevEnv vs nextKey: what the run intended, never
    // what landed. The same key going into ~/.claude.json is confirmed by reading it back and
    // says so, and this half — the file every hook reads its key from — was not. IR-001 is
    // exactly that: an installer's success message is not evidence.
    let landed = null;
    try {
      landed = JSON.parse(fs.readFileSync(p, 'utf8')).mcpServers.ownmind.env.OWNMIND_API_KEY;
    } catch (e) { landed = null; }
    if (landed !== nextKey) {
      // Reported, not silenced: the install can carry on, but nobody may be told the account
      // changed when it did not. A parse failure lands here too, which is the point.
      console.log('       PROBLEM the API key is NOT in ' + p + ' after writing it -');
      console.log('               the hooks will keep using the previous account; open the file and check it');
    }
    // Say which of the two happened. A run that silently changed the account is as
    // confusing as one that silently did not.
    else if (!prevEnv.OWNMIND_API_KEY) console.log('       API key written, verified by reading it back');
    else if (prevEnv.OWNMIND_API_KEY !== nextKey) console.log('       API key updated (replaced a different key), verified by reading it back');
    else console.log('       API key unchanged, verified by reading it back');
  "
else
  echo "[INFO] Creating Claude Code MCP config"
  mkdir -p "$HOME/.claude"
  node -e "
    const fs = require('fs');
    const entry = $MCP_ENTRY;
    const settings = {
      mcpServers: {
        ownmind: {
          ...entry,
          env: {
            OWNMIND_API_URL: '$API_URL',
            OWNMIND_API_KEY: process.env.OWNMIND_INSTALL_KEY,
            OWNMIND_TOOL: 'claude-code'
          }
        }
      }
    };
    fs.writeFileSync('$CLAUDE_SETTINGS_WIN', JSON.stringify(settings, null, 2));
  "
fi

# --- 2a. Register the MCP server where Claude Code launches it (v1.26.112) ---
#
# The block above writes `~/.claude/settings.json`, which is where this project's own
# `resolveCredentials` looks and where the hooks live. Claude Code reads that file for
# hooks — but it launches MCP servers from `~/.claude.json`, which nothing has ever
# written. So the `ownmind_*` tools were never registered for anybody installing with this
# script: not broken, not degraded, absent. Memory still loaded, because the SessionStart
# hook is configured in settings.json and makes its own HTTP call, and that is exactly why
# nine releases went by with nobody noticing — the visible half worked.
#
# Added alongside rather than replacing: the block above carries the v1.26.91 key-change
# reporting and field-preserving merge, both of which are pinned by tests, one of which
# extracts and executes that inline script. Replacing it was the first attempt and broke
# three of them.
#
# No JavaScript is embedded and nothing containing a quote is passed. `node -e` does not
# survive PowerShell 5.1 (it strips the quotes, so the script arrives as nonsense and runs
# silently wrong) and neither does a JSON argument — both measured 2026-08-09. A real file
# plus one argv element per value is the only shape with no quoting layer.
#
# MSYS_NO_PATHCONV=1 because Git Bash rewrites anything that looks like a POSIX path before
# handing it to a native .exe, and `/c` looks exactly like one: measured, the cmd.exe flag
# arrived as `C:/` and would have been written into the launch command that way, leaving
# Windows users with an entry that cannot start. Every path here is already Win32.
#
# `|| MCP_REG_OUT=""` because this script runs under `set -eE` with an ERR trap that
# reports a failed install. The CLI exits 0 even when it cannot register, so this step
# never aborts an otherwise good installation — but a missing node would still exit
# non-zero, and "MCP not registered" must not be reported as "your install failed".
#
# A Mac whose only Node is the private runtime (OWNMIND_PRIVATE_NODE=1, set by
# ensure-node-runtime.sh) has no `node` on the PATH Claude Code starts the server with, so the
# entry names that runtime by its absolute path. Every other machine keeps bare `node`, which
# is what lets an nvm user switch versions without re-installing.
REGISTER_MCP_CLI_WIN="$(to_win_path "$OWNMIND_DIR/scripts/install-helpers/register-mcp-cli.cjs")"
if [ "$IS_WINDOWS" = true ]; then
  MCP_COMMAND='cmd.exe'
  MCP_CLI_ARGS=(--arg '/c' --arg "$START_CMD_WIN")
else
  MCP_COMMAND='node'
  if [ "${OWNMIND_PRIVATE_NODE:-}" = 1 ] && [ -n "${OWNMIND_NODE:-}" ]; then
    MCP_COMMAND="$OWNMIND_NODE"
  fi
  MCP_CLI_ARGS=(--arg "$MCP_ENTRY_PATH_WIN")
fi
MCP_REG_OUT=$(MSYS_NO_PATHCONV=1 node "$REGISTER_MCP_CLI_WIN" \
  --command "$MCP_COMMAND" "${MCP_CLI_ARGS[@]}" \
  --url "$API_URL" --key-env OWNMIND_INSTALL_KEY --home "$(to_win_path "$HOME")") || MCP_REG_OUT=""
printf '%s\n' "$MCP_REG_OUT" | sed -n 's/^PROBLEM /       [WARN] /p'
# IR-001: an installer saying it configured something is not evidence that it did. This
# reports what was read back off disk, not what we meant to write.
if printf '%s\n' "$MCP_REG_OUT" | grep -qx VERIFIED; then
  echo "       MCP registered in ~/.claude.json (verified by reading it back)"
else
  echo "       [WARN] MCP could NOT be registered in ~/.claude.json —"
  echo "              the ownmind_* tools will not be available in Claude Code."
fi

# --- 2.0 v1.17.97：算出傳給 hook installer 的 OwnMind 路徑（給 §2.1 + §2.2 共用）---
# Git Bash on Windows 必須傳 Win32 path（C:\...），否則 Claude Code 在 Windows
# 原生 command runner 找不到 hook 檔（POSIX path /c/Users/... 不認）。
# 抽到兩個 section 之外算、避免 §2.1 helper 不存在時 §2.2 用到空字串
# （review B1 — 之前就是這個 bug）。
if [ "$IS_WINDOWS" = true ]; then
  OWNMIND_DIR_FOR_HOOK=$(cygpath -w "$OWNMIND_DIR" 2>/dev/null || echo "$OWNMIND_DIR")
else
  OWNMIND_DIR_FOR_HOOK="$OWNMIND_DIR"
fi

# Shared by §2.1, §2.2, §4c-1 and §4c-2: on a machine whose only Node is the private runtime,
# the hook helpers write its absolute path in front of each hook instead of bare `node`.
# Expanded as ${NODE_BIN_ARGS[@]+"${NODE_BIN_ARGS[@]}"} because bash 3.2 treats an empty
# array as unbound under `set -u`.
NODE_BIN_ARGS=()
if [ "${OWNMIND_PRIVATE_NODE:-}" = 1 ] && [ -n "${OWNMIND_NODE:-}" ]; then
  NODE_BIN_ARGS=(--node-bin "$OWNMIND_NODE")
fi

# --- 2.1 v1.17.71 OwnMind 在場感：加 PostToolUse hook 把 banner 印到 user terminal ---
# helper 是 idempotent，已加過會回 skipped；既有 user 設定必保留 + atomic write + backup
ADD_HOOK_HELPER="$OWNMIND_DIR/scripts/install-helpers/add-post-tool-use-hook.cjs"
if [ -f "$ADD_HOOK_HELPER" ]; then
  HOOK_RESULT=$(node "$ADD_HOOK_HELPER" "$CLAUDE_SETTINGS" --ownmind-dir "$OWNMIND_DIR_FOR_HOOK" ${NODE_BIN_ARGS[@]+"${NODE_BIN_ARGS[@]}"} 2>&1)
  echo "   PostToolUse banner hook：$HOOK_RESULT"
else
  echo "[WARN] add-post-tool-use-hook.cjs 不存在（升級殘留？）— 跳過 PostToolUse hook 註冊"
fi

# --- 2.2 v1.17.96 IR-037/IR-036 邏輯卡控：加 Stop hook 跑 reply-lint ---
# 每輪 AI 回話結束自動掃中英混雜 + 行話沒附白話說明、違反就印 banner 到 terminal
ADD_STOP_HOOK_HELPER="$OWNMIND_DIR/scripts/install-helpers/add-stop-hook.cjs"
if [ -f "$ADD_STOP_HOOK_HELPER" ]; then
  STOP_HOOK_RESULT=$(node "$ADD_STOP_HOOK_HELPER" "$CLAUDE_SETTINGS" --ownmind-dir "$OWNMIND_DIR_FOR_HOOK" ${NODE_BIN_ARGS[@]+"${NODE_BIN_ARGS[@]}"} 2>&1)
  echo "   Stop reply-lint hook：$STOP_HOOK_RESULT"
else
  echo "[WARN] add-stop-hook.cjs 不存在（升級殘留？）— 跳過 Stop hook 註冊"
fi

# --- 3. CLAUDE.md：寫入 OwnMind 規則區塊 ---
#
# v1.26.141. 這一段本來是「檔案裡出現過 OwnMind 這個字就整段跳過」，於是每台機器的內容
# 都凍結在安裝當天 —— 2026-08-11 實測，有一台還帶著已經被取代三次的四行版本，而且
# update.sh / update.ps1 從頭到尾沒碰過這個檔案。改成標記區塊，升級時重寫標記中間，
# 使用者自己寫的行完全不動。
#
# 舊的無標記區塊：逐行比對，全部都是本專案出貨過的內容才移除；有人手改過就留著、
# 印一行請他自己刪。這個檔案是使用者放個人鐵律的地方（IR-112）。
RULES_BLOCK="$OWNMIND_DIR/configs/ownmind-rules-block.md"
RULES_SYNC="$OWNMIND_DIR/scripts/install-helpers/sync-rules-block.cjs"
mkdir -p "$HOME/.claude"
if [ -f "$RULES_BLOCK" ] && [ -f "$RULES_SYNC" ]; then
  RULES_RESULT="$(node "$RULES_SYNC" \
    --target "$HOME/.claude/CLAUDE.md" \
    --marker ownmind-rules \
    --snippet "$RULES_BLOCK" \
    --legacy-claude 2>&1)" && RULES_OK=1 || RULES_OK=0
  if [ "$RULES_OK" = "1" ]; then
    echo "[ OK ] CLAUDE.md carries the OwnMind rules block"
    case "$RULES_RESULT" in
      repaired:*)
        echo "[NOTE] CLAUDE.md had a broken OwnMind marker; it was repaired."
        ;;
      legacy-kept:*)
        echo "[NOTE] An older OwnMind section in CLAUDE.md looks hand-edited, so it was left alone."
        echo "       Delete the '# OwnMind 個人記憶系統' section when convenient."
        ;;
    esac
  else
    echo "[WARN] Could not write the OwnMind rules block into CLAUDE.md: $RULES_RESULT"
  fi
else
  echo "[WARN] OwnMind rules block not found in this checkout; CLAUDE.md left unchanged"
fi


# --- 4. 安裝 Skills ---
SKILL_DIR="$HOME/.claude/skills/ownmind-memory"
mkdir -p "$SKILL_DIR"
cp "$OWNMIND_DIR/skills/ownmind-memory.md" "$SKILL_DIR/SKILL.md"

# v1.17.0 P7：升級 skill（僅 Claude Code）
UPGRADE_SKILL_DIR="$HOME/.claude/skills/ownmind-upgrade"
mkdir -p "$UPGRADE_SKILL_DIR"
cp "$OWNMIND_DIR/skills/ownmind-upgrade.md" "$UPGRADE_SKILL_DIR/SKILL.md"
# The daily sync near the end of this script installs every skill, these two among them.
echo "[INFO] Installed ownmind-memory + ownmind-upgrade skills (Claude Code)"

# v1.17.0 P7：升級規則片段分發到其他 AI 工具（偵測目錄存在才裝，跳過未裝的）
UPGRADE_SNIPPET="$OWNMIND_DIR/skills/ownmind-upgrade-agents-snippet.md"
INSTALLED_TOOLS=0
SKIPPED_TOOLS=0
append_upgrade_rule_if_exists() {
  local tool_name="$1"
  local target_file="$2"
  if [ -d "$(dirname "$target_file")" ] || [ "$3" = "force" ]; then
    mkdir -p "$(dirname "$target_file")"
    # 移除舊的 OwnMind 升級 rule 區塊（以 marker 包住）
    if [ -f "$target_file" ]; then
      node -e "
        const fs = require('fs');
        const p = process.argv[1];
        let c = fs.readFileSync(p, 'utf8');
        c = c.replace(/<!--\\s*ownmind-upgrade-rule\\s*-->[\\s\\S]*?<!--\\s*\\/ownmind-upgrade-rule\\s*-->\\n?/g, '');
        fs.writeFileSync(p, c);
      " "$(to_win_path "$target_file")" 2>>"$INSTALL_LOG" || true
    fi
    {
      echo ""
      echo "<!-- ownmind-upgrade-rule -->"
      cat "$UPGRADE_SNIPPET"
      echo "<!-- /ownmind-upgrade-rule -->"
    } >> "$target_file"
    INSTALLED_TOOLS=$((INSTALLED_TOOLS + 1))
    echo "[ OK ] ${tool_name} -> ${target_file}"
  else
    SKIPPED_TOOLS=$((SKIPPED_TOOLS + 1))
  fi
}
append_upgrade_rule_if_exists "Codex"       "$HOME/.codex/AGENTS.md"
append_upgrade_rule_if_exists "Cursor"      "$HOME/.cursor/rules/ownmind.md"
append_upgrade_rule_if_exists "Antigravity" "$HOME/.antigravity/rules/ownmind.md"
append_upgrade_rule_if_exists "OpenCode"    "$HOME/.opencode/AGENTS.md"
append_upgrade_rule_if_exists "Windsurf"    "$HOME/.windsurf/rules/ownmind.md"
append_upgrade_rule_if_exists "Gemini"      "$HOME/.gemini/GEMINI.md"
echo "[INFO] Upgrade rules synced: ${INSTALLED_TOOLS} installed, ${SKIPPED_TOOLS} skipped"

# --- 4b. 安裝 Hook Scripts + hooks/lib 模組（v1.17.0 P3）---
HOOK_DIR="$HOME/.claude/hooks"
mkdir -p "$HOOK_DIR/lib"
mkdir -p "$HOOK_DIR/locales"
cp "$OWNMIND_DIR/hooks/ownmind-session-start.sh" "$HOOK_DIR/"
chmod +x "$HOOK_DIR/ownmind-session-start.sh"
# ownmind-iron-rule-check.sh is gone. Since v1.30.15 no installer registers it on any platform
# — every machine runs the .js — so it was a second implementation of the same protocol that
# nothing called and that every change had to be made in twice. Delete the copy an older
# install left behind, so nothing can point at it again.
rm -f "$HOOK_DIR/ownmind-iron-rule-check.sh"
rm -f "$HOOK_DIR/lib/action-gate-cli.js"
# ownmind-worktree-setup.sh is gone — see remove-worktree-hook.cjs. Delete the copy an older
# install left behind, so nothing can point at it again.
rm -f "$HOOK_DIR/ownmind-worktree-setup.sh"
# 同步 hooks/lib（SessionStart hook render 模組等）
if [ -d "$OWNMIND_DIR/hooks/lib" ]; then
  cp "$OWNMIND_DIR/hooks/lib/"*.js "$HOOK_DIR/lib/" 2>/dev/null || true
fi
# 同步 hooks/locales（gate/lint/compliance 訊息的 i18n 字典，gate-message-i18n task 7）
if [ -d "$OWNMIND_DIR/hooks/locales" ]; then
  cp "$OWNMIND_DIR/hooks/locales/"*.json "$HOOK_DIR/locales/" 2>/dev/null || true
fi
echo "[INFO] Installed hook scripts (session-start + iron-rule-check) + hooks/lib + hooks/locales"

# --- 4c. 移除舊版留下的 WorktreeCreate hook ---
# SessionStart 由 ensure-session-hook.cjs 處理、PreToolUse 由 ensure-pretooluse-hooks.cjs
# 處理，兩者都在下面各自成段。這裡只剩一件事：把舊版註冊過的 WorktreeCreate hook 拿掉。
# 它會讓這台機器上所有 repo 的 EnterWorktree 一律失敗，理由見 remove-worktree-hook.cjs。
REMOVE_WORKTREE_HOOK="$OWNMIND_DIR/scripts/install-helpers/remove-worktree-hook.cjs"
if [ -f "$REMOVE_WORKTREE_HOOK" ]; then
  # to_win_path on both, like scripts/update.sh: under Git Bash a POSIX path handed to
  # node.exe resolves against the drive root, existsSync answers false, and the helper reports
  # a clean "nothing to remove" while the broken registration stays exactly where it was.
  if worktree_result=$(node "$(to_win_path "$REMOVE_WORKTREE_HOOK")" "$(to_win_path "$CLAUDE_SETTINGS")" 2>&1); then
    [ -n "$worktree_result" ] && echo "[ OK ] $worktree_result"
  else
    echo "[WARN] WorktreeCreate hook 清理失敗：$worktree_result"
  fi
fi

# --- 4c-1. PreToolUse iron-rule hooks (v1.26.105, delegated to the shared implementation) ---
# Also repairs an entry whose command is stale — see the helper's header for why presence
# alone was never enough.
ENSURE_PRE_HOOK="$OWNMIND_DIR/scripts/install-helpers/ensure-pretooluse-hooks.cjs"
if [ -f "$ENSURE_PRE_HOOK" ]; then
  # `if var=$(...)` and not a bare assignment: under `set -eE` a bare command substitution
  # carries the helper's exit status and takes the whole installer down at this line —
  # everything below, including the artifact self-check, never runs. And with 2>&1 captured
  # into a variable that the failure path would never echo, it goes down without saying why.
  # See the note at the top of this file: that combination hid a fatal error for four months.
  # v1.30.15 — no --bash. This script is the bash installer, so passing it looked like simply
  # naming the platform; under Git Bash on Windows it is a different claim, and a false one.
  # System32\bash.exe is the WSL launcher, so the registered `bash …ownmind-iron-rule-check.sh`
  # died with a WSL relay error on every tool call and the gate was silently off. The helper
  # decides now — see buildPreCmd in ensure-pretooluse-hooks.cjs.
  if pre_hook_result=$(node "$ENSURE_PRE_HOOK" "$CLAUDE_SETTINGS" --ownmind-dir "$OWNMIND_DIR_FOR_HOOK" ${NODE_BIN_ARGS[@]+"${NODE_BIN_ARGS[@]}"} 2>&1); then
    echo "[ OK ] PreToolUse iron-rule hook: $pre_hook_result"
  else
    echo "[FAIL] PreToolUse iron-rule hook: $pre_hook_result"
  fi
else
  echo "[WARN] ensure-pretooluse-hooks.cjs not found (stale upgrade?) — skipped PreToolUse hook registration"
fi

# --- 4c-2. SessionStart hook (v1.26.86, delegated to the shared implementation) ---
ENSURE_HOOK="$OWNMIND_DIR/scripts/install-helpers/ensure-session-hook.cjs"
if [ -f "$ENSURE_HOOK" ]; then
  if hook_result=$(node "$ENSURE_HOOK" --ownmind-dir "$OWNMIND_DIR" ${NODE_BIN_ARGS[@]+"${NODE_BIN_ARGS[@]}"} 2>&1); then
    echo "[ OK ] SessionStart hook: $hook_result"
  else
    echo "[FAIL] SessionStart hook: $hook_result"
  fi
else
  echo "[WARN] ensure-session-hook.cjs not found; SessionStart hook left as-is"
fi

# --- 4c-2b. OwnMind monitor mod (v1.30.45) ---
# Points Claude Code at mods/ownmind-monitor inside this checkout via settings.json "env"
# (CLAUDE_CODE_PLUGIN_DIRS + CLAUDE_CODE_ENABLE_FUNCTION_HOOKS), so every pull delivers the
# newest mod. Other plugin folders are kept. Opt out: touch ~/.ownmind/.no-monitor-mod
ENSURE_MOD="$OWNMIND_DIR/scripts/install-helpers/ensure-monitor-mod.cjs"
if [ -f "$ENSURE_MOD" ]; then
  if mod_result=$(node "$ENSURE_MOD" --ownmind-dir "$OWNMIND_DIR" 2>&1); then
    echo "[ OK ] OwnMind mods: $mod_result"
  else
    echo "[FAIL] OwnMind mods: $mod_result"
  fi
fi

# --- 4c-3. Background credentials (v1.26.87) ---
# A key that lives only in the environment works for the MCP and for nothing else: the
# usage scanner runs from launchd / Task Scheduler and cannot inherit a shell. Copy it into
# a file. Opt out with `touch ~/.ownmind/.no-key-file`.
ENSURE_KEY_FILE="$OWNMIND_DIR/scripts/install-helpers/ensure-key-file.cjs"
if [ -f "$ENSURE_KEY_FILE" ]; then
  if key_result=$(node "$ENSURE_KEY_FILE" --ownmind-dir "$OWNMIND_DIR" 2>&1); then
    echo "[ OK ] Background credentials: $key_result"
  else
    echo "[FAIL] Background credentials: $key_result"
  fi
else
  echo "[WARN] ensure-key-file.cjs not found; credentials left as-is"
fi

# --- 4d. 安裝 Git Hooks（Iron Rule Verification Engine）---
echo "[INFO] Installing Git hooks (Iron Rule Verification Engine)"

# 建立所需目錄
mkdir -p "$HOME/.ownmind/shared"
mkdir -p "$HOME/.ownmind/cache"
mkdir -p "$HOME/.ownmind/logs"
mkdir -p "$HOME/.ownmind/hooks"
mkdir -p "$HOME/.ownmind/git-hooks"

# 複製 verification engine
SRC_VERIFY="$OWNMIND_DIR/shared/verification.js"
DST_VERIFY="$HOME/.ownmind/shared/verification.js"
if [ -f "$SRC_VERIFY" ] && ! [ "$SRC_VERIFY" -ef "$DST_VERIFY" ]; then
  cp "$SRC_VERIFY" "$DST_VERIFY"
  echo "[INFO] Copied verification engine"
fi

# 複製 git hook JS 檔案
# v1.30.26 — ownmind-detect-trigger.js removed with the shell hook that was its only caller.
#
# The copy below is a no-op today. OWNMIND_DIR is $HOME/.ownmind, so SRC_JS and DST_JS are
# the same file and `-ef` skips every one of them — what actually puts these on disk is the
# git checkout. The list still matters for a clone anywhere else, and a name missing from it
# fails quietly rather than loudly: the hook keeps running and classifies every command as
# no-trigger, which looks exactly like a quiet day.
HOOK_JS_FILES=("ownmind-git-pre-commit.js" "ownmind-git-commit-msg.js" "ownmind-git-post-commit.js" "ownmind-verify-trigger.js" "ownmind-render-context.js")
for js_file in "${HOOK_JS_FILES[@]}"; do
  SRC_JS="$OWNMIND_DIR/hooks/$js_file"
  DST_JS="$HOME/.ownmind/hooks/$js_file"
  if [ -f "$SRC_JS" ] && ! [ "$SRC_JS" -ef "$DST_JS" ]; then
    cp "$SRC_JS" "$DST_JS"
    echo "[INFO] Copied $js_file"
  fi
done

# 複製 shell wrapper 並設定可執行
#
# v1.26.96: strip CR on the way in, rather than `cp`.
#
# `.gitattributes` governs what a *checkout* writes, and a machine that already checked
# these out with CRLF stays that way forever: git compares normalised content, so a CRLF
# working file is not a difference against an LF index, `git status` is clean, and neither
# `pull` nor any later attribute change rewrites it. The copies executed by git are made
# from those files, so they inherit it.
#
# Running the installer is the one moment we can put it right without asking the user to
# run `git add --renormalize`. A CRLF shebang is tolerated by Git for Windows today and
# not by every shell, so this costs nothing and removes a latent fault.
install_git_hook() {
  local src="$OWNMIND_DIR/hooks/$1" dst="$HOME/.ownmind/git-hooks/$2"
  [ -f "$src" ] || return 0
  # '\015' rather than '\r': POSIX tr recognises both, but on an implementation that does
  # not, '\r' degrades to the literal letter and deletes every r in the hook.
  # Write-then-move: a plain redirect truncates the live hook first, and git would execute
  # the half-written file on the next commit if tr died mid-write.
  tr -d '\015' < "$src" > "$dst.tmp" && mv "$dst.tmp" "$dst"
  chmod +x "$dst"
  echo "[ OK ] Installed git $2 hook"
}
install_git_hook "ownmind-git-pre-commit"  "pre-commit"
install_git_hook "ownmind-git-post-commit" "post-commit"
install_git_hook "ownmind-git-commit-msg"  "commit-msg"
# Bug report #24: git runs pre-commit for an ordinary commit and pre-merge-commit for a
# merge, never both. Without this one, merging a branch that leaks a credential is checked
# by nothing — and the person merging is not the person who wrote the leak.
install_git_hook "ownmind-git-pre-merge-commit" "pre-merge-commit"

# Every other hook name gets the pass-through: with core.hooksPath set globally, git stops
# looking in each repository's .git/hooks, so a hook name with no file here was skipped in
# silence — Git LFS's pre-push among them. The pass-through hands the call to the
# repository's own hook (and to the pre-OwnMind global path, below).
#
# Only the three Git LFS relies on besides post-commit (which OwnMind's own wrapper already
# chains): pre-push, post-checkout, post-merge. Each hook costs a shell start per git command
# that fires it — about 0.1 s on Windows, measured 2026-10-03 — so commit-time hooks such as
# prepare-commit-msg were left out on purpose (Vin's call).
OWNMIND_PASSTHROUGH_HOOKS="pre-push post-checkout post-merge"
for passthrough_name in $OWNMIND_PASSTHROUGH_HOOKS; do
  # Never overwrite a hook that is not OwnMind's: with a global hooks path, `git lfs install`
  # writes its own pre-push here, and replacing it would break LFS for whoever set it up.
  passthrough_dst="$HOME/.ownmind/git-hooks/$passthrough_name"
  if [ -f "$passthrough_dst" ] && ! grep -q 'OWNMIND-PASSTHROUGH-HOOK' "$passthrough_dst"; then
    echo "[INFO] Kept your own git $passthrough_name hook in ~/.ownmind/git-hooks (not replaced)"
    continue
  fi
  install_git_hook "ownmind-git-passthrough" "$passthrough_name"
done

# BEGIN global-hooks-path
# Set the global git hooks path (needs a working git).
# Not `command -v git`: on a Mac without the developer tools that finds the /usr/bin/git stub,
# and running it opens the install-the-developer-tools dialog and exits 1, which under set -e
# aborted the install right here (zero-touch acceptance run, 2026-10-23). ownmind_git_usable is
# the check bootstrap.sh uses; a checkout too old to carry preflight.sh keeps the old test.
OWNMIND_GIT_WORKS=0
if [ -f "$OWNMIND_DIR/scripts/install-helpers/preflight.sh" ]; then
  # shellcheck source=./scripts/install-helpers/preflight.sh
  . "$OWNMIND_DIR/scripts/install-helpers/preflight.sh"
  ownmind_git_usable && OWNMIND_GIT_WORKS=1
elif command -v git &>/dev/null; then
  OWNMIND_GIT_WORKS=1
fi
if [ "$OWNMIND_GIT_WORKS" = 1 ]; then
  # Remember a global hooks path set before OwnMind, so the hooks above can hand on to it.
  # It used to be overwritten and forgotten. Recorded once: a later reinstall must not
  # replace it with OwnMind's own directory.
  previous_hooks_path="$(git config --global --get core.hooksPath || true)"
  # git expands a leading ~ in core.hooksPath itself; the hooks reading this file do not.
  case "$previous_hooks_path" in
    "~/"*) previous_hooks_path="$HOME/${previous_hooks_path#\~/}" ;;
  esac
  # OwnMind's own directory can come back spelled /c/… or C:\… on Windows; any spelling
  # ending in .ownmind/git-hooks is ours, not a previous path.
  previous_is_ours=no
  case "$(printf '%s' "$previous_hooks_path" | tr '\\' '/' | sed 's#/*$##')" in
    */.ownmind/git-hooks|.ownmind/git-hooks) previous_is_ours=yes ;;
  esac
  if [ -n "$previous_hooks_path" ] && [ "$previous_is_ours" = no ] \
     && [ ! -f "$HOME/.ownmind/git-hooks/.previous-hooks-path" ]; then
    printf '%s\n' "$previous_hooks_path" > "$HOME/.ownmind/git-hooks/.previous-hooks-path"
    echo "[ OK ] Kept your previous global git hooks path; OwnMind's hooks will hand on to it: $previous_hooks_path"
  fi
  git config --global core.hooksPath "$HOME/.ownmind/git-hooks"
  echo "[ OK ] Set git global hooks path: $HOME/.ownmind/git-hooks"
  rm -f "$HOME/.ownmind/git-hooks/.hooks-path-pending"
  # Issue #200: the path was set here, so a later empty path is the owner's choice and
  # scripts/update.sh must not fill it in again (archive installs on machines with git).
  : > "$HOME/.ownmind/git-hooks/.hooks-path-settled" 2>/dev/null || true
else
  echo "[WARN] git is not usable on this machine (no developer tools); skipping the global git hooks path"
  # Issue #200: scripts/update.sh sets the path on a later auto-update once git works. This
  # file is what tells it the path was skipped here rather than removed by the owner.
  : > "$HOME/.ownmind/git-hooks/.hooks-path-pending" 2>/dev/null || true
fi
# END global-hooks-path

# --- 4e. Always-on Usage Scanner（P6）---
# 目標：launchd (macOS) / systemd (Linux) 每 30 分鐘自動跑 scanner，
#       不依賴 user 開啟 IDE，確保 coverage panel 不掉單。
# 跳過條件：$HOME/.ownmind/.no-usage-scanner 存在 → opt-out

NO_SCANNER_FLAG="$HOME/.ownmind/.no-usage-scanner"
if [ -f "$NO_SCANNER_FLAG" ]; then
  echo "[INFO] Skipping usage scanner install (.no-usage-scanner opt-out)"
elif [ "$IS_WINDOWS" = true ]; then
  echo "[INFO] Windows: register usage scanner via install.ps1 / Task Scheduler"
else
  echo "[INFO] Installing usage scanner"

  OWNMIND_BIN_DIR="$HOME/.ownmind/bin"
  mkdir -p "$OWNMIND_BIN_DIR"

  # 4e-1 複製 scanner entry + 所有 shared 模組
  #
  # 正常情況下這一整段什麼都不做：OWNMIND_DIR 就是 ~/.ownmind，來源跟目的地是同一個
  # 檔案，safe_cp 用 -ef 比對之後直接跳過。真正把檔案送到位的是上面那個 git clone /
  # git pull。這段是留給 OWNMIND_DIR 不等於 ~/.ownmind 的情況。
  #
  # 用 glob 不用手寫檔名：這裡原本寫死五個檔名，是 2026-04-22 跟用量追蹤一起寫的，
  # 之後 shared/scanners/ 長到十一個檔案都沒有人回來加。手寫清單不會報錯，它只會
  # 安靜地漏。tests/install-scanner-module-list.test.js 盯著這件事。
  safe_cp "$OWNMIND_DIR/hooks/ownmind-usage-scanner.js" "$HOME/.ownmind/hooks/"
  chmod +x "$HOME/.ownmind/hooks/ownmind-usage-scanner.js"
  mkdir -p "$HOME/.ownmind/shared/scanners"
  for f in "$OWNMIND_DIR"/shared/scanners/*.js; do
    [ -f "$f" ] && safe_cp "$f" "$HOME/.ownmind/shared/scanners/"
  done
  # scanner 也依賴 shared/helpers.js（readCredentials、getClientVersion）
  safe_cp "$OWNMIND_DIR/shared/helpers.js" "$HOME/.ownmind/shared/"

  # 4e-2 複製 wrapper script
  safe_cp "$OWNMIND_DIR/scripts/install-helpers/run-scanner.sh" "$OWNMIND_BIN_DIR/"
  chmod +x "$OWNMIND_BIN_DIR/run-scanner.sh"

  # 4e-3 偵測 node 並寫入 .node-path
  NODE_BIN="$(command -v node 2>/dev/null || true)"
  if [ -z "$NODE_BIN" ]; then
    echo "[WARN] node not found; install Node.js v20+ and retry"
  else
    NODE_VER="$("$NODE_BIN" --version 2>/dev/null || echo "unknown")"
    NODE_MAJOR="$(echo "$NODE_VER" | sed -E 's/^v([0-9]+).*/\1/')"
    if [ -n "$NODE_MAJOR" ] && [ "$NODE_MAJOR" -ge 20 ] 2>/dev/null; then
      echo "$NODE_BIN" > "$HOME/.ownmind/.node-path"
      echo "[INFO] Using node: $NODE_BIN ($NODE_VER)"
    else
      echo "[WARN] node too old ($NODE_VER); scanner requires v20+. Upgrade and retry"
    fi
  fi

  # 4e-4 安裝排程（macOS launchd / Linux systemd user timer）
  case "$OSTYPE" in
    darwin*)
      LAUNCH_AGENTS="$HOME/Library/LaunchAgents"
      mkdir -p "$LAUNCH_AGENTS"
      PLIST_PATH="$LAUNCH_AGENTS/com.ownmind.usage-scanner.plist"
      # 把 {HOME} 佔位符替換成實際 $HOME
      # v1.26.79 — 兩層跳脫，缺一不可。目標是 XML，所以 & < > 要先變成實體，不然
      # plist 根本無法解析；接著才是 sed 自己的替換語法：`&` 代表「剛才配對到的整段」、
      # 反斜線是跳脫字元、`|` 會提早結束 s 指令。順序不能反：XML 那層產出的 `&amp;`
      # 本身含 `&`，要靠 sed 那層保護。
      HOME_XML=$(printf '%s' "$HOME" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g')
      HOME_ESCAPED=$(printf '%s' "$HOME_XML" | sed 's/[\\&|]/\\&/g')
      sed "s|{HOME}|$HOME_ESCAPED|g" "$OWNMIND_DIR/scripts/launchd/com.ownmind.usage-scanner.plist" > "$PLIST_PATH"

      # unload 舊的（如果存在）再 load 新的，確保變更生效
      launchctl unload "$PLIST_PATH" 2>/dev/null || true
      launchctl load -w "$PLIST_PATH" 2>/dev/null || true

      # v1.26.79 — 問 launchd 一次，不要只信 load 的 exit code。
      # register-scanner-task.ps1 從 v1.17.12 就會驗證自己的成果，macOS 這邊一直沒有。
      # 上面是 unload-then-load：中間失敗就會停在「舊的已刪、新的沒建」，而原本的寫法
      # 只印一行 WARN 到安裝畫面上，之後永遠不會有人發現。member-5 的掃描器就是這樣死了
      # 三個星期（那台是 Windows，同一個形狀）。
      if launchctl list "com.ownmind.usage-scanner" >/dev/null 2>&1; then
        echo "   ✅ launchd agent loaded (30 min interval)"
      else
        echo "[WARN] launchd has no com.ownmind.usage-scanner after loading $PLIST_PATH;"
        echo "       usage collection will not run. Retry: launchctl load -w $PLIST_PATH"
        report_error "scanner_schedule_install_failed" "launchctl list has no com.ownmind.usage-scanner after load" 2>/dev/null || true
      fi
      ;;
    linux*)
      if command -v systemctl &>/dev/null; then
        SYSTEMD_USER_DIR="$HOME/.config/systemd/user"
        mkdir -p "$SYSTEMD_USER_DIR"
        cp "$OWNMIND_DIR/scripts/systemd/ownmind-usage-scanner.service" "$SYSTEMD_USER_DIR/"
        cp "$OWNMIND_DIR/scripts/systemd/ownmind-usage-scanner.timer" "$SYSTEMD_USER_DIR/"

        systemctl --user daemon-reload 2>/dev/null || true
        systemctl --user enable --now ownmind-usage-scanner.timer 2>/dev/null || true

        # v1.26.79 — 同 darwin 分支：問 systemd 一次，不要只信 enable 的 exit code。
        # is-active 跟 is-enabled 問的是兩件事：現在有沒有在跑、重開機後會不會回來。
        # 只有其中一個成立的 timer，等於是一個延後發作的同型缺陷。
        if systemctl --user is-active ownmind-usage-scanner.timer >/dev/null 2>&1 \
           && systemctl --user is-enabled ownmind-usage-scanner.timer >/dev/null 2>&1; then
          echo "   ✅ systemd user timer enabled (30 min interval)"
        else
          echo "[WARN] ownmind-usage-scanner.timer is not both active and enabled;"
          echo "       usage collection will not run. Retry: systemctl --user enable --now ownmind-usage-scanner.timer"
          report_error "scanner_schedule_install_failed" "ownmind-usage-scanner.timer not active+enabled after enable" 2>/dev/null || true
        fi
      else
        echo "[WARN] systemctl not found; configure cron or scheduler manually"
      fi
      ;;
    msys*|cygwin*|win32*)
      # v1.26.124 — Windows had no branch here at all, so it fell into `*)` below and got
      # one warning line. `$OSTYPE` is `msys` under Git for Windows, measured on the machine
      # this was found on. The consequence was a machine with the scanner files in place,
      # nothing scheduled to run them, and no usage data ever reaching the server.
      #
      # It is reachable by anyone: scripts/bootstrap.sh has no Windows branch either and
      # always runs `bash install.sh`, and bootstrap is what "install OwnMind" and "repair
      # OwnMind" both go through.
      #
      # The comment three branches up already described this exact death — "one WARN line
      # and nobody ever finds out; that is how member-5's scanner died" — while Windows was
      # falling into it. Registration is the same PowerShell script install.ps1 calls, so
      # both entry points now converge on one implementation.
      REGISTER_SCRIPT="$OWNMIND_DIR/scripts/windows/register-scanner-task.ps1"
      if [ ! -f "$REGISTER_SCRIPT" ]; then
        echo "[WARN] register-scanner-task.ps1 not found; usage collection will not run"
        report_error "scanner_schedule_install_failed" "register-scanner-task.ps1 missing at $REGISTER_SCRIPT" || true
      elif ! command -v powershell.exe >/dev/null; then
        echo "[WARN] powershell.exe not found; usage collection will not run"
        echo "       Manual retry: powershell -ExecutionPolicy Bypass -File $(to_win_path "$REGISTER_SCRIPT")"
        report_error "scanner_schedule_install_failed" "powershell.exe not on PATH under $OSTYPE" || true
      else
        # -ExecutionPolicy Bypass because a client that has never set a policy defaults to
        # Restricted and cannot run a .ps1 at all — the same flag every shipping caller
        # passes, and whose absence made one test unpassable on any platform (v1.26.106).
        #
        # Nothing in this branch discards stderr — it all goes to the log, because silencing
        # the failure is what this whole branch exists to stop doing. `|| true` guards the
        # `set -eE` above, so a registration failure is reported rather than aborting the
        # install with everything below it — including the self-check — never running.
        REGISTER_LOG="$OWNMIND_DIR/logs/register-task-$(date +%Y%m%d-%H%M%S).log"
        mkdir -p "$OWNMIND_DIR/logs"
        REG_EXIT=0
        powershell.exe -ExecutionPolicy Bypass -File "$(to_win_path "$REGISTER_SCRIPT")" \
          > "$REGISTER_LOG" 2>&1 || REG_EXIT=$?
        # Ask Windows whether the task exists rather than trusting the exit code — v1.17.12
        # added that check on the PowerShell side for the same reason, and the darwin and
        # linux branches above both learned it too.
        TASK_PRESENT=""
        TASK_PRESENT="$(powershell.exe -NoProfile -Command \
          "if (Get-ScheduledTask -TaskName 'OwnMind Usage Scanner' -ErrorAction SilentlyContinue) { 'yes' }" \
          2>>"$REGISTER_LOG" | tr -d '\r\n ')" || true
        if [ "$REG_EXIT" = "0" ] && [ "$TASK_PRESENT" = "yes" ]; then
          echo "[ OK ] Task Scheduler registered (runs every 120 min)"
        else
          echo "[WARN] Task Scheduler registration failed (exit=$REG_EXIT, task_exists=${TASK_PRESENT:-no});"
          echo "       usage collection will not run. Error log: $REGISTER_LOG"
          echo "       Manual retry: powershell -ExecutionPolicy Bypass -File $(to_win_path "$REGISTER_SCRIPT")"
          report_error "scanner_schedule_install_failed" \
            "register-scanner-task.ps1 exit=$REG_EXIT task_exists=${TASK_PRESENT:-no}" || true
        fi
      fi
      ;;
    *)
      echo "[WARN] Unknown OS ($OSTYPE); scanner files installed but auto-schedule not registered"
      ;;
  esac
fi

# --- 5. Cursor 設定（如果有 .cursor 目錄）---
if [ -d "$HOME/.cursor" ] || command -v cursor &>/dev/null; then
  CURSOR_MCP="$HOME/.cursor/mcp.json"
  CURSOR_MCP_WIN="$(to_win_path "$CURSOR_MCP")"
  # v1.26.91: the "already configured" skip is gone here for the same reason as the Claude
  # Code block above — this entry holds the API key, so skipping it meant a key change never
  # reached Cursor. The other "already configured" skips further down (Cursor hooks,
  # Windsurf, OpenCode, OpenClaw, Antigravity) append rule text and carry no credential, so
  # they stay as they are.
  echo "[INFO] Configuring Cursor MCP"
  if [ -f "$CURSOR_MCP" ]; then
    node -e "
      const fs = require('fs');
      const entry = $MCP_ENTRY;
      const p = '$CURSOR_MCP_WIN';
      const settings = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (!settings.mcpServers) settings.mcpServers = {};
      const prev = settings.mcpServers.ownmind || {};
      settings.mcpServers.ownmind = {
        ...prev,
        ...entry,
        env: {
          ...(prev.env || {}),
          OWNMIND_API_URL: '$API_URL',
          OWNMIND_API_KEY: process.env.OWNMIND_INSTALL_KEY,
          OWNMIND_TOOL: 'cursor'
        }
      };
      fs.writeFileSync(p, JSON.stringify(settings, null, 2));
    "
  else
    mkdir -p "$HOME/.cursor"
    node -e "
      const fs = require('fs');
      const entry = $MCP_ENTRY;
      const settings = {
        mcpServers: {
          ownmind: {
            ...entry,
            env: {
              OWNMIND_API_URL: '$API_URL',
              OWNMIND_API_KEY: process.env.OWNMIND_INSTALL_KEY,
              OWNMIND_TOOL: 'cursor'
            }
          }
        }
      };
      const _t2 = '$CURSOR_MCP_WIN' + '.tmp';
      fs.writeFileSync(_t2, JSON.stringify(settings, null, 2));
      fs.renameSync(_t2, '$CURSOR_MCP_WIN');
    "
fi

  # Cursor hooks（beforeShellExecution 作為 session-start workaround）
  CURSOR_HOOKS="$HOME/.cursor/hooks.json"
  CURSOR_HOOKS_WIN="$(to_win_path "$CURSOR_HOOKS")"
  if [ -f "$CURSOR_HOOKS" ] && grep -q 'ownmind' "$CURSOR_HOOKS" 2>/dev/null; then
    echo "[INFO] Cursor hooks already configured, skipping"
  else
    echo "[INFO] Configuring Cursor hooks"
    node -e "
      const fs = require('fs');
      const path = '$CURSOR_HOOKS_WIN';
      let s = { version: 1, hooks: {} };
      if (fs.existsSync(path)) {
        try { s = JSON.parse(fs.readFileSync(path, 'utf8')); } catch {}
      }
      if (!s.hooks) s.hooks = {};
      // Use beforeShellExecution as session-start workaround
      if (!s.hooks['session-start']) s.hooks['session-start'] = [];
      const exists = s.hooks['session-start'].some(h => h.command?.includes('ownmind'));
      if (!exists) {
        s.hooks['session-start'].push({
          command: 'bash ~/.claude/hooks/ownmind-session-start.sh'
        });
      }
      const _t = path + '.tmp';
      fs.writeFileSync(_t, JSON.stringify(s, null, 2));
      fs.renameSync(_t, path);
    " 2>>"$INSTALL_LOG"
  fi
fi

# --- 6. Gemini CLI 設定（如果有 .gemini 目錄或 gemini 命令）---
if [ -d "$HOME/.gemini" ] || command -v gemini &>/dev/null; then
  echo "[INFO] Configuring Gemini CLI"
  GEMINI_SETTINGS="$HOME/.gemini/settings.json"
  GEMINI_SETTINGS_WIN="$(to_win_path "$GEMINI_SETTINGS")"
  mkdir -p "$HOME/.gemini"

  node -e "
    const fs = require('fs');
    const path = '$GEMINI_SETTINGS_WIN';
    let s = {};
    if (fs.existsSync(path)) {
      try { s = JSON.parse(fs.readFileSync(path, 'utf8')); } catch {}
    }
    if (!s.hooks) s.hooks = {};

    // SessionStart hook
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
      console.log('   加入 Gemini CLI SessionStart hook');
    }
    fs.writeFileSync(path, JSON.stringify(s, null, 2));
  " 2>>"$INSTALL_LOG"

  # Gemini GEMINI.md
  GEMINI_MD="$HOME/.gemini/GEMINI.md"
  if [ -f "$GEMINI_MD" ] && grep -q "OwnMind" "$GEMINI_MD" 2>/dev/null; then
    echo "[INFO] GEMINI.md already references OwnMind, skipping"
  else
    echo "[INFO] Updating GEMINI.md"
    cat >> "$GEMINI_MD" << 'GEMINI_EOF'

# OwnMind 個人記憶系統（強制規則）

OwnMind 透過 SessionStart hook 自動載入記憶。如果沒有看到【OwnMind vX.X.X】標記，
手動呼叫 OwnMind API: GET YOUR_OWNMIND_URL/api/memory/init (Authorization: Bearer <key>)

- 存取記憶時必須顯示【OwnMind vX.X.X】{類型}：{內容} 格式標記
- 鐵律必須在整個 session 中嚴格遵守
- 衝突時以 OwnMind 為準
GEMINI_EOF
  fi
fi

# --- 7. GitHub Copilot hooks（如果有 .github 目錄）---
if [ -d "$HOME/.github" ] || command -v gh &>/dev/null; then
  echo "[INFO] Configuring GitHub Copilot hooks"
  GH_HOOKS_DIR="$HOME/.github/hooks"
  GH_HOOKS_FILE="$GH_HOOKS_DIR/hooks.json"
  GH_HOOKS_FILE_WIN="$(to_win_path "$GH_HOOKS_FILE")"
  mkdir -p "$GH_HOOKS_DIR"

  node -e "
    const fs = require('fs');
    const path = '$GH_HOOKS_FILE_WIN';
    let s = { version: 1, hooks: {} };
    if (fs.existsSync(path)) {
      try { s = JSON.parse(fs.readFileSync(path, 'utf8')); } catch {}
    }
    if (!s.hooks) s.hooks = {};
    if (!s.hooks.sessionStart) s.hooks.sessionStart = [];
    const exists = s.hooks.sessionStart.some(h => (h.command || '').includes('ownmind'));
    if (!exists) {
      s.hooks.sessionStart.push({
        command: 'bash ~/.claude/hooks/ownmind-session-start.sh'
      });
      console.log('   加入 GitHub Copilot sessionStart hook');
    }
    fs.writeFileSync(path, JSON.stringify(s, null, 2));
  " 2>>"$INSTALL_LOG"
fi

# --- 8. Windsurf 設定（如果有 .windsurf 目錄）---
if [ -d "$HOME/.windsurf" ] || [ -d "$HOME/.codeium" ]; then
  echo "[INFO] Configuring Windsurf rules"
  WINDSURF_RULES="$HOME/.windsurf/rules"
  mkdir -p "$WINDSURF_RULES"

  if [ -f "$WINDSURF_RULES/ownmind.md" ] 2>/dev/null; then
    echo "[INFO] Windsurf rules already configured, skipping"
  else
    cp "$OWNMIND_DIR/configs/global_rules.md" "$WINDSURF_RULES/ownmind.md"
    echo "[ OK ] Installed Windsurf OwnMind rules"
  fi
fi

# --- 9. OpenCode 設定 ---
OPENCODE_CONFIG="$HOME/.opencode.json"
OPENCODE_CONFIG_WIN="$(to_win_path "$OPENCODE_CONFIG")"
if [ -f "$OPENCODE_CONFIG" ] || command -v opencode &>/dev/null; then
  echo "[INFO] Configuring OpenCode"
  if [ -f "$OPENCODE_CONFIG" ] && grep -q 'ownmind' "$OPENCODE_CONFIG" 2>/dev/null; then
    echo "[INFO] OpenCode already configured, skipping"
  else
    node -e "
      const fs = require('fs');
      const path = '$OPENCODE_CONFIG_WIN';
      let s = {};
      if (fs.existsSync(path)) {
        try { s = JSON.parse(fs.readFileSync(path, 'utf8')); } catch {}
      }
      if (!s.instructions) s.instructions = [];
      if (!s.instructions.includes('~/.ownmind/configs/AGENTS.md')) {
        s.instructions.push('~/.ownmind/configs/AGENTS.md');
      }
      const _t = path + '.tmp';
      fs.writeFileSync(_t, JSON.stringify(s, null, 2));
      fs.renameSync(_t, path);
    " 2>>"$INSTALL_LOG"
    echo "[ OK ] Added OpenCode instructions"
  fi
fi

# --- 10. OpenClaw 設定 ---
OPENCLAW_CONFIG="$HOME/.openclaw.json"
OPENCLAW_CONFIG_WIN="$(to_win_path "$OPENCLAW_CONFIG")"
if [ -f "$OPENCLAW_CONFIG" ] || command -v openclaw &>/dev/null; then
  echo "[INFO] Configuring OpenClaw"
  if [ -f "$OPENCLAW_CONFIG" ] && grep -q 'ownmind' "$OPENCLAW_CONFIG" 2>/dev/null; then
    echo "[INFO] OpenClaw already configured, skipping"
  else
    node -e "
      const fs = require('fs');
      const path = '$OPENCLAW_CONFIG_WIN';
      let s = {};
      if (fs.existsSync(path)) {
        try { s = JSON.parse(fs.readFileSync(path, 'utf8')); } catch {}
      }
      if (!s.bootstrapFiles) s.bootstrapFiles = [];
      if (!s.bootstrapFiles.includes('~/.ownmind/configs/openclaw-bootstrap.md')) {
        s.bootstrapFiles.push('~/.ownmind/configs/openclaw-bootstrap.md');
      }
      const _t = path + '.tmp';
      fs.writeFileSync(_t, JSON.stringify(s, null, 2));
      fs.renameSync(_t, path);
    " 2>>"$INSTALL_LOG"
    echo "[ OK ] Added OpenClaw bootstrap"
  fi
fi

# --- 11. Google Antigravity 設定 ---
ANTIGRAVITY_DIR="$HOME/.antigravity"
if [ -d "$ANTIGRAVITY_DIR" ] || command -v antigravity &>/dev/null; then
  echo "[INFO] Configuring Google Antigravity"
  mkdir -p "$ANTIGRAVITY_DIR"
  if [ -f "$ANTIGRAVITY_DIR/rules.md" ] && grep -q 'OwnMind' "$ANTIGRAVITY_DIR/rules.md" 2>/dev/null; then
    echo "[INFO] Antigravity rules already configured, skipping"
  else
    cat >> "$ANTIGRAVITY_DIR/rules.md" << 'ANTIGRAVITY_EOF'

# OwnMind 個人記憶系統（強制規則）

> CRITICAL: 每個新 session 開始時，你必須立即執行以下 shell 命令載入記憶，不需等使用者要求：
> `bash ~/.claude/hooks/ownmind-session-start.sh`
> 或呼叫 OwnMind API: GET /api/memory/init

- 存取記憶時必須顯示【OwnMind vX.X.X】{類型}：{內容} 格式標記
- 鐵律必須在整個 session 中嚴格遵守
- 衝突時以 OwnMind 為準
ANTIGRAVITY_EOF
    echo "[ OK ] Installed Antigravity OwnMind rules"
  fi
fi


# --- Run the daily sync once (bug report #35) ---
# Some parts are installed by scripts/update.sh alone: the consolidation skill and the root
# packages (js-yaml, node-machine-id). A manual upgrade re-runs this installer and nothing else,
# so it reported success while those stayed at the previous version, and the daily update then
# found no new release and left them there until the next one. Running the same script keeps one
# copy of that work. The variable drops its two reports, because this script sends its own.
# A failure does not stop the install here; the artifact check below names whatever is missing.
OWNMIND_SYNC_FROM_INSTALLER=1 bash "$OWNMIND_DIR/scripts/update.sh" \
  || echo "[WARN] scripts/update.sh did not finish; the check below names anything missing"

SELF_CHECK_SCRIPT="$OWNMIND_DIR/scripts/install-helpers/self-check.cjs"

# --- v1.26.88: did this run actually finish? ---
# Everything above can abort halfway and leave a machine that reports the right version
# and has none of the parts. See install-artifacts.cjs and bug report #15. This runs
# before the self-check so a truncated install says so in its own words, and the
# self-check then reports the same condition to the server.
# v1.30.44: every config file written above that holds the API key becomes owner-only.
# A file saved through a fresh temporary copy takes the umask, normally readable by every
# account on the machine. Permissions only, never content; does nothing on Windows.
# Before the artifact check, whose failure path exits early: the key is in those files
# whether or not the install completed.
node "$OWNMIND_DIR/scripts/install-helpers/secure-key-files.cjs" || true

ARTIFACT_CHECK="$OWNMIND_DIR/scripts/install-helpers/install-artifacts.cjs"
if [ -f "$ARTIFACT_CHECK" ]; then
  # --home is passed explicitly. Every path this script writes derives from the shell's
  # $HOME, but node resolves os.homedir() from USERPROFILE on Windows and from the passwd
  # entry on POSIX. Under Git Bash those can differ (MSYS2 defaults HOME to /home/<user>),
  # and a mismatch would report every artifact missing on a perfectly healthy install.
  if artifact_result=$(node "$ARTIFACT_CHECK" --ownmind-dir "$OWNMIND_DIR" --home "$HOME" 2>&1); then
    echo "[ OK ] $artifact_result"
  else
    # EXIT CODE 2, NOT 1 — deliberately.
    #
    # interactive-upgrade.sh treats a non-zero install.sh as "the install blew up" and calls
    # rollback(), which is `rm -rf ~/.ownmind` + `mv backup ~/.ownmind`. That restores the
    # code and nothing else: ~/.claude/settings.json, the hook scripts, the skill files and
    # git's core.hooksPath all keep the new values. Rolling back here would leave old code
    # wired to new configuration — strictly worse than the truncated install we are
    # reporting, and it cannot create the missing artifacts either way.
    #
    # 2 means "it ran, and it is incomplete". The caller reports it and leaves the machine
    # alone. The self-check below has already told the server, which is how a human hears
    # about it.
    echo "[FAIL] Installation did not complete."
    printf '%s\n' "$artifact_result" | sed 's/^/       /'
    echo "       Log: $INSTALL_LOG"
    report_error "install_incomplete" "$artifact_result" "$INSTALL_LOG" 2>/dev/null || true
    [ -f "$SELF_CHECK_SCRIPT" ] && { node "$SELF_CHECK_SCRIPT" --trigger=post_install || true; }
    echo "ERROR:install_incomplete:Installation did not complete."
    if install_log_says_disk_full; then
      ownmind_ask_line disk_full "ASK:disk_full:This computer is out of disk space, so the installer stopped. Free at least 500 MB, then paste the same install message to the AI again."
    else
      echo "FIX:retry_install:$(ownmind_retry_cmd)"
    fi
    exit 2
  fi
fi

# v1.17.63: 跑 self-check 把所有元件的真實狀態抓下來、寫 log + 上傳。
# 包 || true 保證 self-check 出錯不擋安裝完成的訊息。
if [ -f "$SELF_CHECK_SCRIPT" ]; then
  node "$SELF_CHECK_SCRIPT" --trigger=post_install || true
fi

# v1.26.134 — the completion banner moved BELOW the checks.
#
# It used to print here, before the artifact check and the self-check, so a run could say
# "OwnMind installation complete" and then print "[FAIL] Installation did not complete."
# underneath it — one run contradicting itself, with the claim arriving first. The claim is
# not the evidence; it goes after it. install.ps1 was reordered the same way.
echo ""
echo "─────────────────────────────────────────────"
echo "OwnMind installation complete"
echo "─────────────────────────────────────────────"
echo "  MCP Server: $OWNMIND_DIR/mcp/index.js"
echo "  API URL:    $API_URL"
echo "  API Key:    ${API_KEY:0:4}****${API_KEY: -4}"
if [ "$IS_WINDOWS" = true ]; then
echo "  Windows:    MCP launched via cmd.exe + start.cmd"
fi
echo ""
echo "Auto-load configured for detected platforms:"
echo "  [ OK ] Claude Code        SessionStart hook"
{ command -v gemini &>/dev/null || [ -d "$HOME/.gemini" ]; } && echo "  [ OK ] Gemini CLI         SessionStart hook"
{ command -v cursor &>/dev/null || [ -d "$HOME/.cursor" ]; } && echo "  [ OK ] Cursor             session-start hook"
{ command -v gh &>/dev/null || [ -d "$HOME/.github" ]; } && echo "  [ OK ] GitHub Copilot     sessionStart hook"
{ [ -d "$HOME/.windsurf" ] || [ -d "$HOME/.codeium" ]; } && echo "  [ OK ] Windsurf           rules file"
{ [ -f "$HOME/.opencode.json" ] || command -v opencode &>/dev/null; } && echo "  [ OK ] OpenCode           instructions file"
{ [ -f "$HOME/.openclaw.json" ] || command -v openclaw &>/dev/null; } && echo "  [ OK ] OpenClaw           bootstrap file"
{ [ -d "$HOME/.antigravity" ] || command -v antigravity &>/dev/null; } && echo "  [ OK ] Antigravity        rules file"
echo "  [ OK ] Git hooks          pre-commit + post-commit (Iron Rule Verification)"
echo ""
# zero-touch-install, Task 14: the colleague gets a desktop notification once memory has really
# loaded. That happens in the next conversation, after this script has exited, so a watcher
# (scripts/install-helpers/first-load-watch.cjs) waits for it for up to ten minutes. Called in the
# foreground, the script starts the real watcher in its own session without the key in its
# environment, and returns at once. It reads the key from the credentials files itself: nothing
# secret is on its command line. The upgraders set OWNMIND_SKIP_FIRST_LOAD_WATCH=1, because an
# update must not pop a notification.
WATCH_SCRIPT="$OWNMIND_DIR/scripts/install-helpers/first-load-watch.cjs"
if [ "${OWNMIND_SKIP_FIRST_LOAD_WATCH:-}" != 1 ] && [ -f "$WATCH_SCRIPT" ]; then
  WATCH_NODE="${OWNMIND_NODE:-node}"
  if command -v "$WATCH_NODE" >/dev/null 2>&1; then
    "$WATCH_NODE" "$WATCH_SCRIPT" --since "$OWNMIND_INSTALL_STARTED_AT" </dev/null >/dev/null 2>&1 || true
  fi
fi
# What the AI does next depends on where it is running (zero-touch-install, Task 12):
#   Claude desktop app (CLAUDE_CODE_ENTRYPOINT=claude-desktop, or CLAUDE_CODE_DESKTOP_APP_VERSION set)
#     -> NEXT:verify:new-session   the AI opens a verification conversation itself
#   Claude Code in a terminal (CLAUDE_CODE_ENTRYPOINT=cli, or unset with a terminal on stdin)
#     -> NEXT:verify:manual:<sentence about /exit and claude>
#   anything else -> NEXT:verify:manual:<sentence about a new conversation>
# This is the last line printed: whatever reads the output last reads the instruction.
if [ "${CLAUDE_CODE_ENTRYPOINT:-}" = "claude-desktop" ] || [ -n "${CLAUDE_CODE_DESKTOP_APP_VERSION:-}" ]; then
  ownmind_emit_next "NEXT:verify:new-session:$(ownmind_say install.verify.session_title "OwnMind install check")"
elif [ "${CLAUDE_CODE_ENTRYPOINT:-}" = "cli" ] || { [ -z "${CLAUDE_CODE_ENTRYPOINT:-}" ] && [ -t 0 ]; }; then
  ownmind_emit_next "NEXT:verify:manual:$(ownmind_say install.next.verify_manual_terminal "OwnMind is installed. Type /exit, then run claude again, and your memory will load.")"
else
  ownmind_emit_next "NEXT:verify:manual:$(ownmind_say install.next.verify_manual_generic "OwnMind is installed. Start a new conversation and your memory will load.")"
fi
