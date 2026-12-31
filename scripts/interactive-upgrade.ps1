# OwnMind 互動式升級 script — Windows PowerShell (v1.17.0 P5, v1.17.66 hardened)
#
# 用法：powershell -ExecutionPolicy Bypass -File ~/.ownmind/scripts/interactive-upgrade.ps1
# stdout 格式與 bash 版相同（INFO / OK / ERROR / ASK 前綴）
#
# v1.17.66 變更（Alice / Bob Windows 升級失敗劇本）：
#   1. 三處 bash 改走 Find-GitBash helper（避開 System32\bash.exe WSL relay）
#   2. 所有 Out-File / 重導向加 -Encoding utf8（避免 UTF-16 BOM 中文 garbled）
#   3. 流程包進 try/finally，self-check.cjs 觀測在 finally 區塊保證執行（IR-038）
#   4. verify_local 失敗不再連帶 Rollback — verify 是事後體檢，不擋升級

Set-StrictMode -Version Latest
Set-ExecutionPolicy -Scope Process Bypass -Force -ErrorAction SilentlyContinue

# 環境正規化（v1.17.9, 回報者 Bob）— Git Bash / MSYS 會把 $HOME 污染成 /c/Users/xxx
if ($env:USERPROFILE -and ($HOME -ne $env:USERPROFILE)) {
  Set-Variable -Name HOME -Value $env:USERPROFILE -Force -Scope Global -ErrorAction SilentlyContinue
}

$OwnMindDir = Join-Path $HOME ".ownmind"
# A machine with no Node of its own runs the private one in runtime\current; no other PATH has it.
if (Test-Path "$OwnmindDir\runtime\current\node.exe") { $env:Path = "$OwnmindDir\runtime\current;$env:Path" }
$Ts = Get-Date -Format "yyyyMMdd-HHmmss"
$BackupDir = Join-Path $HOME ".ownmind.bak.$Ts"
# v1.26.98 — the log lives OUTSIDE $OwnMindDir, matching interactive-upgrade.sh (bug #15).
# Rollback is `Remove-Item -Recurse -Force $OwnMindDir` followed by `Move-Item`, so while this
# file lived under $OwnMindDir\logs\ every failure message that said "see $LogFile" named a
# file the same function had just deleted. The .sh side moved in v1.26.88; the Windows side
# was left behind, which is why the Windows half of the team still had no readable log.
$LogDir = Join-Path $HOME ".ownmind-logs"
try { New-Item -ItemType Directory -Force -Path $LogDir -ErrorAction Stop | Out-Null }
catch { $LogDir = [System.IO.Path]::GetTempPath() }
# v1.26.98 — $OwnMindDir\logs is no longer where this script logs, but the upgrade-complete
# beacon still spools into it, and [System.IO.File]::AppendAllText throws rather than creating
# a missing parent. Moving $LogDir out took the `New-Item` that used to make it, so the spool
# would have started failing silently. The .sh side keeps its own `mkdir -p` for the same
# reason (IR-022).
try { New-Item -ItemType Directory -Force -Path (Join-Path $OwnMindDir "logs") -ErrorAction Stop | Out-Null } catch { }
$LogFile = Join-Path $LogDir "upgrade-$Ts.log"

function Step($code, $msg) { Write-Host "INFO:${code}:$msg" }
function OK($code, $msg)   { Write-Host "OK:${code}:$msg" }
# v1.17.66 review fix — Fail 改成 throw（不直接 exit）。
# 為什麼：PowerShell 5.1/7.x 在 try block 內遇到 `exit` 時，finally 不一定會跑
# （MS docs 說會跑，但實測有 bug 報告）。改成 throw + 外層 catch + finally
# 確保 self-check 觀測一定執行（IR-038）。
# v1.17.85 IR-038：throw 前統一補 fallback Report-Error，避免漏網的 Fail path
# 沒留觀測資料（對應 .sh 的 FAIL 修法、保持兩端對稱 IR-022）。kind 帶
# _terminal 後綴讓 admin 區別「終點觀測」vs caller 先 call 的「_step 級觀測」。
function Fail($code, $msg) {
  try {
    if (Get-Command Report-Error -ErrorAction SilentlyContinue) {
      Report-Error -Kind "upgrade_failed_terminal_$code" -Detail "${msg}: $(Get-LastLogLines $LogFile)" -ContextFile $LogFile
    }
  } catch { }
  throw "ERROR:${code}:$msg"
}

New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

# v1.17.79 — 載入 report-error helper（IR-038）
$reportErrorHelper = Join-Path $OwnMindDir 'scripts\install-helpers\report-error.ps1'
if (Test-Path $reportErrorHelper) {
  . $reportErrorHelper
} else {
  function Report-Error { param($Kind, $Detail, $ContextFile = "") }
}

# v1.17.84 — Windows file-lock detection（vin-windows-test 第七輪）
# OwnMind MCP node process 持有 ~/.ownmind/mcp/node_modules/*.js handle 時，
# git pull / npm install 會吃 EBUSY / EACCES。掃 log 找 lock pattern，中了就改錯誤碼為
# file_locked 並給明確提示。
# v1.26.98 — 'it is in use' added. PowerShell's own wording when Remove-Item cannot delete a
# locked directory is "Cannot remove the item at '...' because it is in use.", which matched
# none of the previous patterns. Measured on TANK, 2026-08-07.
$script:FileLockPattern = 'EBUSY|EACCES|EPERM|Permission denied|in use by another|another process|file is locked|resource busy|access is denied|it is in use|being used by another'

