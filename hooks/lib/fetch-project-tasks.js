/**
 * v1.31.3 — the current project's task cards for the session-start context.
 *
 * Not part of the cached init payload on purpose: the cache is served whenever the memory
 * table has not moved, and cards move without it. So the session-start hook asks for them
 * separately, every start, with a short timeout, and merges the answer into the init data
 * before rendering. Nothing to say (no project, no credentials, no server, no table): null,
 * which the renderer treats as no block.
 */

import https from 'https';
import http from 'http';

const TIMEOUT_MS = 3000;
const MAX_CARDS = 5;

export function getJson(url, apiKey, timeout = TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http;
    const req = mod.get(url, { headers: { Authorization: `Bearer ${apiKey}` }, timeout }, (res) => {
      res.setEncoding('utf8'); // a piece can end in the middle of a character
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
  });
}

/**
 * @param {object} opts
 * @param {string} opts.apiUrl
 * @param {string} opts.apiKey
 * @param {string|null} opts.project   resolveProjectName()'s answer
 * @param {Function} [opts.fetchJson]  injection point for tests
 * @returns {Promise<{ project: string, cards: Array }|null>}
 */
export async function fetchProjectTasks({ apiUrl, apiKey, project, fetchJson = getJson }) {
  if (!apiUrl || !apiKey || !project) return null;
  try {
    const res = await fetchJson(`${apiUrl.replace(/\/$/, '')}/api/tasks?project=${encodeURIComponent(project)}`, apiKey);
    if (res.status !== 200) return null;
    const rows = JSON.parse(res.body);
    if (!Array.isArray(rows)) return null;
    // The server says whether a card is held by this account (`held_by_me`) and whether this
    // account opened it (`opened_by_me`); the hook never has to know its own id.
    // Issue #242: an overdue card this person opened first, then the ones they hold, then the
    // rest, and only then the cut to five. A colleague's overdue card is listed as before:
    // a run takes only its own account's cards, so it is that colleague's to be told about.
    const isMineOverdue = (r) => r.overdue === true && r.opened_by_me === true;
    const overdue = rows.filter(isMineOverdue);
    const rest = rows.filter((r) => !isMineOverdue(r));
    const mine = rest.filter((r) => r.held_by_me === true);
    const others = rest.filter((r) => r.held_by_me !== true);
    // Issue #242: the server says whether a card still waits for its time (`too_early`),
    // waits for its owner (`needs_owner`), or is past its time and not done (`overdue`), by
    // its own clock; each marker rides only when it applies.
    const cards = [...overdue, ...mine, ...others].slice(0, MAX_CARDS).map((r) => ({
      id: r.id,
      title: r.title,
      status: r.status,
      holder: r.held_by_me === true ? 'you' : (r.claimed_by ? (r.holder_name || null) : null),
      ...(r.too_early === true && r.not_before ? { not_before: r.not_before } : {}),
      ...(r.needs_owner === true ? { needs_owner: true } : {}),
      ...(isMineOverdue(r) && r.not_before ? { not_before: r.not_before, overdue: true } : {}),
    }));
    return { project, cards };
  } catch {
    return null;
  }
}

/**
 * Issue #242, part 2 — results of this person's cards in this project that nobody has told
 * them yet, for the session-start block. Live, like the cards: never part of the cached init.
 *
 * The server answers an object. A list means an older server that does not know
 * `results=unseen` and answered with the project's open cards: those are not results, so
 * nothing is said. Nothing to tell, or no answer: null, which the renderer treats as no block.
 *
 * @returns {Promise<{ project: string, total: number, results: Array }|null>}
 */
export async function fetchUnseenResults({ apiUrl, apiKey, project, fetchJson = getJson }) {
  if (!apiUrl || !apiKey || !project) return null;
  try {
    const res = await fetchJson(`${apiUrl.replace(/\/$/, '')}/api/tasks?results=unseen&project=${encodeURIComponent(project)}`, apiKey);
    if (res.status !== 200) return null;
    const body = JSON.parse(res.body);
    if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray(body.results)) return null;
    const results = body.results
      .filter((r) => r && typeof r === 'object' && r.id != null)
      .map((r) => ({
        id: r.id,
        title: r.title,
        result: typeof r.result === 'string' ? r.result : '',
        links: r.links && typeof r.links === 'object' && !Array.isArray(r.links) ? r.links : {},
        done_at: r.done_at || null,
        holder: r.holder_name || null,
      }));
    if (results.length === 0) return null;
    const total = Number.isFinite(Number(body.total)) ? Math.max(Number(body.total), results.length) : results.length;
    return { project, total, results };
  } catch {
    return null;
  }
}
