# OwnMind 一鍵安裝腳本（Windows PowerShell 原生版）
# 用法: .\install.ps1 YOUR_API_KEY YOUR_API_URL
# 或: $env:OWNMIND_API_KEY='xxx'; $env:OWNMIND_API_URL='https://your-server.com/ownmind'; irm https://raw.githubusercontent.com/miou1107/ownmind/main/install.ps1 | iex

# --- ExecutionPolicy Bypass for current process (v1.17.76, 回報者 vin-windows-test) ---
# 預設 PS Restricted 會擋 npm install / npx 的 cmdlet — 只影響當前 process，不動 system policy。
try {
  Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass -Force -ErrorAction SilentlyContinue
} catch { }

# --- 環境正規化（v1.17.9, 回報者 Bob）---
# 從 Git Bash / MSYS / Cygwin 呼叫 powershell 時，$HOME 會是 POSIX 格式 /c/Users/xxx，
# 跟 Windows path 串接變 C:\c\Users\xxx 怪路徑。強制把 $HOME 指向 $env:USERPROFILE。
if ($env:USERPROFILE -and ($HOME -ne $env:USERPROFILE)) {
  Set-Variable -Name HOME -Value $env:USERPROFILE -Force -Scope Global -ErrorAction SilentlyContinue
}

# --- Reload-Path helper (v1.17.76) ---
# winget install 完不會更新當前 session 的 $env:Path。從 Machine + User scope
# 重組 PATH 讓剛裝的 node/git 馬上能用，不必 user 重開 terminal。
function Reload-Path {
  $machinePath = [System.Environment]::GetEnvironmentVariable("Path", "Machine")
  $userPath = [System.Environment]::GetEnvironmentVariable("Path", "User")
  if ($machinePath -and $userPath) {
    $env:Path = "$machinePath;$userPath"
  } elseif ($machinePath) {
    $env:Path = $machinePath
  }
}