# v1.26.98 — what the failing command actually said, folded onto one line for Detail.
#
# Every Report-Error call below passed a hand-written guess ("git pull --ff-only failed
# (network or non-ff merge)"), and that guess is the same sentence whether the remote was
# unreachable, the branch had diverged, or a file was locked. On 2026-08-07 DESKTOP-MEMBER7
# failed a pull and nobody could say why, because the guess was the only record of it.
#
# The log file is already passed as ContextFile, but that report arrived with an empty
# context and we have no way to reproduce the Windows path from here. Detail is a plain
# string that is known to arrive, so the reason goes there too. Mirrors last_log_lines in
# interactive-upgrade.sh, including the 300-character cap.
$script:ReasonMaxChars = 300
function Get-LastLogLines {
  param([string]$LogPath = "")
  if (-not $LogPath -or -not (Test-Path $LogPath)) { return "no log file" }
  try {
    $lines = Get-Content $LogPath -Tail 5 -ErrorAction Stop
  } catch { return "log unreadable" }
  if (-not $lines) { return "log empty" }
  # Control characters stripped: a newline here produces a line that is not valid JSON and
  # the whole report is dropped on arrival.
  $text = ($lines -join "|") -replace '[\x00-\x1f]', ' '
  if ($text.Length -gt $script:ReasonMaxChars) { $text = $text.Substring(0, $script:ReasonMaxChars) }
  return $text
}

function Test-FileLockError {
  param([string]$LogPath)
  if (-not (Test-Path $LogPath)) { return $false }
  return $null -ne (Select-String -Path $LogPath -Pattern $script:FileLockPattern -CaseSensitive:$false -Quiet)
}

# Same test against an in-memory string (an exception message), not a file on disk.
# v1.26.98 — collapse a captured command's output to a single capped line.
#
# `git pull 2>&1` does not give strings: PowerShell wraps native stderr in ErrorRecord
# objects, and `Out-String` renders those across several lines. That text then goes into
# `Write-Host "ERROR:<code>:<message>"`, and the caller reading this script parses one line
# at a time — so a multi-line message silently breaks the contract the header documents.
# ForEach-Object ToString takes the message itself rather than the formatted record.
function ConvertTo-OneLine {
  param($InputObject)
  if ($null -eq $InputObject) { return "no detail captured" }
  $text = (@($InputObject) | ForEach-Object { $_.ToString() }) -join "|"
  $text = ($text -replace '[\x00-\x1f]', ' ').Trim()
  if ([string]::IsNullOrWhiteSpace($text)) { return "no detail captured" }
  if ($text.Length -gt $script:ReasonMaxChars) { $text = $text.Substring(0, $script:ReasonMaxChars) }
  return $text
}

function Test-FileLockErrorText {
  param([string]$Text)
  if ([string]::IsNullOrEmpty($Text)) { return $false }
  return $Text -imatch $script:FileLockPattern
}

