/**
 * The claim call that the two consolidation texts tell the background subagent to make: the
 * session-start line (hooks/lib/render-session-context.js) and the `ownmind-consolidate`
 * skill. Shared by tests/consolidation-claim-instructions.test.js and its real-database twin.
 *
 * Nothing here may import server code: src/utils/db.js builds its pool from DB_* when it is
 * first loaded, and the real-database test sets those only after its imports.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderSessionContext } from '../../hooks/lib/render-session-context.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Arguments of the first `ownmind_task_claim({ ... })` in `text`. A bare key (`{ id }`) is
 * kept as a placeholder; `true` / `false` become booleans; anything else stays text.
 */
export function claimCallArgs(text, where) {
  const m = text.match(/ownmind_task_claim\(\{([^}]*)\}\)/);
  assert.ok(m, `${where} names no ownmind_task_claim({ ... }) call`);
  const args = {};
  for (const part of m[1].split(',')) {
    const [key, raw] = part.split(':').map((s) => s.trim());
    if (!key) continue;
    if (raw === undefined) args[key] = `<${key}>`;
    else if (raw === 'true') args[key] = true;
    else if (raw === 'false') args[key] = false;
    else args[key] = raw;
  }
  return args;
}

/** The body the MCP client sends for those arguments (mcp/index.js, case "ownmind_task_claim"). */
export function claimBody(args, sessionId) {
  return { tool: 'claude-code', session_id: sessionId, scheduled_run: args.scheduled_run === true || args.scheduled_run === 'true' };
}

export function sessionStartText(card) {
  return renderSessionContext(
    { server_version: '1.33.22', consolidation: { card, report: null, questions: [] } },
    [],
    { tip: () => '', t: (key) => key },
  );
}

/** The block the session-start context prints for an open consolidation card. */
export function consolidationBlock(out, id) {
  const start = out.indexOf(`## Memory consolidation card #${id} is open`);
  assert.notEqual(start, -1, 'the session-start context has no consolidation card block');
  const end = out.indexOf('\n## ', start + 1);
  return out.slice(start, end === -1 ? undefined : end);
}

/** The skill's section the subagent follows first: "Run it in the background". */
export function skillRunSection() {
  const skill = readFileSync(path.join(repoRoot, 'skills', 'ownmind-consolidate.md'), 'utf8');
  const start = skill.indexOf('## Run it in the background');
  assert.notEqual(start, -1, 'the skill has no "Run it in the background" section');
  return skill.slice(start, skill.indexOf('\n## ', start + 1));
}