# --- The output grammar the AI reads (see scripts/bootstrap.ps1) ---
#   ERROR:<code>:<message> then FIX:<code>:<command>   a stop the AI can repair and retry
#   ASK:<code>:<sentence>                              a stop only the person can resolve
#   NEXT:<kind>[:<detail>]                             what to do after a successful install
# Write-OwnMindLocalized asks the OwnMind checkout's install-messages.cjs for a sentence in the
# person's language (the Windows UI culture picks it), and returns the English literal when
# there is no node or no checkout yet, and prints it while the console is still in UTF-8. The literal must equal hooks/locales/en.json:
# tests/install-messages.test.js checks that.
function Write-OwnMindLocalized {
  param(
    [string]$Prefix = '',
    [Parameter(Mandatory = $true)][string[]]$Command,
    [Parameter(Mandatory = $true)][string]$Literal
  )
  $text = ''
  try {
    $helper = Join-Path $HOME '.ownmind\scripts\install-helpers\install-messages.cjs'
    $node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue
    if ($node -and (Test-Path -LiteralPath $helper)) {
      $argv = @($helper) + $Command
      if (-not $env:OWNMIND_LOCALE_FORCE) { $argv += @('--locale', (Get-UICulture).Name) }
      $exe = [string]@($node)[0].Source
      $previous = [Console]::OutputEncoding
      [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
      try {
        $out = & $exe @argv 2>$null
        if ($LASTEXITCODE -eq 0 -and $out) {
          $text = $Prefix + ("$out").Trim()
          Write-Host $text
        }
      } finally {
        [Console]::OutputEncoding = $previous
      }
    }
  } catch { }
  if (-not $text) {
    $text = $Prefix + $Literal
    Write-Host $text
  }
  return $text
}
function Write-OwnMindAsk {
  param([Parameter(Mandatory = $true)][string]$Code, [Parameter(Mandatory = $true)][string]$Literal)
  Write-OwnMindLocalized -Command @('ask', $Code) -Literal $Literal | Out-Null
}
# The PowerShell command that runs the installer again: the server's own install.ps1, with the
# key left as <KEY> for the AI to fill in from the install message.
function Get-OwnMindRetryCommand {
  $api = '<API_URL>'
  $known = Get-Variable -Name OwnMindFixApi -Scope Global -ErrorAction SilentlyContinue
  if ($known -and $known.Value) { $api = [string]$known.Value }
  return ('$env:OWNMIND_API_KEY=''<KEY>''; $env:OWNMIND_API_URL=''' + $api + '''; irm ' + $api + '/install.ps1 | iex')
}

# --- 參數處理（同時支援 param 和環境變數，irm | iex 不支援 param）---
# 過濾 flag-like args（如舊版 interactive-upgrade.ps1 傳的 --update），避免被當 API key
$PosArgs = @($args | Where-Object { $_ -notlike '-*' })
if ($PosArgs.Count -ge 1) { $ApiKey = $PosArgs[0] } else { $ApiKey = $env:OWNMIND_API_KEY }
if ($PosArgs.Count -ge 2) { $ApiUrl = $PosArgs[1] } else { $ApiUrl = $env:OWNMIND_API_URL }
$global:OwnMindFixApi = ''
if ($ApiUrl) { $global:OwnMindFixApi = "$ApiUrl".TrimEnd('/') }

if (-not $ApiKey) {
  Write-Host "ERROR:missing_args:API Key and API URL required"
  Write-Host "FIX:rerun_with_args:`$env:OWNMIND_API_KEY='<KEY>'; `$env:OWNMIND_API_URL='<API_URL>'; irm <API_URL>/install.ps1 | iex"
  Write-Error "API Key required`nUsage:   .\install.ps1 YOUR_API_KEY YOUR_API_URL`nOr env:  `$env:OWNMIND_API_KEY='xxx'; `$env:OWNMIND_API_URL='https://...'"
  exit 1
}
if (-not $ApiUrl) {
  Write-Host "ERROR:missing_args:API Key and API URL required"
  Write-Host "FIX:rerun_with_args:`$env:OWNMIND_API_KEY='<KEY>'; `$env:OWNMIND_API_URL='<API_URL>'; irm <API_URL>/install.ps1 | iex"
  Write-Error "API URL required`nUsage: .\install.ps1 YOUR_API_KEY YOUR_API_URL"
  exit 1
}

Write-Host "OwnMind installer" -ForegroundColor Cyan

# --- v1.17.78 IR-038：install_started beacon（觀測管道補洞）---
# 為什麼必要：install.ps1 中段任何 fatal error（npm install 被 ExecutionPolicy 擋、
# winget 失敗等）都會 exit 1，end-of-file 的 self-check 永遠跑不到，admin 看不到
# 「user 試圖安裝過」。在 API key 確認後立刻送一個輕量 beacon，至少留一筆紀錄。
# fire-and-forget — 失敗不擋安裝（network 沒通也照樣裝得起來）。
function Send-InstallBeacon {
  param([string]$Trigger)
  if (-not $ApiUrl -or -not $ApiKey) { return }
  $machine = try { [System.Net.Dns]::GetHostName() } catch { 'unknown' }
  $body = @{
    ts = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
    trigger = $Trigger
    client_version = 'install-script'
    platform = 'win32'
    node_version = $null
    machine = $machine
  } | ConvertTo-Json -Compress
  try {
    Invoke-RestMethod -Uri "$($ApiUrl.TrimEnd('/'))/api/debug/install-check" `
      -Method POST `
      -Headers @{ Authorization = "Bearer $ApiKey"; 'Content-Type' = 'application/json' } `
      -Body $body `
      -TimeoutSec 5 -ErrorAction Stop | Out-Null
    return
  } catch {
    # v1.17.80（vin-windows-test 第四輪）：POST 失敗 → spool 到 .upload-spool.jsonl
    # 下次 self-check 開頭 retrySpool() 自動補傳。BOM-less UTF-8 防 Node JSON.parse 炸。
    try {
      $spoolDir = Join-Path $HOME '.ownmind\logs'
      if (-not (Test-Path $spoolDir)) {
        New-Item -ItemType Directory -Force -Path $spoolDir -ErrorAction SilentlyContinue | Out-Null
      }
      $spoolFile = Join-Path $spoolDir '.upload-spool.jsonl'
      $utf8NoBom = New-Object System.Text.UTF8Encoding $false
      [System.IO.File]::AppendAllText($spoolFile, ($body + "`n"), $utf8NoBom)
    } catch { }
  }
}
Send-InstallBeacon -Trigger 'install_started'

# v1.17.79 — 載入 report-error helper（IR-038 觀測管道）
# 注意：第一次安裝時 ~/.ownmind 還沒 clone 下來，helper 還不存在 — clone 完才能用。
# 設一個本地 fallback 先擋著。
function Report-Error { param($Kind, $Detail, $ContextFile = "") }
# Dot-sourced where it is needed, never inside a function: there it would define Report-Error in
# that function's scope only, and the stand-in above would keep answering.
$ReportErrorHelper = Join-Path $HOME '.ownmind\scripts\install-helpers\report-error.ps1'

# --- Node.js (>= v20; required by the scanner and the MCP server) ---
# A machine with no usable node gets a private Node in ~/.ownmind/runtime, downloaded by
# scripts/install-helpers/ensure-node-runtime.ps1 with no winget, no password and no dialog (the same
# as install.sh on a Mac). git is no longer installed or required here: bootstrap.ps1 installs from
# the release archive when there is none. A machine whose node is v20 or newer keeps using it.
#
# The helper lives in the OwnMind checkout, which on a first install is cloned further down; in
# that case the step is deferred until the checkout is there ($NodeStepPending).
#
# The private runtime is reached by its absolute path (runtime\current\node.exe) and by the PATH
# prepend inside this process, never through the User PATH. The step that used to write the node
# directory into the User PATH after a winget install is gone with the winget install: a system
# node is already on PATH, and a private one must not be added to it.
$NodeHelper = Join-Path $HOME '.ownmind\scripts\install-helpers\ensure-node-runtime.ps1'
$NodeStepPending = $false

function Test-NodeUsable {
  $cmd = Get-Command node -CommandType Application -ErrorAction SilentlyContinue
  if (-not $cmd) { return $false }
  try {
    $exe = [string]@($cmd)[0].Source
    $raw = & $exe --version 2>$null
    $major = [int]((("$raw".Trim()) -replace '^v', '') -split '\.' | Select-Object -First 1)
    return ($major -ge 20)
  } catch { return $false }
}

# Node version check (>= v20, scanner / mcp need it)
function Confirm-NodeVersion {
  $nodeVerRaw = ""
  try { $nodeVerRaw = (& node --version 2>$null) } catch { }
  $nodeVer = "$nodeVerRaw" -replace '^v', ''
  $nodeMajor = 0
  try { $nodeMajor = [int]($nodeVer -split '\.' | Select-Object -First 1) } catch { }
  if ($nodeMajor -lt 20) {
    Write-Host "ERROR:node_missing:Node.js is missing or too old ($nodeVerRaw); OwnMind requires v20+. Running the installer again downloads a private Node.js when none is usable."
    Write-Host "FIX:retry_install:$(Get-OwnMindRetryCommand)"
    Write-Error "Node.js is missing or too old ($nodeVerRaw); OwnMind requires v20+. Run the install again: it downloads a private Node.js when none is usable."
    exit 1
  }
  Write-Host "   Node.js: $nodeVerRaw ✓" -ForegroundColor Gray
}

function Invoke-NodeStep {
  . $NodeHelper
  $nodeOk = @(Ensure-OwnMindNode -ApiUrl $ApiUrl -ApiKey $ApiKey) | Select-Object -Last 1
  if (-not $nodeOk) {
    Report-Error -Kind "install_node_runtime_failed" -Detail "no usable Node.js and the private runtime could not be installed"
    # grammar-allow: Ensure-OwnMindNode has already printed its own ERROR with FIX or ASK
    exit 1
  }
  $script:NodeStepPending = $false
  Confirm-NodeVersion
}

if (Test-Path $NodeHelper) {
  Invoke-NodeStep
} elseif ((Test-NodeUsable) -or -not (Test-Path (Join-Path $HOME '.ownmind'))) {
  $NodeStepPending = $true
} else {
  Write-Host "ERROR:node_missing:Node.js is missing or too old, and this OwnMind checkout is too old to install one. Running the installer again brings the checkout up to date and installs a private Node.js."
  Write-Host "FIX:retry_install:$(Get-OwnMindRetryCommand)"
  Write-Error "Node.js is missing or too old, and this OwnMind checkout is too old to install one. Install Node.js v20+ LTS from https://nodejs.org/ and retry"
  exit 1
}

# --- sqlite3 自動裝（v1.17.14，Tier 2 Cursor/Antigravity/OpenCode 需要）---
# Windows 預設沒 sqlite3 CLI → Cursor/Antigravity/OpenCode usage 永遠收不到。
# 用 winget（Windows 10 1809+ 內建 App Installer）自動裝；裝失敗走 fallback。
if (-not (Get-Command sqlite3 -ErrorAction SilentlyContinue)) {
  Write-Host "[WARN] sqlite3 not found (required by Tier 2 usage scanner)" -ForegroundColor Yellow
  $hasWinget = $null -ne (Get-Command winget -ErrorAction SilentlyContinue)
  if ($hasWinget) {
    Write-Host "[INFO] Auto-installing SQLite.SQLite via winget"
    try {
      winget install --id SQLite.SQLite --scope user --silent --accept-source-agreements --accept-package-agreements 2>&1 | Out-Null
      if ($LASTEXITCODE -eq 0) {
        Write-Host "[ OK ] sqlite3 installed (reopen terminal for PATH; next scanner run enables Tier 2)" -ForegroundColor Green
      } else {
        Write-Host "[WARN] winget install returned exit=$LASTEXITCODE; install manually then reopen terminal" -ForegroundColor Yellow
      }
    } catch {
      Write-Host "[WARN] winget install failed: $_" -ForegroundColor Yellow
    }
  } else {
    Write-Host "[WARN] winget unavailable; download sqlite-tools-win-x64 from https://www.sqlite.org/download.html and add to PATH" -ForegroundColor Yellow
  }
  Write-Host "       Skipping does not affect Claude Code / Codex usage; only Tier 2 (Cursor / Antigravity / OpenCode) session counts are unavailable" -ForegroundColor Gray
}

# --- Write-Utf8NoBom helper (v1.17.12, 回報者 Bob/Alice root cause) ---
# PS 5.1 的 `Set-Content -Encoding UTF8` 會加 UTF-8 BOM (EF BB BF)，下游 Node
# JSON.parse / /bin/sh / cmd 讀到 BOM 直接爆。統一用 [System.IO.File]::WriteAllText
# 寫 BOM-less UTF-8。注意該 API 只接受絕對路徑 — 所以內部 Resolve-Path。
function Write-Utf8NoBom {
  param([string]$Path, [string]$Content)
  $full = [System.IO.Path]::GetFullPath($Path)
  $utf8NoBom = New-Object System.Text.UTF8Encoding $false
  [System.IO.File]::WriteAllText($full, $Content, $utf8NoBom)
}

# --- Copy-AsLf helper (v1.17.15, 回報者 Alice) ---
# Windows git checkout 在 core.autocrlf=true 時會把 LF 轉 CRLF。我們的 sh hook 一旦
# 變 CRLF，shebang `#!/bin/sh\r` 找不到 `/bin/sh\r` 這支 → "Exec format error"。
# 從 source 讀 bytes、過濾 0x0D（CR）、無 BOM 寫出，保證 LF on disk。
# .gitattributes 已強制 hook 檔 eol=lf，這個 helper 是雙重保險（防 user 手動編輯後存 CRLF）。
function Copy-AsLf {
  param([string]$Src, [string]$Dest)
  if (-not (Test-Path $Src)) { return $false }
  $srcBytes = [System.IO.File]::ReadAllBytes($Src)
  $cleanBytes = New-Object System.Collections.Generic.List[byte]
  foreach ($b in $srcBytes) {
    if ($b -ne 0x0D) { $cleanBytes.Add($b) }
  }
  $destFull = [System.IO.Path]::GetFullPath($Dest)
  [System.IO.File]::WriteAllBytes($destFull, $cleanBytes.ToArray())
  return $true
}

# --- Test-ShAvailable (v1.17.15, 回報者 Alice) ---
# Windows git 跑 sh hook 必須能 spawn sh.exe。Git for Windows 自帶在 usr\bin\，
# 但 VS Code Bundled Git / Microsoft.Git (WinGet) / Scoop git-with-openssh 都沒。
# 沒 sh.exe 時，git hook 會回 "Exec format error"。
function Test-ShAvailable {
  $sh = Get-Command sh.exe -ErrorAction SilentlyContinue
  if ($sh) { return $sh.Path }
  # Fallback：Git for Windows 典型路徑
  $gitCmd = Get-Command git.exe -ErrorAction SilentlyContinue
  if ($gitCmd) {
    $gitDir = Split-Path -Parent $gitCmd.Path
    # Git for Windows 真實佈局：cmd\git.exe + usr\bin\sh.exe（無 ..\bin\sh.exe）
    $candidates = @(
      (Join-Path $gitDir "..\usr\bin\sh.exe"),
      (Join-Path $gitDir "sh.exe")
    )
    foreach ($c in $candidates) {
      if (Test-Path $c) { return (Resolve-Path $c).Path }
    }
  }
  return $null
}

# When this run began: the watcher started at the end asks the server whether memory has loaded
# since this moment, so a load from before the install never counts as the install working.
$InstallStartedAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ', [System.Globalization.CultureInfo]::InvariantCulture)

# --- 提前建立所有需要的目錄 ---
$OwnmindDir     = Join-Path $HOME ".ownmind"
$ClaudeDir       = Join-Path $HOME ".claude"
$ClaudeSettings  = Join-Path $ClaudeDir "settings.json"
$ClaudeMd        = Join-Path $ClaudeDir "CLAUDE.md"
$SkillDir        = Join-Path $ClaudeDir "skills\ownmind-memory"
$HookDir         = Join-Path $ClaudeDir "hooks"

foreach ($dir in @($ClaudeDir, $SkillDir, $HookDir)) {
  New-Item -ItemType Directory -Force -Path $dir -ErrorAction SilentlyContinue | Out-Null
}

# --- 1. Clone MCP Server ---
# v1.30.48: installs and re-installs land on the newest release tag on main, not main's tip,
# the same as every automatic update (update-to-release.mjs; see install.sh). A checkout too
# old to have the helper falls back to the pull once.
$ReleaseHelper = Join-Path $OwnmindDir "scripts\install-helpers\update-to-release.mjs"
# An archive install (a .release file and no .git: unpacked by bootstrap.ps1 on a machine without
# git) is updated by shared/archive-update.js from the OwnMind server, never here. It is also
# what bootstrap.ps1 has just unpacked when it runs this script, so it is used as it is.
$ReleaseFile = Join-Path $OwnmindDir ".release"
# A swap journal without .release counts too: an update stopped part-way is still an archive install.
if ((Test-Path $OwnmindDir) -and ((Test-Path $ReleaseFile) -or (Test-Path (Join-Path $OwnmindDir ".swap-journal.json"))) -and -not (Test-Path (Join-Path $OwnmindDir ".git"))) {
  $archiveRelease = "$(Get-Content -Path $ReleaseFile -TotalCount 1 -Encoding UTF8 -ErrorAction SilentlyContinue)".Trim()
  Write-Host "[INFO] Archive install $archiveRelease; updates come from the OwnMind server"
} elseif (Test-Path $OwnmindDir) {
  Write-Host "[INFO] Updating OwnMind MCP server"
  if (Test-Path $ReleaseHelper) {
    Push-Location $OwnmindDir
    & node $ReleaseHelper | Out-Null
    $updateCode = $LASTEXITCODE
    Pop-Location
    $global:LASTEXITCODE = $updateCode
  } else {
    git -C $OwnmindDir pull -q
  }
  if ($LASTEXITCODE -ne 0) {
    if (Test-Path $ReportErrorHelper) { . $ReportErrorHelper }
    Report-Error -Kind "install_git_pull_failed" -Detail "更新 $OwnmindDir 失敗（更新到最新正式版，或舊版的 git pull）"
    Write-Host "ERROR:update_failed:Updating OwnMind failed. Run bootstrap or fix manually"
    Write-Host "FIX:retry_install:$(Get-OwnMindRetryCommand)"
    Write-Error "git pull failed. Run bootstrap or fix manually and retry"
    exit 1
  }
} else {
  Write-Host "[INFO] Cloning OwnMind MCP server"
  if (-not (Get-Command git -CommandType Application -ErrorAction SilentlyContinue)) {
    Report-Error -Kind "install_git_clone_failed" -Detail "git is not installed and there is no OwnMind folder to update"
    Write-Host "ERROR:git_missing:git is not installed, and there is no OwnMind folder yet. The installer from the server installs from the release archive without git."
    Write-Host "FIX:retry_install:$(Get-OwnMindRetryCommand)"
    Write-Error "git is not installed, and there is no OwnMind folder yet. Run bootstrap.ps1, which installs from the release archive without git."
    exit 1
  }
  git clone -q https://github.com/miou1107/ownmind.git $OwnmindDir
  if ($LASTEXITCODE -ne 0) {
    Report-Error -Kind "install_git_clone_failed" -Detail "git clone github.com/miou1107/ownmind 失敗"
    Write-Host "ERROR:git_clone:git clone failed (network or GitHub access)"
    Write-OwnMindAsk -Code no_network -Literal "ASK:no_network:The installer could not reach the OwnMind server or GitHub. Check that this computer is online, then paste the same install message to the AI again."
    Write-Error "git clone failed (network or GitHub access)"
    exit 1
  }
  # The node step deferred above needs the clone, and the release lookup below needs node.
  if ($NodeStepPending -and (Test-Path $NodeHelper)) { Invoke-NodeStep }
  # A fresh clone is main's tip; step back to the newest release. Nothing local to lose.
  Push-Location $OwnmindDir
  $release = "$(& node $ReleaseHelper --print)".Trim()
  if ($LASTEXITCODE -eq 0 -and $release -match '^v\d') {
    git reset -q --hard "refs/tags/$release"
    if ($LASTEXITCODE -ne 0) { Write-Host "[WARN] Could not move to release $release; installing main" }
  } else {
    Write-Host "[WARN] No release found ($release); installing main's latest commit"
  }
  Pop-Location
}
# An existing checkout that was too old to carry the node helper has just been updated and now
# does; a checkout that still lacks it (and a node that works) simply carries on.
if ($NodeStepPending) {
  if (Test-Path $NodeHelper) { Invoke-NodeStep } else { $NodeStepPending = $false; Confirm-NodeVersion }
}
if (Test-Path $ReportErrorHelper) { . $ReportErrorHelper }

Write-Host "[INFO] Installing dependencies"
Push-Location (Join-Path $OwnmindDir "mcp")
$npmOutput = "$(cmd /c "npm install -q 2>&1" | Out-String)"
if ($LASTEXITCODE -ne 0) {
  Pop-Location
  Report-Error -Kind "install_npm_failed" -Detail "npm install 在 $OwnmindDir\mcp 失敗"
  Write-Host "ERROR:npm_install:npm install failed."
  if ($npmOutput -match 'ENOSPC|no space left|not enough space on the disk') {
    Write-OwnMindAsk -Code disk_full -Literal "ASK:disk_full:This computer is out of disk space, so the installer stopped. Free at least 500 MB, then paste the same install message to the AI again."
  } else {
    Write-Host "FIX:retry_install:$(Get-OwnMindRetryCommand)"
  }
  Write-Error "npm install failed. Try: npm install -g npm@latest and retry"
  exit 1
}
Pop-Location

# --- 決定 MCP 啟動方式（Windows 用 cmd.exe + start.cmd）---
$StartCmd = Join-Path $OwnmindDir "mcp\start.cmd"
$McpConfig = @{
  command = "cmd.exe"
  args    = @("/c", $StartCmd)
  env     = @{
    OWNMIND_API_URL = $ApiUrl
    OWNMIND_API_KEY = $ApiKey
    OWNMIND_TOOL    = "claude-code"
  }
}

# --- 2. Claude Code MCP 設定 ---
if (Test-Path $ClaudeSettings) {
  # v1.26.91: this used to skip the whole block when the file already contained the string
  # "ownmind". But the entry is where the API key lives, so every re-run that meant to change
  # the key — switching accounts, rotating a credential, correcting one typed wrong — did
  # nothing at all and then printed an installation summary. The condition asked whether
  # OwnMind was configured; the question that mattered was whether it was configured with
  # THIS key. install.sh carried the identical bug; both are fixed together.
  Write-Host "[INFO] Configuring Claude Code MCP"
  # -Encoding UTF8, and this one is not cosmetic: the object read here is written back over
  # the same file thirty lines below. Windows PowerShell 5.1 decodes a BOM-less file by the
  # system ANSI code page (cp950 on Traditional Chinese Windows), so without it every
  # non-ASCII character in the user's settings.json is replaced on the way out. This
  # installer puts such characters there itself: $StartCmd carries the Windows username.
  # bug-report id=30 is the read-only half of the same fault.
  #
  # The trade: a settings.json that really was written in the ANSI code page now decodes to
  # U+FFFD and the write-back destroys it, where cp950 used to round-trip. JSON is UTF-8 by
  # RFC 8259 and every writer of this file — Claude Code, Write-Utf8NoBom below — emits UTF-8,
  # so guessing UTF-8 is right and guessing by code page is not.
  $content = Get-Content $ClaudeSettings -Raw -Encoding UTF8
  $settings = $content | ConvertFrom-Json
  if (-not $settings.mcpServers) {
    $settings | Add-Member -NotePropertyName mcpServers -NotePropertyValue ([pscustomobject]@{})
  }
  $prevKey = $null
  # Merge, do not replace: an existing entry keeps any env var this installer does not
  # manage. install.sh spreads `prev`/`prevEnv` for the same reason — the two must agree.
  $mergedConfig = @{}
  foreach ($k in $McpConfig.Keys) { $mergedConfig[$k] = $McpConfig[$k] }
  $mergedEnv = @{}
  if ($settings.mcpServers.ownmind -and $settings.mcpServers.ownmind.env) {
    $prevKey = $settings.mcpServers.ownmind.env.OWNMIND_API_KEY
    foreach ($p in $settings.mcpServers.ownmind.env.PSObject.Properties) { $mergedEnv[$p.Name] = $p.Value }
  }
  foreach ($k in $McpConfig.env.Keys) { $mergedEnv[$k] = $McpConfig.env[$k] }
  $mergedConfig['env'] = $mergedEnv
  $settings.mcpServers | Add-Member -NotePropertyName ownmind -NotePropertyValue ([pscustomobject]$mergedConfig) -Force
  # v1.26.134: -Depth 100, not 10. Exceeding the depth is not an error in PowerShell — the
  # branch below the limit is written out as the literal string "System.Collections.Hashtable"
  # and the file is quietly corrupt. Measured on 5.1: `-Depth 3` on a four-level object
  # produced {"a":{"b":{"c":{"d":"System.Collections.Hashtable"}}}} with $ErrorActionPreference
  # = 'Stop' in force. This file is nested five levels before any user adds a hook, and 100 is
  # the maximum the cmdlet accepts.
  Write-Utf8NoBom -Path $ClaudeSettings -Content ($settings | ConvertTo-Json -Depth 100)
  # v1.26.134 — read it back, and let the file decide what gets printed.
  #
  # This said "API key updated" on the strength of $prevKey vs $ApiKey: what the run intended,
  # never what landed. Thirty lines below, the same key going into ~/.claude.json is confirmed
  # by reading it back and says so. Two halves of one credential write, two standards of
  # evidence — and the unverified half is the file the SessionStart, iron-rule and reply-lint
  # hooks read their key from, i.e. one of the two locations an account switch has to change.
  #
  # IR-001 is precisely this: an installer's success message is not evidence. The rule exists
  # because this script once skipped the write entirely and printed a summary anyway.
  $landed = $null
  try {
    $landed = (Get-Content $ClaudeSettings -Raw -Encoding UTF8 | ConvertFrom-Json).mcpServers.ownmind.env.OWNMIND_API_KEY
  } catch { $landed = $null }
  if ($landed -ne $ApiKey) {
    # Not silenced and not a crash: the install can continue, but nobody may be told the key
    # changed when it did not. A truncated write lands here too.
    Write-Host "       [WARN] the API key is NOT in $ClaudeSettings after writing it" -ForegroundColor Yellow
    Write-Host "              the hooks will keep using the previous account - open the file and check it" -ForegroundColor Yellow
  }
  # Say which of the two happened. A run that silently changed the account is as confusing
  # as one that silently did not.
  elseif (-not $prevKey) { Write-Host "       API key written, verified by reading it back" }
  elseif ($prevKey -ne $ApiKey) { Write-Host "       API key updated (replaced a different key), verified by reading it back" }
  else { Write-Host "       API key unchanged, verified by reading it back" }
} else {
  Write-Host "[INFO] Creating Claude Code MCP config"
  Write-Utf8NoBom -Path $ClaudeSettings -Content (@{ mcpServers = @{ ownmind = $McpConfig } } | ConvertTo-Json -Depth 100)
}

# --- 2a. Register the MCP server where Claude Code launches it (v1.26.112) ---
#
# Everything above writes ~/.claude/settings.json. Claude Code reads that file for hooks,
# but it launches MCP servers from ~/.claude.json, which nothing has ever written - so the
# ownmind_* tools were never registered for anybody. Added alongside rather than replacing,
# because the block above carries the v1.26.91 key-change reporting and field-preserving
# merge, both pinned by tests.
#
# Every value is its own argument. Nothing containing a quote is handed to a native
# executable: PowerShell 5.1 strips those, so `node -e` and a JSON argument both arrive
# mangled - measured 2026-08-09, a probe printed NaN three times.
$RegisterCli = Join-Path $OwnmindDir "scripts/install-helpers/register-mcp-cli.cjs"
if (-not (Test-Path $RegisterCli)) {
  Write-Host "       [WARN] register-mcp-cli.cjs missing - MCP was not registered"
} else {
  $cliArgs = @($RegisterCli, "--command", $McpConfig.command)
  foreach ($a in $McpConfig.args) { $cliArgs += @("--arg", $a) }
  # The key through the environment, not the command line (same as install.sh).
  $env:OWNMIND_INSTALL_KEY = $ApiKey
  $cliArgs += @("--url", $ApiUrl, "--key-env", "OWNMIND_INSTALL_KEY", "--home", $HOME)
  $regOut = & node $cliArgs 2>&1
  Remove-Item Env:OWNMIND_INSTALL_KEY -ErrorAction SilentlyContinue
  foreach ($line in $regOut) {
    if ("$line" -like "PROBLEM *") { Write-Host ("       [WARN] " + ("$line" -replace '^PROBLEM ', '')) }
  }
  # IR-001: an installer reporting success is not evidence that it configured anything.
  if ($regOut -contains "VERIFIED") {
    Write-Host "       MCP registered in ~/.claude.json (verified by reading it back)"
  } else {
    Write-Host "       [WARN] MCP could NOT be registered in ~/.claude.json -"
    Write-Host "              the ownmind_* tools will not be available in Claude Code."
  }
}

# Shared by 2.1, 2.2 and 4c: on a machine whose only Node is the private runtime
# (ensure-node-runtime.ps1 sets OWNMIND_PRIVATE_NODE=1), the hook helpers write its absolute
# path in front of each hook. Nothing else on the machine has that runtime on its PATH.
$NodeBinArgs = @()
if ($env:OWNMIND_PRIVATE_NODE -eq '1' -and $env:OWNMIND_NODE) { $NodeBinArgs = @('--node-bin', $env:OWNMIND_NODE) }

# --- 2.1 v1.17.71 OwnMind 在場感：加 PostToolUse hook 把 banner 印到 user terminal ---
# 用同一支跨平台 Node helper（idempotent + backup + atomic）。
$AddHookHelper = Join-Path $OwnmindDir "scripts\install-helpers\add-post-tool-use-hook.cjs"
if (Test-Path $AddHookHelper) {
  $hookResult = & node $AddHookHelper $ClaudeSettings --ownmind-dir $OwnmindDir @NodeBinArgs 2>&1
  Write-Host "   PostToolUse banner hook：$hookResult"
}

# --- 2.2 v1.17.96 IR-037/IR-036 邏輯卡控：加 Stop hook 跑 reply-lint ---
# 每輪 AI 回話結束自動掃中英混雜 + 行話沒附白話說明、違反就印 banner 到 terminal
$AddStopHookHelper = Join-Path $OwnmindDir "scripts\install-helpers\add-stop-hook.cjs"
if (Test-Path $AddStopHookHelper) {
  $stopHookResult = & node $AddStopHookHelper $ClaudeSettings --ownmind-dir $OwnmindDir @NodeBinArgs 2>&1
  Write-Host "   Stop reply-lint hook：$stopHookResult"
}

# --- 3. CLAUDE.md：寫入 OwnMind 規則區塊 ---
#
# v1.26.141. 本來是「檔案裡出現過 OwnMind 這個字就跳過」，於是每台機器的內容都凍結在
# 安裝當天。改成標記區塊，並且跟 update.ps1、update.sh、install.sh 共用同一支 node
# 腳本 —— 這件事寫過兩份，而 v1.26.140 抓到兩份的行為已經不一樣了。
$RulesBlock = Join-Path $OwnmindDir "configs\ownmind-rules-block.md"
$RulesSync = Join-Path $OwnmindDir "scripts\install-helpers\sync-rules-block.cjs"
if ((Test-Path $RulesBlock) -and (Test-Path $RulesSync)) {
  $rulesOut = & node $RulesSync --target $ClaudeMd --marker ownmind-rules --snippet $RulesBlock --legacy-claude 2>&1
  if ($LASTEXITCODE -eq 0) {
    Write-Host "[ OK ] CLAUDE.md carries the OwnMind rules block"
    if ("$rulesOut" -match '^repaired:') {
      Write-Host "[NOTE] CLAUDE.md had a broken OwnMind marker; it was repaired."
    }
    if ("$rulesOut" -match '^legacy-kept:') {
      Write-Host "[NOTE] An older OwnMind section in CLAUDE.md looks hand-edited, so it was left alone."
      Write-Host "       Delete the '# OwnMind 個人記憶系統' section when convenient."
    }
  } else {
    Write-Host "[WARN] Could not write the OwnMind rules block into CLAUDE.md: $rulesOut"
  }
} else {
  Write-Host "[WARN] OwnMind rules block not found in this checkout; CLAUDE.md left unchanged"
}


# --- 4. 安裝 Skill ---
Copy-Item (Join-Path $OwnmindDir "skills\ownmind-memory.md") (Join-Path $SkillDir "SKILL.md") -Force
Write-Host "[ OK ] Installed ownmind-memory skill"

# --- 4b. 安裝 Hook Scripts（bash + node fallback）---
$BashHooks = @("ownmind-session-start.sh")
foreach ($hook in $BashHooks) {
  $src = Join-Path $OwnmindDir "hooks\$hook"
  if (Test-Path $src) { Copy-Item $src $HookDir -Force }
}
# ownmind-iron-rule-check.sh is gone. Since v1.30.15 no installer registers it on any platform
# — every machine runs the .js — so it was a second implementation of one protocol that nothing
# called. Clear the copy an older install left behind, and the CLI that existed only for it.
Remove-Item (Join-Path $HookDir "ownmind-iron-rule-check.sh") -ErrorAction SilentlyContinue
Remove-Item (Join-Path $HookDir "lib\action-gate-cli.js") -ErrorAction SilentlyContinue
# ownmind-worktree-setup.sh is gone. Registered on WorktreeCreate it made every EnterWorktree
# on the machine fail; see remove-worktree-hook.cjs. Clear the copy and the registration an
# older install left behind.
Remove-Item (Join-Path $HookDir "ownmind-worktree-setup.sh") -ErrorAction SilentlyContinue
$RemoveWorktreeHook = Join-Path $OwnmindDir "scripts\install-helpers\remove-worktree-hook.cjs"
if ((Test-Path $ClaudeSettings) -and (Test-Path $RemoveWorktreeHook)) {
  $worktreeOut = & node $RemoveWorktreeHook $ClaudeSettings
  if ($worktreeOut) { Write-Host "[ OK ] $worktreeOut" }
}
# Node.js hooks for Windows (no bash/WSL required)
$NodeHooks = @("ownmind-iron-rule-check.js", "ownmind-session-start.js")
foreach ($hook in $NodeHooks) {
  $src = Join-Path $OwnmindDir "hooks\$hook"
  if (Test-Path $src) { Copy-Item $src $HookDir -Force }
}
# v1.26.88 — hooks\lib. The bash SessionStart hook (copied just above, and registered
# below whenever $HasBash) runs `$SCRIPT_DIR/lib/session-start-output.js`, resolved next to
# itself. Only update.ps1 ever copied this directory, so a machine installed by this script
# and never updated had the hook and not the code it calls — it rendered nothing, silently.
# install.sh has done this since v1.17.x; this is the ps1 side catching up.
$HookLibDir = Join-Path $HookDir "lib"
$HookLibSrc = Join-Path $OwnmindDir "hooks\lib"
if (Test-Path $HookLibSrc) {
  New-Item -ItemType Directory -Force -Path $HookLibDir | Out-Null
  Copy-Item (Join-Path $HookLibSrc "*.js") $HookLibDir -Force
}
# gate-message-i18n task 7 — same reasoning as hooks\lib above: hooks\locales holds the
# gate/lint/compliance message dictionaries hooks\lib\i18n.js reads at runtime.
# -Exclude ".*" keeps this twin of install.sh's `cp hooks/locales/*.json` honest: a POSIX
# shell glob never matches a leading dot, but PowerShell's does, so a bare "*.json" here also
# picks up hooks\locales\.translate-cache.json — a gitignored build artifact of the translate
# pipeline, not a dictionary — and deploys it to ~\.claude\hooks\locales on Windows only.
$HookLocalesDir = Join-Path $HookDir "locales"
$HookLocalesSrc = Join-Path $OwnmindDir "hooks\locales"
if (Test-Path $HookLocalesSrc) {
  New-Item -ItemType Directory -Force -Path $HookLocalesDir | Out-Null
  Copy-Item (Join-Path $HookLocalesSrc "*.json") $HookLocalesDir -Force -Exclude ".*"
}
Write-Host "[ OK ] Installed hook scripts"

# --- 4c. 加入 Hook 設定（SessionStart + PreToolUse）---
# v1.26.80 — 原本用 `Get-Command bash` 判斷要註冊 bash 版還是 node 版。
# 那個判斷在 Windows 上是錯的：Win10/11 的 System32\bash.exe 是 WSL 啟動器，
# 找得到不代表跑得動 —— 指令會進 WSL 執行，`~` 是 WSL 的家目錄，掛勾檔根本不在那裡，
# 然後靜靜地失敗。正式機資料：六台 Windows、90 天、SessionStart 掛勾觸發 0 次。
# 這個 repo 早就知道（scripts\windows\lib\find-git-bash.ps1 就是為了避開 WSL relay
# 寫的），但只用在升級驗證那一步，沒用在真正需要它的掛勾上。
# 現在 Windows 一律走 node：OwnMind 本來就要求 Node 20+，絕對路徑也沒有殼層可以再解讀。
$HookCmdHelper = Join-Path $OwnmindDir "scripts\install-helpers\session-hook-command.cjs"

# PreToolUse hook — v1.26.105, delegated to ensure-pretooluse-hooks.cjs
#
# Two things moved out of this file. The first is the logic: it lived here in PowerShell and
# again as a node block inside install.sh, and only the bash copy was reachable from CI — the
# half that rotted was the half no test could run.
#
# The second is the repair. Both copies asked whether an entry for the matcher mentioned
# 'ownmind-iron-rule-check' and stopped there, which a stale entry does, so a stale entry
# satisfied its own repair and kept its old command forever. Measured on an upgraded Windows
# machine: the Bash matcher still read `node ~/.claude/hooks/ownmind-iron-rule-check.js` and
# died with ERR_MODULE_NOT_FOUND on every Bash call, while the Edit matcher — added by
# v1.26.92, so written fresh — ran fine. Two entries in one settings.json, one working, one
# dead, and nothing on screen either way. The helper rewrites a command that differs instead
# of accepting its presence as proof.
#
# Windows always takes the node branch (see the v1.26.80 note above), so no --bash here. The
# helper edits settings.json on disk, which is why nothing below re-writes a stale snapshot.
$PreHookHelper = Join-Path $OwnmindDir "scripts\install-helpers\ensure-pretooluse-hooks.cjs"
if (Test-Path $PreHookHelper) {
  $preHookResult = & node $PreHookHelper $ClaudeSettings --ownmind-dir $OwnmindDir @NodeBinArgs 2>&1
  Write-Host "   PreToolUse iron-rule hook: $preHookResult"
} else {
  Write-Host "[WARN] ensure-pretooluse-hooks.cjs not found (stale upgrade?) — skipped PreToolUse hook registration" -ForegroundColor Yellow
}

# SessionStart hook — v1.26.86, delegated to ensure-session-hook.cjs (single implementation
# with behavioral tests). The old PowerShell version filtered entries, ConvertTo-Json'd
# them into a node -e argument and read a string back; that round trip silently never
# executed from v1.26.82 on (measured 2026-08-06: a machine upgraded to v1.26.84 still had
# its single null matcher afterwards). When the argument did not survive, the result was
# merely "not true" — no error, so nobody knew.
#
# Every hook helper from here up edits settings.json on disk, so nothing in this section may
# hold a parsed snapshot across a helper call and write it back — that write would revert the
# helper's work. v1.26.105 removed the last such snapshot (the PreToolUse block above), which
# is why the ordering constraint that used to be spelled out here no longer has a subject.
$EnsureHook = Join-Path $OwnmindDir 'scripts\install-helpers\ensure-session-hook.cjs'
if (Test-Path $EnsureHook) {
  $hookResult = & node $EnsureHook --ownmind-dir $OwnmindDir @NodeBinArgs 2>&1
  if ($LASTEXITCODE -eq 0) {
    Write-Host "[ OK ] SessionStart hook: $hookResult"
  } else {
    Write-Host "[FAIL] SessionStart hook: $hookResult"
  }
} else {
  Write-Host "[WARN] ensure-session-hook.cjs not found; SessionStart hook left as-is"
}

# OwnMind monitor mod — v1.30.45, shared implementation (ensure-monitor-mod.cjs). Points
# Claude Code at mods\ownmind-monitor inside this checkout through settings.json "env";
# folders are joined with ';' on Windows. Opt out: create ~\.ownmind\.no-monitor-mod
$EnsureMod = Join-Path $OwnmindDir 'scripts\install-helpers\ensure-monitor-mod.cjs'
if (Test-Path $EnsureMod) {
  $modResult = & node $EnsureMod --ownmind-dir $OwnmindDir 2>&1
  if ($LASTEXITCODE -eq 0) {
    Write-Host "[ OK ] OwnMind mods: $modResult"
  } else {
    Write-Host "[FAIL] OwnMind mods: $modResult"
  }
}

# Background credentials — v1.26.87. A key that lives only in the environment works for the
# MCP (the AI tool hands it that environment) and for nothing else: the usage scanner runs
# from Task Scheduler, which does not inherit a shell. Same placement rule as the block
# above — it must come after the last write of settings.json.
# Opt out: create ~\.ownmind\.no-key-file
$EnsureKeyFile = Join-Path $OwnmindDir 'scripts\install-helpers\ensure-key-file.cjs'
if (Test-Path $EnsureKeyFile) {
  $keyResult = & node $EnsureKeyFile --ownmind-dir $OwnmindDir 2>&1
  if ($LASTEXITCODE -eq 0) {
    Write-Host "[ OK ] Background credentials: $keyResult"
  } else {
    Write-Host "[FAIL] Background credentials: $keyResult"
  }
} else {
  Write-Host "[WARN] ensure-key-file.cjs not found; credentials left as-is"
}

# --- 4d. 安裝 Git Hooks（Iron Rule Verification Engine）---
Write-Host "[INFO] Installing Git hooks (Iron Rule Verification Engine)"

# 建立所需目錄
$GitHookDirs = @(
  (Join-Path $HOME ".ownmind\shared"),
  (Join-Path $HOME ".ownmind\cache"),
  (Join-Path $HOME ".ownmind\logs"),
  (Join-Path $HOME ".ownmind\git-hooks"),
  (Join-Path $HOME ".ownmind\hooks")
)
foreach ($dir in $GitHookDirs) {
  New-Item -ItemType Directory -Force -Path $dir -ErrorAction SilentlyContinue | Out-Null
}

# Helper：src 跟 destDir\<leaf> 同路徑時就 skip copy
# （install.sh 用 `-ef` 比 inode；PS 改比 GetFullPath 解析後字串）
# v1.17.10 修 Bob 回報的 "Copy-Item cannot overwrite with itself ×4"
function Copy-IfDifferent {
  param([string]$Src, [string]$DestDir, [string]$Label)
  if (-not (Test-Path $Src)) { return }
  $leaf = Split-Path $Src -Leaf
  $dstPath = Join-Path $DestDir $leaf
  $srcFull = [System.IO.Path]::GetFullPath($Src)
  $dstFull = [System.IO.Path]::GetFullPath($dstPath)
  if ($srcFull -ieq $dstFull) {
    Write-Host "[INFO] $Label already at destination (git clone), skipping"
    return
  }
  Copy-Item $Src $DestDir -Force
  Write-Host "[INFO] Copied $Label"
}

# 複製 verification engine
$VerificationSrc = Join-Path $OwnmindDir "shared\verification.js"
Copy-IfDifferent -Src $VerificationSrc -DestDir (Join-Path $HOME ".ownmind\shared\") -Label "verification engine"

# 複製 git hook JS 檔案
# v1.26.150 — keep in step with HOOK_JS_FILES in install.sh; see the note there for why the
# copy is a no-op on a standard install and why a missing name fails quietly.
$GitHookJsFiles = @("ownmind-git-pre-commit.js", "ownmind-git-commit-msg.js", "ownmind-git-post-commit.js", "ownmind-verify-trigger.js", "ownmind-render-context.js")
foreach ($jsFile in $GitHookJsFiles) {
  $src = Join-Path $OwnmindDir "hooks\$jsFile"
  Copy-IfDifferent -Src $src -DestDir (Join-Path $HOME ".ownmind\hooks\") -Label $jsFile
}

# Windows: 安裝 sh wrapper（與 Mac/Linux 對齊；含 chain existing hooks 邏輯）
# 實作改點（v1.17.15, 回報者 Alice）：
# 1. 不再 inline 生 wrapper 內容（缺 chain 邏輯），改 copy source（hooks/ownmind-git-{pre,post}-commit）
# 2. Copy-AsLf 強制 LF 行尾，防 Windows core.autocrlf 把 sh script 轉 CRLF 導致 "Exec format error"
# 3. 偵測 sh.exe（Git for Windows 才有）；找不到時 fail-fast 並提示安裝來源
$PreCommitBat = Join-Path $HOME ".ownmind\git-hooks\pre-commit"
$PostCommitBat = Join-Path $HOME ".ownmind\git-hooks\post-commit"
$CommitMsgBat = Join-Path $HOME ".ownmind\git-hooks\commit-msg"
$PreCommitSrc = Join-Path $OwnmindDir "hooks\ownmind-git-pre-commit"
$PostCommitSrc = Join-Path $OwnmindDir "hooks\ownmind-git-post-commit"
$CommitMsgSrc = Join-Path $OwnmindDir "hooks\ownmind-git-commit-msg"
# Bug report #24: git runs pre-commit for an ordinary commit and pre-merge-commit for a
# merge, never both. Without this one a merge is checked by nothing.
$PreMergeCommitBat = Join-Path $HOME ".ownmind\git-hooks\pre-merge-commit"
$PreMergeCommitSrc = Join-Path $OwnmindDir "hooks\ownmind-git-pre-merge-commit"

# 偵測 sh.exe（Git for Windows 自帶）
$shPath = Test-ShAvailable
if (-not $shPath) {
  Write-Host '[WARN] sh.exe not found - git hooks cannot run ("Exec format error")' -ForegroundColor Yellow
  Write-Host "       Cause: your git is not Git for Windows (VS Code bundled / WinGet Microsoft.Git / Scoop git-minimal do not ship sh.exe)" -ForegroundColor Yellow
  Write-Host "       Fix:   install Git for Windows -> https://git-scm.com/download/win" -ForegroundColor Yellow
  Write-Host "       Skipping git hooks install" -ForegroundColor Yellow
  # Issue #200: update.ps1 installs the hooks and sets the path on a later auto-update once
  # Git for Windows is there. This file tells it they were skipped here, not removed by the owner.
  $hooksPending = Join-Path $HOME ".ownmind\git-hooks\.hooks-path-pending"
  try {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $hooksPending) | Out-Null
    [System.IO.File]::WriteAllText($hooksPending, "")
  } catch { }
} else {
  Write-Host "[INFO] sh.exe detected: $shPath" -ForegroundColor Gray
  if (Copy-AsLf -Src $PreCommitSrc -Dest $PreCommitBat) {
    Write-Host "[ OK ] Installed git pre-commit hook (LF)"
  } else {
    Write-Host "[WARN] source not found: $PreCommitSrc, skipping pre-commit hook" -ForegroundColor Yellow
  }
  if (Copy-AsLf -Src $PreMergeCommitSrc -Dest $PreMergeCommitBat) {
    Write-Host "[ OK ] Installed git pre-merge-commit hook (LF)"
  } else {
    Write-Host "[WARN] source not found: $PreMergeCommitSrc, skipping pre-merge-commit hook" -ForegroundColor Yellow
  }
  if (Copy-AsLf -Src $PostCommitSrc -Dest $PostCommitBat) {
    Write-Host "[ OK ] Installed git post-commit hook (LF)"
  } else {
    Write-Host "[WARN] source not found: $PostCommitSrc, skipping post-commit hook" -ForegroundColor Yellow
  }
  if (Copy-AsLf -Src $CommitMsgSrc -Dest $CommitMsgBat) {
    Write-Host "[ OK ] Installed git commit-msg hook (LF) (IR-024)"
  } else {
    Write-Host "[WARN] source not found: $CommitMsgSrc, skipping commit-msg hook" -ForegroundColor Yellow
  }

  # Every other hook name gets the pass-through (same list and reasoning as install.sh):
  # with core.hooksPath set globally git stops looking in each repository's .git/hooks, so
  # a hook name with no file here was skipped in silence — Git LFS's pre-push among them.
  $PassthroughSrc = Join-Path $OwnmindDir "hooks\ownmind-git-passthrough"
  $passthroughCount = 0
  foreach ($ptName in @("pre-push", "post-checkout", "post-merge")) {
    $ptDest = Join-Path $HOME ".ownmind\git-hooks\$ptName"
    # Never overwrite a hook that is not OwnMind's: with a global hooks path, `git lfs install`
    # writes its own pre-push here, and replacing it would break LFS for whoever set it up.
    if ((Test-Path $ptDest) -and -not ([System.IO.File]::ReadAllText($ptDest).Contains("OWNMIND-PASSTHROUGH-HOOK"))) {
      Write-Host "[INFO] Kept your own git $ptName hook in ~/.ownmind/git-hooks (not replaced)"
      continue
    }
    if (Copy-AsLf -Src $PassthroughSrc -Dest $ptDest) { $passthroughCount++ }
  }
  if ($passthroughCount -gt 0) {
    Write-Host "[ OK ] Installed $passthroughCount pass-through git hooks (repository hooks such as Git LFS pre-push keep running)"
  }

  # 設定 global git hooks path（只有 sh.exe 可用時才設，不然會壞所有 commit）
  $gitHooksPath = Join-Path $HOME ".ownmind\git-hooks"
  # Remember a global hooks path set before OwnMind, so OwnMind's hooks hand on to it. It
  # used to be overwritten and forgotten. Recorded once.
  $previousHooksPath = (git config --global --get core.hooksPath | Out-String).Trim()
  if ($previousHooksPath.StartsWith("~/") -or $previousHooksPath.StartsWith("~\")) { $previousHooksPath = Join-Path $HOME $previousHooksPath.Substring(2) }
  $previousRecord = Join-Path $gitHooksPath ".previous-hooks-path"
  # OwnMind's own directory can come back spelled C:\… or /c/… (install.sh under Git Bash);
  # any spelling ending in .ownmind/git-hooks is ours, not a previous path.
  $isOwnDir = ($previousHooksPath -replace '\\', '/').TrimEnd('/') -match '(^|/)\.ownmind/git-hooks$'
  if ($previousHooksPath -and -not $isOwnDir -and -not (Test-Path $previousRecord)) {
    # sh reads this file: forward slashes, no BOM, LF.
    [System.IO.File]::WriteAllText($previousRecord, ($previousHooksPath -replace '\\', '/') + "`n")
    Write-Host "[ OK ] Kept your previous global git hooks path; OwnMind's hooks will hand on to it: $previousHooksPath"
  }
  git config --global core.hooksPath $gitHooksPath
  Write-Host "[ OK ] Set git global hooks path: $gitHooksPath"
  Remove-Item -LiteralPath (Join-Path $gitHooksPath ".hooks-path-pending") -Force -ErrorAction SilentlyContinue
  try { [System.IO.File]::WriteAllText((Join-Path $gitHooksPath ".hooks-path-settled"), "") } catch { }
}

# --- 5. Cursor 設定（如果有 .cursor 目錄）---
$CursorDir = Join-Path $HOME ".cursor"
$CursorMcp = Join-Path $CursorDir "mcp.json"
if ((Test-Path $CursorDir) -or (Get-Command cursor -ErrorAction SilentlyContinue)) {
  New-Item -ItemType Directory -Force -Path $CursorDir | Out-Null
  if (Test-Path $CursorMcp) {
    # Read-modify-write like the Claude settings above; same reason for -Encoding UTF8.
    $content = Get-Content $CursorMcp -Raw -Encoding UTF8
    if ($content -match '"ownmind"') {
      Write-Host "[INFO] Cursor MCP already configured, skipping"
    } else {
      Write-Host "[INFO] Configuring Cursor MCP"
      $cursorSettings = $content | ConvertFrom-Json
      if (-not $cursorSettings.mcpServers) {
        $cursorSettings | Add-Member -NotePropertyName mcpServers -NotePropertyValue ([pscustomobject]@{})
      }
      $cursorSettings.mcpServers | Add-Member -NotePropertyName ownmind -NotePropertyValue ([pscustomobject]$McpConfig) -Force
      Write-Utf8NoBom -Path $CursorMcp -Content ($cursorSettings | ConvertTo-Json -Depth 100)
    }
  } else {
    Write-Host "[INFO] Configuring Cursor MCP"
    Write-Utf8NoBom -Path $CursorMcp -Content (@{ mcpServers = @{ ownmind = $McpConfig } } | ConvertTo-Json -Depth 100)
  }
}

# --- Always-on Usage Scanner（P6）---
# Opt-out：~/.ownmind/.no-usage-scanner 存在 → 跳過
$NoScannerFlag = Join-Path $OwnmindDir '.no-usage-scanner'
if (Test-Path $NoScannerFlag) {
  Write-Host "[INFO] Skipping usage scanner install (.no-usage-scanner opt-out)"
} else {
  Write-Host "[INFO] Installing usage scanner"
  # Scanner entry 已隨 repo clone 到 $OwnmindDir\hooks\ownmind-usage-scanner.js
  # 註冊 Task Scheduler（被呼叫腳本內建 node 偵測 + v20+ 驗證 + .node-path 快取）
  #
  # v1.26.106 — the registration output used to go through `| Tee-Object -FilePath`. Windows
  # PowerShell 5.1's Tee-Object has no -Encoding parameter, so it always wrote UTF-16LE;
  # self-check.cjs read that back as UTF-8 and uploaded NUL bytes to the server. Now the
  # output is collected, echoed with Write-Host (the half Tee-Object also did), and written
  # through Write-Utf8NoBom. Full account in scripts/install-helpers/read-text-file.cjs.
  #
  # This note lives above the block on purpose: install-ps1-scanner-task-check.test.js reads
  # a fixed window of characters after the first mention of the script name and requires the
  # exit-code check inside it, so a long comment between the call and the check reads as a
  # missing check. Keep prose out of that window.
  $RegisterScript = Join-Path $OwnmindDir 'scripts\windows\register-scanner-task.ps1'
  if (Test-Path $RegisterScript) {
    # v1.17.12 驗 exit code + Get-ScheduledTask（避免 silent fail）。
    # v1.17.67 IR-038：stdout+stderr 收進 log，self-check 會上傳給 admin 看根因。
    # logs 目錄已在 line 270-280 隨 $GitHookDirs 建好。
    $RegisterLogPath = Join-Path $OwnmindDir ('logs\register-task-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.log')
    $RegisterOutput = & powershell -ExecutionPolicy Bypass -File $RegisterScript 2>&1
    $regExit = $LASTEXITCODE
    # Where-Object first: a child that produced nothing pipes a single $null, and Write-Host
    # would print one blank line where Tee-Object printed nothing at all.
    $RegisterOutput | Where-Object { $null -ne $_ } | ForEach-Object { Write-Host $_ }
    Write-Utf8NoBom -Path $RegisterLogPath -Content ($RegisterOutput | Out-String)
    $taskOk = $null -ne (Get-ScheduledTask -TaskName 'OwnMind Usage Scanner' -ErrorAction SilentlyContinue)
    if ($regExit -eq 0 -and $taskOk) {
      Write-Host "[ OK ] Task Scheduler registered (runs every 120 min)" -ForegroundColor Green
    } else {
      Write-Host "[WARN] Task Scheduler registration failed (exit=$regExit, task_exists=$taskOk)" -ForegroundColor Yellow
      Write-Host "       Error log: $RegisterLogPath" -ForegroundColor Yellow
      Write-Host "       self-check will upload the log so admin can see root cause" -ForegroundColor Yellow
      Write-Host "       Manual retry:" -ForegroundColor Yellow
      Write-Host "     powershell -ExecutionPolicy Bypass -File $RegisterScript" -ForegroundColor Yellow
    }
  } else {
    Write-Host "[WARN] register-scanner-task.ps1 not found; run manually" -ForegroundColor Yellow
  }
}

# --- Run the daily sync once (bug report #35) ---
# Some parts are installed by scripts\update.ps1 alone: the ownmind-upgrade and
# ownmind-consolidate skills and the root packages (js-yaml, node-machine-id). A manual upgrade
# re-runs this installer and nothing else, so it reported success while those stayed at the
# previous version, and the daily update then found no new release and left them there until the
# next one. Running the same script keeps one copy of that work. The variable drops its two
# reports, because this script sends its own. In a child process, as every other caller runs it:
# it sets StrictMode and overwrites $HOME. A failure does not stop the install here; the artifact
# check below names whatever is missing.
$SyncScript = Join-Path $OwnmindDir 'scripts\update.ps1'
$env:OWNMIND_SYNC_FROM_INSTALLER = '1'
& powershell -NoProfile -ExecutionPolicy Bypass -File $SyncScript
$SyncStatus = $LASTEXITCODE
Remove-Item Env:OWNMIND_SYNC_FROM_INSTALLER -ErrorAction SilentlyContinue
if ($SyncStatus -ne 0) {
  Write-Host "[WARN] scripts\update.ps1 did not finish; the check below names anything missing" -ForegroundColor Yellow
}

# --- Did this run actually finish? The same list install.sh checks (install-artifacts.cjs). ---
# --home is passed for the same reason as there: node resolves it from USERPROFILE, and the two
# must agree on which tree was just written. stderr is left alone: merging it with 2>&1 under
# Windows PowerShell 5.1 wraps each line in an ErrorRecord.
$ArtifactCheck = Join-Path $OwnmindDir 'scripts\install-helpers\install-artifacts.cjs'
$InstallIncomplete = $false
if (Test-Path $ArtifactCheck) {
  & node $ArtifactCheck --ownmind-dir $OwnmindDir --home $HOME
  $InstallIncomplete = ($LASTEXITCODE -ne 0)
}

# v1.17.63: self-check 把所有元件真實狀態抓下來、寫 log + 上傳
# 包 try/catch：若 user 的 $ErrorActionPreference=Stop，沒包會中斷後面的安裝完成訊息
#
# v1.26.134 — this runs BEFORE the completion banner now, and its failure is reported.
#
# The banner used to print first, so "OwnMind installation complete" appeared above whatever
# the checks then found, and a `[FAIL]` line arrived underneath a sentence that had already
# declared success. The empty catch made the other half of it: if self-check itself threw,
# nothing was said at all and the run still read as complete. IR-001 is about exactly this
# ordering — the installer's claim is not evidence, so the evidence goes first.
$SelfCheckScript = Join-Path $OwnmindDir 'scripts\install-helpers\self-check.cjs'
if (Test-Path $SelfCheckScript) {
  try { & node $SelfCheckScript --trigger=post_install }
  catch {
    Write-Host "[WARN] self-check could not run: $_" -ForegroundColor Yellow
    Write-Host "       nothing below has been verified; check the components yourself" -ForegroundColor Yellow
  }
} else {
  Write-Host "[WARN] self-check.cjs not found (stale upgrade?) - nothing below has been verified" -ForegroundColor Yellow
}

# Exit 2, as install.sh does: it ran to the end and is incomplete. interactive-upgrade.ps1 rolls
# back on any other failure, and a rollback cannot create the missing parts.
if ($InstallIncomplete) {
  Report-Error -Kind "install_incomplete" -Detail "install.ps1 finished with parts missing or out of date; the self-check names them"
  Write-Host "[FAIL] Installation did not complete." -ForegroundColor Red
  Write-Host "ERROR:install_incomplete:Installation did not complete."
  Write-Host "FIX:retry_install:$(Get-OwnMindRetryCommand)"
  exit 2
}

Write-Host ""
Write-Host "OwnMind installation complete" -ForegroundColor Green
Write-Host "   (see the self-check above for what was actually verified)"
Write-Host ""
Write-Host "   MCP Server: $OwnmindDir\mcp\index.js"
Write-Host "   API URL:    $ApiUrl"
Write-Host "   API Key:    $($ApiKey.Substring(0,4))****$($ApiKey.Substring($ApiKey.Length-4))"
Write-Host "   Launch:     cmd.exe + start.cmd (Windows compatible)"
if (-not $HasBash) {
  Write-Host "   Hooks:      executed via Node.js (bash not detected)" -ForegroundColor Yellow
}
Write-Host "   Git Hooks:  pre-commit + post-commit（Iron Rule Verification）"
Write-Host ""
# zero-touch-install, Task 14: the colleague gets a desktop notification once memory has really
# loaded. That happens in the next conversation, after this script has exited, so a watcher
# (scripts\install-helpers\first-load-watch.cjs) waits for it for up to ten minutes. The script
# starts the real watcher in its own session without the key in its environment and returns at
# once; Start-Process -WindowStyle Hidden only keeps this short call from flashing a console
# window. It reads the key from the credentials files itself: nothing secret is in its arguments.
# The upgraders set OWNMIND_SKIP_FIRST_LOAD_WATCH=1, because an update must not pop a notification.
if ($env:OWNMIND_SKIP_FIRST_LOAD_WATCH -ne '1') {
  try {
    $WatchScript = Join-Path $OwnmindDir 'scripts\install-helpers\first-load-watch.cjs'
    $WatchNode = $env:OWNMIND_NODE
    if (-not $WatchNode) {
      $found = Get-Command node -CommandType Application -ErrorAction SilentlyContinue
      if ($found) { $WatchNode = [string]@($found)[0].Source }
    }
    if ($WatchNode -and (Test-Path -LiteralPath $WatchScript)) {
      Start-Process -WindowStyle Hidden -FilePath $WatchNode -ArgumentList @("`"$WatchScript`"", '--since', $InstallStartedAt)
    }
  } catch { }
}
# What the AI does next depends on where it is running (zero-touch-install, Task 12):
#   Claude desktop app (CLAUDE_CODE_ENTRYPOINT=claude-desktop, or CLAUDE_CODE_DESKTOP_APP_VERSION set)
#     -> NEXT:verify:new-session   the AI opens a verification conversation itself
#   Claude Code in a terminal (CLAUDE_CODE_ENTRYPOINT=cli, or unset with a terminal on stdin)
#     -> NEXT:verify:manual:<sentence about /exit and claude>
#   anything else -> NEXT:verify:manual:<sentence about a new conversation>
# This is the last line printed: whatever reads the output last reads the instruction.
$HasTerminal = $false
try { $HasTerminal = ([Environment]::UserInteractive -and -not [Console]::IsInputRedirected) } catch { }
$NextLine = ''
$NextEnglish = ''
if ($env:CLAUDE_CODE_ENTRYPOINT -eq 'claude-desktop' -or $env:CLAUDE_CODE_DESKTOP_APP_VERSION) {
  $NextEnglish = 'NEXT:verify:new-session:OwnMind install check'
  $NextLine = Write-OwnMindLocalized -Prefix 'NEXT:verify:new-session:' -Command @('say', 'install.verify.session_title') -Literal "OwnMind install check"
} elseif ($env:CLAUDE_CODE_ENTRYPOINT -eq 'cli' -or (-not $env:CLAUDE_CODE_ENTRYPOINT -and $HasTerminal)) {
  $NextEnglish = 'NEXT:verify:manual:OwnMind is installed. Type /exit, then run claude again, and your memory will load.'
  $NextLine = Write-OwnMindLocalized -Prefix 'NEXT:verify:manual:' -Command @('say', 'install.next.verify_manual_terminal') -Literal "OwnMind is installed. Type /exit, then run claude again, and your memory will load."
} else {
  $NextEnglish = 'NEXT:verify:manual:OwnMind is installed. Start a new conversation and your memory will load.'
  $NextLine = Write-OwnMindLocalized -Prefix 'NEXT:verify:manual:' -Command @('say', 'install.next.verify_manual_generic') -Literal "OwnMind is installed. Start a new conversation and your memory will load."
}
# bootstrap asked for a copy (OWNMIND_NEXT_FILE) so that it can print the line again as its own last line
if ($env:OWNMIND_NEXT_FILE -and $NextLine) {
  try { [System.IO.File]::WriteAllText($env:OWNMIND_NEXT_FILE, "$NextLine`n$NextEnglish`n", (New-Object System.Text.UTF8Encoding $false)) } catch { }
}