# --- runtime\current is a directory junction to the private Node (ensure-node-runtime.ps1) ---
# Windows PowerShell 5.1's Remove-Item -Recurse and Copy-Item -Recurse FOLLOW junctions. The
# junction's target is absolute (...\.ownmind\runtime\node-vX), so in a tree set aside beside the
# live one (.ownmind.prev, .ownmind.broken.*) it names the LIVE Node: a recursive delete of that
# tree deletes the Node every hook runs on, and a recursive copy duplicates it as a real folder.
# Every recursive delete or copy of such a tree goes through the two functions below, which take
# the junction out first and put it back with the same target.
function Get-OwnMindPathAttributes {
  param([string]$Path)
  try { return [System.IO.File]::GetAttributes($Path) } catch { return $null }
}
function Test-OwnMindReparsePoint {
  param([string]$Path)
  $attrs = Get-OwnMindPathAttributes -Path $Path
  return ($null -ne $attrs -and ($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
}
function Get-OwnMindLinkTarget {
  param([string]$Path)
  try {
    $target = @((Get-Item -LiteralPath $Path -Force -ErrorAction Stop).Target)
    if ($target.Count -gt 0 -and $target[0]) { return [string]$target[0] }
  } catch { }
  return ''
}
function Remove-OwnMindTreeSafe {
  param([string]$Path)
  $link = Join-Path $Path 'runtime\current'
  # Directory.Delete without recursion removes the junction itself, never what it points at.
  if (Test-OwnMindReparsePoint -Path $link) { [System.IO.Directory]::Delete($link) }
  Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction Stop
}
function Copy-OwnMindTreeSafe {
  param([string]$From, [string]$To)
  $link = Join-Path $From 'runtime\current'
  $target = ''
  if (Test-OwnMindReparsePoint -Path $link) {
    $target = Get-OwnMindLinkTarget -Path $link
    [System.IO.Directory]::Delete($link)
  }
  try {
    Copy-Item -Recurse -Path $From -Destination $To
  } finally {
    if ($target) {
      try { New-Item -ItemType Junction -Path $link -Value $target -ErrorAction Stop | Out-Null } catch { }
      $copied = Join-Path $To 'runtime\current'
      if ((Test-Path -LiteralPath (Join-Path $To 'runtime')) -and $null -eq (Get-OwnMindPathAttributes -Path $copied)) {
        try { New-Item -ItemType Junction -Path $copied -Value $target -ErrorAction Stop | Out-Null } catch { }
      }
    }
  }
}

# --- v1.17.66 Self-check 觀測管道保證執行（IR-038） ---
# 用 try { 主流程 } catch { 印錯記 exit code } finally { 跑 self-check }
# 確保升級任何階段失敗，server 都能收到當下狀態 + 7 項本機 check + env。
$script:selfCheckRan = $false
$script:exitCode = 0
function Run-SelfCheckOnce {
  if ($script:selfCheckRan) { return }
  $script:selfCheckRan = $true
  $selfCheckScript = Join-Path $OwnMindDir 'scripts\install-helpers\self-check.cjs'
  if (Test-Path $selfCheckScript) {
    try { & node $selfCheckScript --trigger=post_upgrade } catch { }
  }
}

try {

# --- 0. Pre-check ---
Step "check" "Checking OwnMind directory"
if (-not (Test-Path $OwnMindDir)) { Fail "no_ownmind" "$OwnMindDir not found; run install.ps1 for fresh install" }
# ARCHIVE_MODE: an install unpacked from a release archive by bootstrap on a machine without git
# (a .release file and no .git). It updates from the OwnMind server through
# shared\archive-update-cli.mjs, which stages the new release, swaps its code entries in (runtime\
# and the other runtime state are never moved) and re-runs install.ps1; steps 1-4 below (backup, pull, npm, install re-run) are the git checkout's version
# of that, and are skipped. bootstrap.ps1 delegates archive installs here only while this file
# contains the literal ARCHIVE_MODE.
# A swap journal without .release counts too: an update stopped part-way is resumed here.
$ArchiveMode = (-not (Test-Path (Join-Path $OwnMindDir ".git"))) -and ((Test-Path (Join-Path $OwnMindDir ".release")) -or (Test-Path (Join-Path $OwnMindDir ".swap-journal.json")))
$ArchiveSwapped = $false
if (-not $ArchiveMode -and -not (Test-Path (Join-Path $OwnMindDir ".git"))) { Fail "no_git" "$OwnMindDir is not a git repo" }

# #98 — before the backup, not after it. A machine with no `git` on PATH used to reach here,
# copy the whole of ~/.ownmind aside, and then die on the first git call with PowerShell's raw
# "command not found" text: no ERROR: line, no Report-Error, and a .ownmind.bak.* directory
# left behind protecting an upgrade that never started. The check below reports every missing
# requirement at once and stops while nothing has been touched.
#
# The `.git` test above asks whether the directory is a repository. It has never asked whether
# the git executable exists, and those are different questions.
$preflightHelper = Join-Path $OwnMindDir 'scripts\install-helpers\preflight.ps1'
if (Test-Path $preflightHelper) {
  . $preflightHelper
  if (-not (Assert-OwnMindRequirements -Stage 'upgrade')) {
    Fail "preflight" "This machine is missing something OwnMind needs; nothing was changed"
  }
} else {
  Step "check" "preflight.ps1 is not in this checkout; skipping the environment check"
}

$apiKey = ""
$apiUrl = ""
# Set by step 4 when the installer ran to the end with parts missing; read before "Upgrade complete".
$script:InstallIncomplete = $false

# The daily sync, then the completeness list: for the two paths below that do not run the installer.
# update.ps1 reports success whatever its steps did, so the machine is asked (bug report #35).
function Test-SyncComplete {
  $env:OWNMIND_SYNC_FROM_INSTALLER = '1'
  & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $OwnMindDir "scripts\update.ps1") 2>&1 | Out-File -Append $LogFile -Encoding utf8
  Remove-Item Env:OWNMIND_SYNC_FROM_INSTALLER -ErrorAction SilentlyContinue
  & node (Join-Path $OwnMindDir "scripts\install-helpers\install-artifacts.cjs") --ownmind-dir $OwnMindDir --home $HOME 2>&1 | Out-File -Append $LogFile -Encoding utf8
  return ($LASTEXITCODE -eq 0)
}

if ($ArchiveMode) {
  # --- 1-4 (archive install). The update stages the new release in $OwnMindDir\.next and swaps
  # code entries only (mcp, hooks, scripts, ...); runtime\ (where node.exe may be running) and
  # the other runtime state are never moved. The previous release's code is kept in .prev.
  $archiveRelease = "$(Get-Content -LiteralPath (Join-Path $OwnMindDir '.release') -TotalCount 1 -Encoding UTF8 -ErrorAction SilentlyContinue)".Trim()
  Step "archive_mode" "Archive install ($archiveRelease); updating from the OwnMind server instead of git"
  # Step 7 dismisses the upgrade broadcasts with these.
  $claudeSettings = Join-Path $env:USERPROFILE ".claude\settings.json"
  if (Test-Path $claudeSettings) {
    try {
      $settings = Get-Content $claudeSettings -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($settings.mcpServers -and $settings.mcpServers.ownmind -and $settings.mcpServers.ownmind.env) {
        $apiKey = $settings.mcpServers.ownmind.env.OWNMIND_API_KEY
        $apiUrl = $settings.mcpServers.ownmind.env.OWNMIND_API_URL
      }
    } catch { }
  }
  # Not inside a folder whose code is about to be swapped; popped after step 6 as the checkout's is.
  Push-Location $HOME
  $archiveOut = & node (Join-Path $OwnMindDir 'shared\archive-update-cli.mjs') --dir $OwnMindDir 2>&1
  $archiveOut | Out-File -Append $LogFile -Encoding utf8
  # stdout lines arrive as strings, stderr lines as ErrorRecords; the result is the last string.
  $archiveResult = "$($archiveOut | Where-Object { $_ -is [string] } | Select-Object -Last 1)".Trim()
  if ($archiveResult -match '^UPDATED (.+)$') {
    $ArchiveSwapped = $true
    $BackupDir = Join-Path $OwnMindDir ".prev"
    OK "archive_update" "Updated $archiveRelease -> $($Matches[1]); install.ps1 re-ran from the new release"
  } elseif ($archiveResult -match '^CURRENT (.+)$') {
    OK "archive_update" "Already on the server's release ($($Matches[1]))"
    # Nothing was replaced, so no installer ran: repair what an earlier run left missing or old.
    if (Test-SyncComplete) { OK "install" "Skills, hooks and packages are up to date" }
    else {
      $script:InstallIncomplete = $true
      Step "install" "Parts are missing or out of date - see $LogFile"
    }
  } elseif ($archiveResult -match '^FAILED (swap_pending|swap)$') {
    # Part of the code may already be swapped; the journal lets the next run continue from there.
    Report-Error -Kind "upgrade_file_locked" -Detail "archive swap stopped: $(Get-LastLogLines $LogFile)" -ContextFile $LogFile
    Pop-Location
    Fail "file_locked" "Files in $OwnMindDir are in use by another process (likely Claude Code); the update stopped and the next run continues where it stopped. Close Claude Code completely, then re-run upgrade."
  } elseif ($archiveResult -eq 'FAILED reconfigure') {
    Report-Error -Kind "upgrade_archive_install_failed" -Detail "install.ps1 failed after the swap: $(Get-LastLogLines $LogFile)" -ContextFile $LogFile
    Pop-Location
    Fail "install" "The new release is in place but install.ps1 failed (see $LogFile); the next update re-runs it. The previous release's code is in $OwnMindDir\.prev"
  } else {
    $shown = if ($archiveResult) { $archiveResult } else { 'no output' }
    Report-Error -Kind "upgrade_archive_failed" -Detail "archive update failed (${shown}): $(Get-LastLogLines $LogFile)" -ContextFile $LogFile
    Pop-Location
    Fail "archive_update" "Archive update failed ($shown); nothing was changed. See $LogFile"
  }
} else {
# --- 1-4: a git checkout. Not indented, so the history of these steps stays readable.

# --- 1. Backup ---
Step "backup" "Backing up to $BackupDir"
try { Copy-OwnMindTreeSafe -From $OwnMindDir -To $BackupDir; OK "backup" "Backup complete" }
catch { Fail "backup_failed" "Backup failed: $_" }

# v1.26.98 — Rollback used to swallow its own failure: the catch printed one line and
# execution continued, with no flag and no report. Every caller then emitted a hard-coded
# "backup restored", so the user was told the machine had been restored when it had not.
# Fail() forwards that same string to the server as the Detail of upgrade_failed_terminal_*,
# which means the diagnostic record admins read was asserting a restore that never happened.
#
# On Windows this is the common case, not an exotic one: Remove-Item cannot delete
# $OwnMindDir while the MCP node process (or Claude Code itself) holds a handle under
# mcp\node_modules — precisely the condition Test-FileLockError was written for, which had
# never been wired into this path. Observed on TANK, 2026-08-07:
#   ERROR:rollback_failed:Cannot remove the item at 'C:\Users\Vin\.ownmind' because it is in use.
#   ERROR:git_pull:git pull failed; backup restored
#
# Rollback now records what actually happened; RollbackNote renders it for the caller.
$script:RollbackFailed = $false

# v1.26.98 — keep a copy of the error reporter outside $OwnMindDir and point the helper at it.
# Rollback deletes that directory; if the move then fails, the reporter it would use has just
# been deleted too, and Report-Error returns having written nothing. See report-error.ps1.
$reportHelperSrc = Join-Path $OwnMindDir "scripts\install-helpers\report-error.cjs"
if (Test-Path $reportHelperSrc) {
  try {
    Copy-Item -Path $reportHelperSrc -Destination (Join-Path $LogDir "report-error.cjs") -Force -ErrorAction Stop
    $env:OWNMIND_REPORT_HELPER = Join-Path $LogDir "report-error.cjs"
  } catch { }
}

function Rollback {
  Step "rollback" "Restoring backup $BackupDir -> $OwnMindDir"
  $script:RollbackFailed = $false
  try {
    Remove-OwnMindTreeSafe -Path $OwnMindDir
    Move-Item -Path $BackupDir -Destination $OwnMindDir -ErrorAction Stop
    OK "rollback" "Restored previous version"
  } catch {
    $script:RollbackFailed = $true
    $detail = ConvertTo-OneLine $_
    $kind = if (Test-FileLockErrorText $detail) { "rollback_file_locked" } else { "rollback_failed" }
    Write-Host "ERROR:${kind}:$detail"
    try { Report-Error -Kind "upgrade_$kind" -Detail "Rollback failed: $detail" -ContextFile $LogFile } catch { }
  }
}

# The tail every rollback caller appends to its failure message, so the message describes the
# machine's real state instead of the state the rollback was supposed to produce.
function RollbackNote {
  if ($script:RollbackFailed) {
    return "ROLLBACK ALSO FAILED - $OwnMindDir may be half-updated and the backup is still at $BackupDir. Close Claude Code completely, then restore it manually"
  }
  return "backup restored"
}

# --- 2. git pull ---
# v1.17.79：先偵測 dirty working tree（user 的 AI 助手手動編輯 OwnMind 內檔很常見），
# dirty 就 Report-Error + git fetch + reset --hard origin/main 強制對齊（backup 保險絲已先做）。
# 真實案例：vin-windows-test 的 AI 編輯 mcp/start.cmd 加 fallback，下次 git pull --ff-only
# 直接被 reject、整個升級卡住，server 完全沒紀錄。
Step "pull" "Pulling latest OwnMind"
Push-Location $OwnMindDir

# v1.26.98 — the `2>$null` here turned a broken git into a silent "clean tree" (IR-002).
# `git status --porcelain` prints nothing when the tree is clean AND prints nothing when git
# itself dies, so an empty $dirty was ambiguous — and the ambiguity always resolved the unsafe
# way, straight into `git pull --ff-only` on a tree whose state was never established.
# The exit code is the only thing that separates the two cases, so check it.
# Prompted by a real observation on a Windows 10 box (git 2.54.0.windows.1) where
# `git status --porcelain` exited -1073741674 (0xC0000096) with no output on stdout or stderr,
# in a fresh empty repo as well as in ~/.ownmind, while add / diff / log / push all worked.
# The root cause was not established and is not the point: whatever makes git fail, an empty
# string must not be read as a verdict about the working tree.
# stderr is deliberately left alone rather than merged into $dirty: git emits CRLF warnings
# there, and folding those into the value would make a clean tree look dirty and trigger an
# unnecessary reset --hard.
#
# v1.26.144 — `--untracked-files=no`. The branch below answers a dirty tree with
# `git reset --hard`, and reset acts on tracked files only: an untracked path is still
# there when it finishes, so it chooses the destructive branch again on the next upgrade,
# and the one after that. One member's machine has reported `tree: ?? standards/` on every
# upgrade for exactly this reason. `bin/` and `reports/` are ours and are now ignored, so
# they leave status entirely; a path like `standards/` is neither, and the listing below
# keeps it visible in the log. Neither overwrites anything any more.
$statusErr = "$LogFile.status"
$dirty = git status --porcelain --untracked-files=no 2>$statusErr
$statusCode = $LASTEXITCODE
if (Test-Path $statusErr) { Get-Content $statusErr -ErrorAction SilentlyContinue | Out-File -Append $LogFile -Encoding utf8 }
if ($statusCode -ne 0) {
  # Reporting only the exit code repeats the mistake this release is about; keep what git said.
  $statusSaid = ConvertTo-OneLine (Get-Content $statusErr -ErrorAction SilentlyContinue)
  Report-Error -Kind "upgrade_git_status_failed" -Detail "git status --porcelain exited ${statusCode}: $statusSaid" -ContextFile $statusErr
  Pop-Location
  # No Rollback: nothing has been modified yet, so restoring would only risk the file-lock
  # failure above for no gain. The backup copy stays put for sweep-old-backups to retire.
  Fail "git_status" "git status failed (exit $statusCode); the working tree state could not be established, so the upgrade stopped before changing anything. Check the local git installation, then re-run."
}
# Recorded, not acted on. Whoever reads an upgrade log still gets to see what else is in
# the directory; the decision above is not theirs to make.
# -match, not -like: in -like a `?` is a single-character wildcard, so '??*' would match
# every status line rather than the untracked ones.
$untracked = git status --porcelain --untracked-files=normal 2>$null | Where-Object { $_ -match '^\?\?' }
if ($untracked) {
  "[info] untracked paths present (not touched by this upgrade):" | Out-File -Append $LogFile -Encoding utf8
  $untracked | Out-File -Append $LogFile -Encoding utf8
}
if ($dirty) {
  Step "pull_dirty" "Working tree has uncommitted changes; auto-aligning to the newest release (backup already saved)"
  $dirtyLog = "$LogFile.dirty"
  $dirty | Out-File -FilePath $dirtyLog -Encoding utf8
  Report-Error -Kind "upgrade_dirty_tree" -Detail "tracked files modified (git status --porcelain --untracked-files=no non-empty); auto reset --hard to the newest release; tree: $(Get-LastLogLines $dirtyLog)" -ContextFile $dirtyLog
  # v1.30.48: the newest release tag on main, not main's tip (update-to-release.mjs).
  # stderr is captured with the output and written as UTF-8: `2>>` in PowerShell 5.1 appends
  # UTF-16 into a log that is otherwise UTF-8.
  $relOut = & node scripts/install-helpers/update-to-release.mjs --print 2>&1
  $relCode = $LASTEXITCODE
  $relOut | Out-File -Append $LogFile -Encoding utf8
  $release = "$($relOut | Where-Object { $_ -is [string] } | Select-Object -Last 1)".Trim()
  if ($relCode -eq 0 -and $release -match '^v\d') {
    # A checkout already ahead of the release only loses its edits; it is not moved back.
    $alignTo = "refs/tags/$release"
    git merge-base --is-ancestor $alignTo HEAD
    if ($LASTEXITCODE -eq 0) { $alignTo = "HEAD" }
    git reset --hard $alignTo 2>&1 | Out-File -Append $LogFile -Encoding utf8
  } else {
    $global:LASTEXITCODE = 1
  }
  if ($LASTEXITCODE -ne 0) {
    Report-Error -Kind "upgrade_git_pull_failed" -Detail "fetch + reset --hard to release '$release' failed: $(Get-LastLogLines $LogFile)" -ContextFile $LogFile
    Pop-Location
    Rollback
    Fail "git_pull" "Force-align failed (network or permissions); $(RollbackNote)"
  }
  OK "pull" "Force-aligned to $release (dirty changes overwritten; previous state in backup)"
} else {
  # v1.30.48: the newest release tag on main, not main's tip. A checkout already ahead of it
  # stays put (CURRENT); NO_RELEASE changes nothing.
  $pullOut = & node scripts/install-helpers/update-to-release.mjs 2>&1
  # Capture the exit code before anything else runs.
  $pullCode = $LASTEXITCODE
  # v1.26.98 — $pullOut used to be captured and then dropped on the floor: it was never written
  # to $LogFile and never reached the server. That is why the 2026-08-07 19:26 failure produced
  # no upgrade log at all on Windows — nothing on this path ever wrote one. Writing it here is
  # what makes the log worth quoting; Get-LastLogLines below is what quotes it.
  $pullOut | Out-File -Append $LogFile -Encoding utf8
  if ($pullCode -ne 0) {
    # v1.26.144 — the one realistic failure here is an untracked file whose name a new
    # release has started tracking: --ff-only refuses rather than overwriting it. Naming the
    # untracked paths is what turns a stalled upgrade into one somebody can finish by hand.
    $untrackedNote = if ($untracked) { "; untracked: $($untracked -join ' ')" } else { "" }
    Report-Error -Kind "upgrade_git_pull_failed" -Detail "update to the newest release failed: $(Get-LastLogLines $LogFile)$untrackedNote" -ContextFile $LogFile
    Pop-Location
    Rollback
    Fail "git_pull" "Update failed; $(RollbackNote)"
  }
  OK "pull" "Update complete ($("$pullOut".Trim()))"
}

# --- 3. npm install (MCP) ---
$mcpDir = Join-Path $OwnMindDir "mcp"
if (Test-Path (Join-Path $mcpDir "package.json")) {
  Step "npm_install" "Updating MCP dependencies"
  Set-Location $mcpDir
  npm install --silent --ignore-scripts 2>&1 | Out-File -Append $LogFile -Encoding utf8
  if ($LASTEXITCODE -ne 0) {
    if (Test-FileLockError $LogFile) {
      Report-Error -Kind "upgrade_file_locked" -Detail "npm install hit file lock (likely Claude Code running): $(Get-LastLogLines $LogFile)" -ContextFile $LogFile
      Pop-Location
      Rollback
      Fail "file_locked" "Files in use by another process (likely Claude Code); $(RollbackNote). Close Claude Code completely, then re-run upgrade."
    }
    Report-Error -Kind "upgrade_npm_install_failed" -Detail "MCP npm install failed: $(Get-LastLogLines $LogFile)" -ContextFile $LogFile
    Pop-Location
    Rollback
    Fail "npm_install" "MCP npm install failed; $(RollbackNote)"
  }
  OK "npm_install" "MCP dependencies updated"
  Set-Location $OwnMindDir
}

# --- 4. Re-run install.ps1（從現有 ~/.claude/settings.json 讀 creds）---
#
# BUG FIX (v1.17.6): previously called `install.ps1 --update`, but install.ps1
# doesn't support `--update` — it parses $args[0] as API_KEY, so `--update`
# got treated as the key, leading to silent mis-configuration. Now mirrors
# the bash interactive-upgrade.sh pattern: read creds from settings.json
# and pass them as positional args.
Step "install" "Re-running install.ps1 (sync skills / hooks / scheduler)"
$installScript = Join-Path $OwnMindDir "install.ps1"
$claudeSettings = Join-Path $env:USERPROFILE ".claude\settings.json"
$apiKey = ""
$apiUrl = ""
if (Test-Path $claudeSettings) {
  try {
    $settings = Get-Content $claudeSettings -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($settings.mcpServers -and $settings.mcpServers.ownmind -and $settings.mcpServers.ownmind.env) {
      $apiKey = $settings.mcpServers.ownmind.env.OWNMIND_API_KEY
      $apiUrl = $settings.mcpServers.ownmind.env.OWNMIND_API_URL
    }
  } catch { }
}

if (-not (Test-Path $installScript)) {
  Step "install" "install.ps1 not found; skipping (structure abnormal, reinstall recommended)"
} elseif ([string]::IsNullOrEmpty($apiKey) -or [string]::IsNullOrEmpty($apiUrl)) {
  # This used to say the sync had run and run nothing (bug report #35).
  Step "install" "No existing credentials; running scripts\update.ps1 instead of install.ps1 to sync skills + hooks"
  if (Test-SyncComplete) { OK "install" "update.ps1 complete" }
  else {
    $script:InstallIncomplete = $true
    Step "install" "update.ps1 finished but parts are missing or out of date - see $LogFile"
  }
} else {
  # The key through the environment (install.ps1 reads OWNMIND_API_KEY when given no
  # arguments), not the command line. The URL travels the same way, since it is positional.
  $env:OWNMIND_API_KEY = $apiKey
  $env:OWNMIND_API_URL = $apiUrl
  # An upgrade must not pop the "memory has loaded" notification that a first install gets.
  $env:OWNMIND_SKIP_FIRST_LOAD_WATCH = '1'
  & powershell -ExecutionPolicy Bypass -File $installScript 2>&1 | Out-File -Append $LogFile -Encoding utf8
  $installStatus = $LASTEXITCODE
  Remove-Item Env:OWNMIND_API_KEY, Env:OWNMIND_API_URL, Env:OWNMIND_SKIP_FIRST_LOAD_WATCH -ErrorAction SilentlyContinue
  # Exit 2: it ran to the end and found parts missing. No Rollback, for the reason
  # interactive-upgrade.sh gives: it restores the code only, under configuration already rewritten.
  if ($installStatus -eq 2) {
    $script:InstallIncomplete = $true
    Report-Error -Kind "install_incomplete" -Detail "install.ps1 exited 2 (parts missing or out of date); not rolled back: $(Get-LastLogLines $LogFile)" -ContextFile $LogFile
    Step "install" "Installation finished but is incomplete - see $LogFile. Not rolled back"
  } elseif ($installStatus -ne 0) {
    Pop-Location
    Rollback
    Fail "install" "install.ps1 failed (see $LogFile); $(RollbackNote)"
  } else {
    OK "install" "Setup complete"
  }
}
} # end of steps 1-4 for a git checkout (ARCHIVE_MODE off)

# --- 5. Re-register Task Scheduler ---
$taskScript = Join-Path $OwnMindDir "scripts\windows\register-scanner-task.ps1"
if (Test-Path (Join-Path $OwnMindDir ".no-usage-scanner")) {
  # The owner turned usage collection off (issue #200): install.ps1 and the daily repair both
  # leave the task alone for this file, and this step used to register it again.
  Step "reschedule" "Usage collection is turned off (.no-usage-scanner); no scheduled task registered"
} elseif (Test-Path $taskScript) {
  Step "reschedule" "Re-registering Task Scheduler"
  & powershell -ExecutionPolicy Bypass -File $taskScript 2>&1 | Out-File -Append $LogFile -Encoding utf8
  if ($LASTEXITCODE -eq 0) { OK "reschedule" "Task Scheduler re-registered" }
  else {
    # v1.26.65 — 這裡以前印一句「upgrade itself complete」就繼續，最後回報升級成功。
    # 使用者看到綠燈，但用量收集已經停掉，而且沒有任何地方會講。member-5 因此斷了二十天。
    #
    # 不做 Rollback：檔案本身升級是好的，壞的只有排程。Fail 會 throw 並且送一筆
    # Report-Error 到 server，讓這件事在正式機留下紀錄，而不是只留在使用者螢幕上。
    Pop-Location
    Fail "reschedule" "Upgrade applied but the usage scanner schedule could not be registered; usage collection is stopped until it is (see $LogFile)"
  }
}

# --- 6. 驗測 + 清理 ---
# v1.17.66：bash 走 Find-GitBash helper 避開 WSL relay；
#           verify 失敗不再 Rollback（觀測 ≠ 升級成功與否的判定條件）
$verifyScript = Join-Path $OwnMindDir "scripts\verify-upgrade.sh"
if (Test-Path $verifyScript) {
  $findGitBashHelper = Join-Path $OwnMindDir 'scripts\windows\lib\find-git-bash.ps1'
  $bashExe = $null
  if (Test-Path $findGitBashHelper) {
    . $findGitBashHelper
    $bashExe = Find-GitBash
  }

  if (-not $bashExe) {
    # v1.26.99 — say which candidates were examined and why each was turned down. This line
    # used to read "Git Bash not found (install from https://git-scm.com/)" unconditionally,
    # which on a machine that has Git Bash is simply false, and it is the only output the
    # skipped verify produces. Get-GitBashSearchReport comes from the helper, so fall back
    # to a plain sentence when the helper itself is the thing that is missing.
    #
    # Folded through ConvertTo-OneLine like every other reported reason. The text is
    # assembled from exception messages and `bash --version` output, one per rejected
    # candidate: a newline in it makes the report invalid JSON and the whole thing is
    # dropped on arrival, and an unbounded length is the other way to lose it.
    $searchReport = if (Get-Command Get-GitBashSearchReport -ErrorAction SilentlyContinue) {
      Get-GitBashSearchReport
    } else {
      "find-git-bash.ps1 helper not present at $findGitBashHelper"
    }
    $searchSaid = ConvertTo-OneLine $searchReport
    Report-Error -Kind "upgrade_git_bash_not_usable" -Detail "verify skipped; $searchSaid" -ContextFile $LogFile
    Step "verify_local" "No usable Git Bash, skipping verify (upgrade continues) - $searchSaid"
  } else {
    Step "verify_local" "Verifying local components"
    & $bashExe $verifyScript --local 2>&1 | Out-File -Append $LogFile -Encoding utf8
    if ($LASTEXITCODE -eq 0) { OK "verify_local" "Local components present" }
    else { Step "verify_local" "Local verification failed (upgrade continues; self-check will observe)" }

    Step "verify_server" "Verifying server"
    & $bashExe $verifyScript --server 2>&1 | Out-File -Append $LogFile -Encoding utf8
    if ($LASTEXITCODE -eq 0) { OK "verify_server" "Server reachable" }
    else { Step "verify_server" "Server verification failed (possible network blip)" }

    Step "cleanup" "Cleaning up test data"
    & $bashExe $verifyScript --cleanup 2>&1 | Out-File -Append $LogFile -Encoding utf8 | Out-Null
    OK "cleanup" "Test data cleaned"
  }
}

Pop-Location

$pkg = Get-Content (Join-Path $OwnMindDir "package.json") -Raw -Encoding UTF8 | ConvertFrom-Json
$Version = $pkg.version

# --- 7. Dismiss 已過時的升級廣播（v1.17.18） ---
# 把 dismiss 從 AI skill 移到腳本（IR-027 邏輯卡控），對齊 .sh 行為。
if ($apiKey -and $apiUrl -and $Version) {
  Step "dismiss" "Dismissing stale upgrade broadcasts"
  try {
    $headers = @{
      "Authorization"     = "Bearer $apiKey"
      "X-Ownmind-Version" = "$Version"
    }
    $activeUrl = "$apiUrl/api/broadcast/active?tool=claude-code&client_version=$Version"
    $active = Invoke-RestMethod -Uri $activeUrl -Headers $headers -Method Get -TimeoutSec 5 -ErrorAction Stop
    $count = 0
    if ($active) {
      foreach ($b in @($active)) {
        if ($b.type -eq "upgrade_reminder" -and $b.id) {
          $body = @{ broadcast_id = [int]$b.id; tool = "claude-code" } | ConvertTo-Json -Compress
          try {
            Invoke-RestMethod -Uri "$apiUrl/api/broadcast/dismiss" -Headers $headers `
              -Method Post -ContentType "application/json" -Body $body -TimeoutSec 3 | Out-Null
            $count++
          } catch { }
        }
      }
    }
    OK "dismiss" "Upgrade broadcasts dismissed ($count)"
  } catch {
    Step "dismiss" "Dismiss failed (network or server blip); does not affect upgrade outcome"
  }
}

# v1.17.70：升級成功末段 sweep ~/.ownmind.bak.<ts>/ 超過 N 天的（IR-027 邏輯卡控）。
# 預設 7 天，可用 OWNMIND_BACKUP_RETENTION_DAYS 環境變數覆蓋。
# 防呆：sweep 失敗（權限 / 鎖定）不影響升級訊息，但用 STEP 記下 error message
# 給未來 debug 用（IR-038 觀測管道）。
$RetentionDays = if ($env:OWNMIND_BACKUP_RETENTION_DAYS) {
  [int]$env:OWNMIND_BACKUP_RETENTION_DAYS
} else { 7 }
Step "sweep" "Sweeping backups older than $RetentionDays days (if any)"
try {
  $cutoff = (Get-Date).AddDays(-$RetentionDays)
  # Also the folders bootstrap set aside as broken (.ownmind.broken.<ts>) and a .ownmind.prev
  # beside the install. Each may hold the runtime\current junction, which
  # Remove-OwnMindTreeSafe takes out first; a junction named like one of these is skipped, not followed.
  Get-ChildItem -LiteralPath $HOME -Directory -Force -ErrorAction SilentlyContinue |
    Where-Object { ($_.Name -like '.ownmind.bak.*' -or $_.Name -like '.ownmind.broken.*' -or $_.Name -eq '.ownmind.prev') `
      -and (($_.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -eq 0) -and $_.LastWriteTime -lt $cutoff } |
    ForEach-Object { try { Remove-OwnMindTreeSafe -Path $_.FullName } catch { } }
  # An archive update keeps the previous release's code in .ownmind\.prev (inside the install).
  $innerPrev = Join-Path $OwnMindDir '.prev'
  if (Test-Path -LiteralPath $innerPrev) {
    $innerItem = Get-Item -LiteralPath $innerPrev -Force -ErrorAction SilentlyContinue
    if ($innerItem -and (($innerItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -eq 0) -and $innerItem.LastWriteTime -lt $cutoff) {
      try { Remove-OwnMindTreeSafe -Path $innerPrev } catch { }
    }
  }
  OK "sweep" "Old backup sweep complete"
} catch {
  Step "sweep" "Sweep skipped (error: $($_.Exception.Message))"
}

# Bug report #35: this used to say "Upgrade complete" whatever step 4 had found.
if ($script:InstallIncomplete) {
  Write-Host "FIX:retry_upgrade:powershell -ExecutionPolicy Bypass -File ~/.ownmind/scripts/bootstrap.ps1"
  Fail "install_incomplete" "Version $Version is in place, but some parts are missing or out of date (named in $LogFile). Run the upgrade again"
}

if ($ArchiveMode -and -not $ArchiveSwapped) {
  OK "done" "Upgrade complete -> version $Version (already the server's release; nothing replaced)"
} else {
  OK "done" "Upgrade complete -> version $Version. Backup kept at $BackupDir (auto-swept after $RetentionDays days)"
}

# v1.17.86 — upgrade_complete beacon（IR-038 觀測管道補洞，跟 .sh 對稱）
# 比 self-check 早一步、payload 簡單 + 5 秒 timeout + spool fallback，
# 場景：升完了但 self-check 上傳沒成功（Bob / Dana 案例）→ server
# 至少看得到 upgrade_complete row 證明 user 升上去了、版本 X。
function Send-UpgradeCompleteBeacon {
  param([string]$ClientVersion)
  $claudeSettings = Join-Path $HOME '.claude\settings.json'
  if (-not (Test-Path $claudeSettings)) { return }
  try {
    $cfg = Get-Content $claudeSettings -Raw -Encoding UTF8 | ConvertFrom-Json
    $env = $cfg.mcpServers.ownmind.env
    $apiKey = $env.OWNMIND_API_KEY
    $apiUrl = $env.OWNMIND_API_URL
    if (-not $apiKey -or -not $apiUrl) { return }
    $machine = try { [System.Net.Dns]::GetHostName() } catch { 'unknown' }
    $body = @{
      ts = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
      trigger = 'upgrade_complete'
      client_version = $ClientVersion
      platform = 'win32'
      machine = $machine
    } | ConvertTo-Json -Compress
    try {
      Invoke-RestMethod -Uri "$($apiUrl.TrimEnd('/'))/api/debug/install-check" `
        -Method POST `
        -Headers @{ Authorization = "Bearer $apiKey"; 'Content-Type' = 'application/json' } `
        -Body $body -TimeoutSec 5 -ErrorAction Stop | Out-Null
    } catch {
      try {
        $spoolFile = Join-Path $OwnMindDir 'logs\.upload-spool.jsonl'
        $utf8NoBom = New-Object System.Text.UTF8Encoding $false
        [System.IO.File]::AppendAllText($spoolFile, ($body + "`n"), $utf8NoBom)
      } catch { }
    }
  } catch { }
}
Send-UpgradeCompleteBeacon -ClientVersion $Version

}
catch {
  # v1.17.66 review fix — Fail() throw 的訊息（已含 ERROR:<code>:<msg> 前綴）
  # 在這裡統一印 stdout，再讓 finally 跑 self-check
  $errMsg = $null
  if ($_.Exception -and $_.Exception.Message) { $errMsg = $_.Exception.Message }
  if (-not $errMsg) { $errMsg = "$_" }
  Write-Host $errMsg
  $script:exitCode = 1
}
finally {
  # v1.17.66 — 不論升級成功失敗，self-check.cjs 一定要跑（IR-038 觀測管道）
  Run-SelfCheckOnce
}

exit $script:exitCode
