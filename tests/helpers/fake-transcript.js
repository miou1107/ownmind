/**
 * A Claude Code transcript, written the way the real one is, from a short description.
 *
 * Field names were read off a real `claude -p` session on 2.1.314: user entries carry
 * `promptId`, a tool result is a user entry whose content is a `tool_result` block, a hook's
 * pushback is a user entry with `isMeta: true` and the same `promptId` as the message it answers.
 */

import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from './temp-dir.js';

/**
 * @param {Array<object>} steps in order, each one of
 *   { user: 'text', id?: 'p1' }                       the person's message, starts a turn
 *   { call: 'Bash', input: {...}, result: '...', error?: true }
 *   { say: 'text' }                                   assistant text
 *   { meta: 'text' }                                  a hook's feedback
 *   { raw: {...} }                                    any other line, as is
 */
export function transcriptLines(steps) {
  const lines = [];
  let promptId = 'p0';
  let n = 0;
  for (const s of steps) {
    if ('user' in s) {
      promptId = s.id || `p${lines.length}`;
      lines.push({ type: 'user', promptId, message: { role: 'user', content: s.user } });
    } else if ('call' in s) {
      const id = `toolu_${n += 1}`;
      lines.push({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: s.call, input: s.input || {} }] } });
      lines.push({
        type: 'user',
        promptId,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: s.result ?? '', ...(s.error && { is_error: true }) }] },
      });
    } else if ('say' in s) {
      lines.push({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: s.say }] } });
    } else if ('meta' in s) {
      lines.push({ type: 'user', isMeta: true, promptId, message: { role: 'user', content: s.meta } });
    } else if ('raw' in s) {
      lines.push(s.raw);
    }
  }
  return lines;
}

export function writeTranscript(steps, dir = tempDir('om-transcript-')) {
  const file = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(file, transcriptLines(steps).map((l) => JSON.stringify(l)).join('\n') + '\n');
  return file;
}
