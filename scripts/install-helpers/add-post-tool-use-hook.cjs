#!/usr/bin/env node
/**
 * v1.17.71 — install-time helper: writes the OwnMind PostToolUse hook into ~/.claude/settings.json.
 *
 * Purpose: lets OwnMind tool-result banners bypass the Claude Code UI and go straight to the user terminal.
 *
 * Issue #242, part 2: a second entry, matcher `mcp__ownmind__ownmind_task_create`, runs
 * hooks/ownmind-task-origin.js, which records on a new task card the conversation it was written
 * in. Every installer and updater (install.sh, install.ps1, scripts/update.sh, update.ps1) runs
 * this helper, so an upgrade adds it too.
 *
 * Behavior (idempotent):
 *   - settings.json missing → create a new file with a hooks block.
 *   - exists but no hooks block → add one.
 *   - the banner entry: added when no command mentions 'ownmind-tty-echo', left alone otherwise.
 *   - the task-origin entry: added when missing, its command repaired when it points elsewhere
 *     (ensureEntry in ensure-pretooluse-hooks.cjs, the same rule as the PreToolUse hooks).
 *   - nothing to add or repair → no write, report "skipped".
 *
 * Before write, backup to settings.json.bak.<ts>; rollback on failure.
 *
 * Usage:
 *   node add-post-tool-use-hook.cjs <settings.json path> [--ownmind-dir <path>] [--node-bin <path>]
 *
 *   --node-bin: absolute path of the private Node runtime, passed by the installers only on a
 *   machine that has no other Node; the command then starts with it, quoted. An entry that is
 *   already present is left as it is, in either shape (node-command.cjs).
 *
 * Exit codes:
 *   0  — success (including skipped)
 *   1  — failure (already rolled back)
 */

'use strict';

const fs = require('fs');
const path = require('path');
// v1.26.131 - os.homedir() as the last resort: HOME is unset on Windows, and the two
// expressions this replaced produced a relative path and a TypeError respectively.
const os = require('os');
const { nodeInvocation, effectiveNodeBin } = require('./node-command.cjs');
const { ensureEntry } = require('./ensure-pretooluse-hooks.cjs');

const MATCHER = 'mcp__ownmind__.*';
// Identify whether the hook already exists by looking for 'ownmind-tty-echo' in the command string.
// We don't rely on a dedicated `name` field because the official Claude Code hook schema only
// has type + command + timeout — extra fields are tolerated but shouldn't be depended on.
const HOOK_IDENTIFIER_SUBSTR = 'ownmind-tty-echo';

// Issue #242, part 2. Exact tool name: the hook only reads ownmind_task_create's answer.
const TASK_ORIGIN_MATCHER = 'mcp__ownmind__ownmind_task_create';
const TASK_ORIGIN_IDENTIFIER_SUBSTR = 'ownmind-task-origin';

/**
 * The task-origin command. Forward slashes, as the PreToolUse commands are written, so the
 * repair compares one spelling on every platform.
 */
function buildTaskOriginCmd(ownmindDir, nodeBin) {
  const hookPath = path.join(ownmindDir, 'hooks', 'ownmind-task-origin.js').replace(/\\/g, '/');
  return `${nodeInvocation(nodeBin)} "${hookPath}"`;
}

function buildHookEntry(ownmindDir, nodeBin) {
  // Use an absolute path and invoke node directly — avoids PATH resolution issues.
  // The directory string may contain whitespace → wrap in double quotes so the shell parses correctly.
  const hookPath = path.join(ownmindDir, 'hooks', 'ownmind-tty-echo.cjs');
  const cmd = `${nodeInvocation(nodeBin)} "${hookPath}"`;
  return {
    matcher: MATCHER,
    hooks: [
      { type: 'command', command: cmd },
    ],
  };
}

/**
 * @returns {{ status: 'created' | 'added' | 'repaired' | 'skipped' | 'error', message?: string }}
 */
