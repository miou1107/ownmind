/**
 * What the assistant actually did, read from the Claude Code transcript.
 *
 * The reply check reads the last 256KB and keeps text only. Judging whether a conclusion was
 * looked up needs the calls and their results, back to the message the user sent: measured over a
 * week of real use, one turn in five is larger than 256KB and one in a hundred is over 2MB. So this
 * reads further back until it has the start of the turn, and says so when it does not.
 */

import fs from 'node:fs';

const FIRST_READ = 2 * 1024 * 1024;
const MAX_READ = 32 * 1024 * 1024;
/** Earlier turns to keep: a follow-up question is usually answered from the last few. */
const EARLIER_TURNS = 5;

function readTail(file, size, bytes) {
  const length = Math.min(size, bytes);
  const fd = fs.openSync(file, 'r');
  try {
    const chunk = Buffer.alloc(length);
    fs.readSync(fd, chunk, 0, length, size - length);
    const text = chunk.toString('utf8');
    // Starting mid-line leaves half a JSON object in front.
    return length < size ? text.slice(text.indexOf('\n') + 1) : text;
  } finally {
    fs.closeSync(fd);
  }
}

function asText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : JSON.stringify(content);
  return content.map((p) => (typeof p?.text === 'string' ? p.text : `[${p?.type || 'block'}]`)).join('\n');
}

/** Exported so a week of real transcripts can be replayed turn by turn. */
export function parseTurns(text) {
  const turns = [{ prompt: null, promptId: null, calls: [], reply: '' }];
  const byId = new Map();
  for (const line of text.split('\n')) {
    // Attachments and request dumps are most of the file and none of the record.
    if (!line.includes('"type":"assistant"') && !line.includes('"type":"user"')) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.isSidechain) continue;
    const content = e.message?.content;
    if (e.type === 'assistant' && Array.isArray(content)) {
      for (const p of content) {
        if (p?.type === 'text' && typeof p.text === 'string' && p.text.trim()) turns.at(-1).reply = p.text;
        if (p?.type !== 'tool_use') continue;
        const call = { name: String(p.name || ''), input: JSON.stringify(p.input ?? {}), result: '', isError: false };
        turns.at(-1).calls.push(call);
        if (p.id) byId.set(p.id, call);
      }
      continue;
    }
    if (e.type !== 'user') continue;
    const results = Array.isArray(content) ? content.filter((p) => p?.type === 'tool_result') : [];
    for (const p of results) {
      const call = byId.get(p.tool_use_id);
      if (call) Object.assign(call, { result: asText(p.content), isError: p.is_error === true });
    }
    // A hook's feedback, an injected note and the summary left by a compaction are not the person
    // speaking; the turn they land in goes on.
    if (results.length || e.isMeta || e.isCompactSummary) continue;
    const prompt = asText(content);
    const last = turns.at(-1);
    // One message can be written as several entries (a slash command and its output).
    if (last.prompt !== null && e.promptId && last.promptId === e.promptId) last.prompt += `\n${prompt}`;
    else turns.push({ prompt, promptId: e.promptId || e.uuid || null, calls: [], reply: '' });
  }
  return turns;
}

/**
 * @param {string} file transcript path
 * @returns {null | {complete: boolean, promptKey: string|null,
 *   current: {prompt: string|null, calls: Array<{name, input, result, isError}>},
 *   earlier: Array<{prompt: string|null, calls: Array}>}}
 *   `complete: false` means the start of the turn was not found, so nothing may be concluded from
 *   a call being absent.
 */
export function readTurnRecord(file, { promptId = null, firstRead = FIRST_READ, maxRead = MAX_READ } = {}) {
  try {
    const { size } = fs.statSync(file);
    let turns = [];
    for (let bytes = firstRead; ; bytes *= 4) {
      turns = parseTurns(readTail(file, size, Math.min(bytes, maxRead)));
      // Two starts: this turn's and the previous one's, which is where a follow-up was looked up.
      if (bytes >= size || bytes >= maxRead || turns.length > 2) break;
    }
    const current = turns.at(-1);
    return {
      complete: current.prompt !== null,
      promptKey: promptId || current.promptId,
      current: { prompt: current.prompt, calls: current.calls },
      earlier: turns.slice(0, -1).filter((t) => t.prompt !== null || t.calls.length).slice(-EARLIER_TURNS)
        .map(({ prompt, calls }) => ({ prompt, calls })),
    };
  } catch {
    return null;
  }
}
