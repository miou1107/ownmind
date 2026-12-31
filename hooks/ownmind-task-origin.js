#!/usr/bin/env node
/**
 * OwnMind task-origin hook (issue #242, part 2) — PostToolUse, matcher
 * `mcp__ownmind__ownmind_task_create`.
 *
 * Right after the AI writes a task card, this records on the card where it was written: the
 * Claude Code conversation (`session_id`), its working folder (`cwd`) and this machine's name.
 * The server keeps it for the card's owner alone and accepts it once, within 10 minutes of the
 * create (src/routes/tasks.js, PUT /:id/origin). The trial's program that puts a card's result
 * back into its original conversation reads it; OwnMind itself only stores it.
 *
 * Why a hook and not the MCP: the MCP server is not told which conversation called it. The
 * hook input carries `session_id` and `cwd`, and `tool_response` carries the new card's id.
 *
 * Contract: never in the way. It waits at most ORIGIN_TIMEOUT_MS for the server, prints
 * nothing on stdout or stderr, and always exits 0. A failure leaves the card without an
 * origin and one line `task_origin_failed` in ~/.ownmind/logs/<date>.jsonl; a success leaves
 * one line `task_origin_recorded` there, with the card's id alone (issue #242: with neither
 * line, the hook did not run or found no card). Never the folder or machine itself.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { fileURLToPath } from 'node:url';
import { readCredentials } from '../shared/helpers.js';
import { localDateOnly, localIsoTimestamp } from '../shared/local-date.js';

export const ORIGIN_TIMEOUT_MS = 1500;
const TOOL_NAME = 'mcp__ownmind__ownmind_task_create';
// The section label mcp/index.js gives this tool's answer (TYPE_MAP.ownmind_task_create);
// tests/task-origin.test.js keeps the two equal.
export const CREATED_LABEL = 'Task card created';

/**
 * The text parts of a tool answer, in either shape Claude Code sends to PostToolUse:
 * a plain list (MCP tools) or `{ content: [...] }` (other tools, older versions). Same reading
 * as hooks/ownmind-tty-echo.cjs.
 */
function responseText(toolResponse) {
  const tr = toolResponse || {};
  const parts = Array.isArray(tr) ? tr : (Array.isArray(tr.content) ? tr.content : []);
  return parts.map((p) => (p && typeof p.text === 'string' ? p.text : '')).filter(Boolean).join('\n');
}

/**
 * The id of the card ownmind_task_create just wrote, or null.
 *
 * The answer is composed by mcp/lib/compose-tool-response.js: an optional broadcast, then
 * `[OwnMind vX] Task card created:` and the server's answer as indented JSON, then a tip. Only
 * that section, at the start of a line, is read: a broadcast or notice that carries JSON of its
 * own must never be taken for the new card. The JSON's top level closes with a `}` alone on its
 * line, which nothing inside it can produce.
 */
export function extractCreatedCardId(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const tool = payload.tool_name || payload.toolName;
  if (tool && tool !== TOOL_NAME) return null;
  const text = responseText(payload.tool_response ?? payload.toolResponse);
  if (!text) return null;
  const head = text.match(new RegExp(`(?:^|\\n)\\[OwnMind v[\\d.]+\\] ${CREATED_LABEL}:\\n\\{`));
  if (!head) return null;
  const start = head.index + head[0].length - 1;
  const end = text.indexOf('\n}', start);
  if (end < 0) return null;
  try {
    const card = JSON.parse(text.slice(start, end + 2));
    return Number.isSafeInteger(card?.id) && card.id > 0 ? card.id : null;
  } catch {
    return null;
  }
}

/** `{ session_id, cwd, machine }` from the hook input and this machine, or null if one is missing. */
export function buildOrigin(payload, hostname = os.hostname) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const pick = (v) => (typeof v === 'string' ? v.trim() : '');
  let machine = '';
  try { machine = pick(hostname()); } catch { machine = ''; }
  const origin = { session_id: pick(p.session_id), cwd: pick(p.cwd), machine };
  return origin.session_id && origin.cwd && origin.machine ? origin : null;
}

function logLine(event, details) {
  try {
    const dir = path.join(os.homedir(), '.ownmind', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const now = new Date();
    fs.appendFileSync(path.join(dir, `${localDateOnly(now)}.jsonl`),
      `${JSON.stringify({ ts: localIsoTimestamp(now), event, tool: 'claude-code', source: 'hook', details })}\n`);
  } catch { /* a missing log line must not cost anything else */ }
}

/** PUT a JSON body; resolves `{ status }`, rejects on a network error or past `timeoutMs`. */
function putJson(url, apiKey, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const mod = url.startsWith('https') ? https : http;
    const timer = setTimeout(() => { req.destroy(new Error('timeout')); }, timeoutMs);
    const req = mod.request(url, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      },
    }, (res) => {
      res.resume();
      res.on('end', () => { clearTimeout(timer); resolve({ status: res.statusCode }); });
    });
    req.on('error', (err) => { clearTimeout(timer); reject(err); });
    req.end(payload);
  });
}

/**
 * @returns {Promise<'recorded'|'no_card'|'no_origin'|'no_credentials'|'refused'|'unreachable'>}
 */
export async function recordOrigin(payload, {
  credentials = readCredentials, put = putJson, log = logLine, hostname = os.hostname,
} = {}) {
  const id = extractCreatedCardId(payload);
  // No card was written (the create failed, or was queued offline): nothing to record.
  if (!id) return 'no_card';
  const origin = buildOrigin(payload, hostname);
  if (!origin) { log('task_origin_failed', { reason: 'no_origin', id }); return 'no_origin'; }
  let creds = {};
  try { creds = credentials() || {}; } catch { creds = {}; }
  if (!creds.apiUrl || !creds.apiKey) { log('task_origin_failed', { reason: 'no_credentials', id }); return 'no_credentials'; }
  const url = `${String(creds.apiUrl).replace(/\/$/, '')}/api/tasks/${id}/origin`;
  try {
    const res = await put(url, creds.apiKey, origin, ORIGIN_TIMEOUT_MS);
    if (res && res.status >= 200 && res.status < 300) { log('task_origin_recorded', { id }); return 'recorded'; }
    log('task_origin_failed', { reason: 'refused', status: res?.status ?? null, id });
    return 'refused';
  } catch (err) {
    log('task_origin_failed', { reason: 'unreachable', error: String(err?.message || err).slice(0, 200), id });
    return 'unreachable';
  }
}

function readStdin() {
  return new Promise((resolve) => {
    let buf = '';
    if (process.stdin.isTTY) { resolve(''); return; }
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { buf += c; });
    process.stdin.on('end', () => resolve(buf));
    process.stdin.on('error', () => resolve(buf));
    setTimeout(() => resolve(buf), 1000).unref();
  });
}

async function main() {
  try {
    let payload = null;
    try { payload = JSON.parse((await readStdin()) || 'null'); } catch { payload = null; }
    await recordOrigin(payload);
  } catch { /* never in the way */ }
  // Let the loop drain; force the exit only if a socket still holds it. Calling exit() while
  // libuv tears a connection down aborts Node on Windows (hooks/lib/session-start-output.js).
  setTimeout(() => process.exit(0), 300).unref();
}

function invokedDirectly() {
  try {
    return Boolean(process.argv[1])
      && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) main();