function addHook(settingsPath, ownmindDir, { nodeBin } = {}) {
  const entry = buildHookEntry(ownmindDir, nodeBin);
  let raw = '';
  let existed = false;
  try {
    raw = fs.readFileSync(settingsPath, 'utf8');
    existed = true;
  } catch (e) {
    if (e.code !== 'ENOENT') return { status: 'error', message: `read failed: ${e.message}` };
  }

  let settings;
  if (existed && raw.trim()) {
    try { settings = JSON.parse(raw); }
    catch (e) { return { status: 'error', message: `JSON parse failed: ${e.message}` }; }
  } else {
    settings = {};
  }

  if (!settings.hooks || typeof settings.hooks !== 'object') {
    settings.hooks = {};
  }
  if (!Array.isArray(settings.hooks.PostToolUse)) {
    settings.hooks.PostToolUse = [];
  }

  // Idempotency check: see if any hook.command contains ownmind-tty-echo.
  const alreadyAdded = settings.hooks.PostToolUse.some((group) => {
    if (!group || !Array.isArray(group.hooks)) return false;
    return group.hooks.some((h) => {
      if (!h || typeof h.command !== 'string') return false;
      return h.command.includes(HOOK_IDENTIFIER_SUBSTR);
    });
  });
  let added = false;
  if (!alreadyAdded) {
    settings.hooks.PostToolUse.push(entry);
    added = true;
  }

  // Without a requested nodeBin (every updater run), keep a private runtime an OwnMind entry
  // already runs and that still exists (node-command.cjs).
  const ourCommands = settings.hooks.PostToolUse
    .flatMap((g) => (g && Array.isArray(g.hooks) ? g.hooks : []))
    .map((h) => (h && typeof h.command === 'string' ? h.command : ''))
    .filter((c) => c.includes(HOOK_IDENTIFIER_SUBSTR) || c.includes(TASK_ORIGIN_IDENTIFIER_SUBSTR));
  const originNodeBin = effectiveNodeBin(ourCommands, { nodeBin });
  const origin = ensureEntry(
    settings.hooks.PostToolUse, TASK_ORIGIN_MATCHER, TASK_ORIGIN_IDENTIFIER_SUBSTR,
    buildTaskOriginCmd(ownmindDir, originNodeBin), { nodeBin: originNodeBin },
  );
  if (origin.action === 'added') added = true;
  const repaired = origin.action === 'repaired';

  if (!added && !repaired) {
    return { status: 'skipped', message: 'already present' };
  }

  // Backup the existing file (if any).
  let backupPath = null;
  if (existed) {
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    backupPath = `${settingsPath}.bak.${ts}`;
    try { fs.copyFileSync(settingsPath, backupPath); }
    catch (e) { return { status: 'error', message: `backup failed: ${e.message}` }; }
  }

  // Atomic write: tmp + rename.
  const tmpPath = `${settingsPath}.tmp`;
  try {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(tmpPath, JSON.stringify(settings, null, 2) + '\n');
    fs.renameSync(tmpPath, settingsPath);
  } catch (e) {
    // Rollback: remove tmp, restore from backup.
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    if (backupPath) {
      try { fs.copyFileSync(backupPath, settingsPath); } catch { /* ignore */ }
    }
    return { status: 'error', message: `write failed: ${e.message}` };
  }

  const status = !existed ? 'created' : (added ? 'added' : 'repaired');
  const notes = [repaired ? `task-origin hook was: ${origin.from}` : '', backupPath ? `backup: ${backupPath}` : ''].filter(Boolean);
  return { status, message: notes.join('; ') };
}

// CLI
if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length < 1) {
    console.error('Usage: node add-post-tool-use-hook.cjs <settings.json path> [--ownmind-dir <path>]');
    process.exit(1);
  }
  const settingsPath = args[0];
  let ownmindDir = path.join(process.env.HOME || process.env.USERPROFILE || os.homedir(), '.ownmind');
  const idx = args.indexOf('--ownmind-dir');
  if (idx >= 0 && args[idx + 1]) ownmindDir = args[idx + 1];
  const nodeIdx = args.indexOf('--node-bin');
  const nodeBin = nodeIdx >= 0 && args[nodeIdx + 1] ? args[nodeIdx + 1] : undefined;

  let result;
  try {
    result = addHook(settingsPath, ownmindDir, { nodeBin });
  } catch (e) {
    result = { status: 'error', message: e.message };
  }
  if (result.status === 'error') {
    console.error(`[add-post-tool-use-hook] ERROR: ${result.message}`);
    process.exit(1);
  }
  console.log(`[add-post-tool-use-hook] ${result.status}${result.message ? ' (' + result.message + ')' : ''}`);
  process.exit(0);
}

module.exports = {
  addHook, buildHookEntry, buildTaskOriginCmd,
  MATCHER, HOOK_IDENTIFIER_SUBSTR, TASK_ORIGIN_MATCHER, TASK_ORIGIN_IDENTIFIER_SUBSTR,
};
