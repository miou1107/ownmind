import { Router } from 'express';
import { parseRowId } from '../utils/row-id.js';
import { isAtLeast } from '../middleware/adminAuth.js';
import {
  normalizeTaskCreate, normalizeTaskDone, normalizeTaskDefer, normalizeTaskReschedule, claimNote, reopenNote,
  deferNote, deferLimitNote, rescheduleNote, CLAIM_TTL_HOURS, TASK_STATUSES, MAX_DEFERS, OVERDUE_AFTER_HOURS,
  normalizeTaskOrigin, previewResult, ORIGIN_WINDOW_MINUTES, MAX_UNSEEN_RESULTS,
} from '../../shared/task-body.js';
import { CARD_PROJECT, CARD_TITLE_PREFIX } from './memory-consolidation.js';

/**
 * Task cards an AI session can pick up (v1.31.3).
 *
 *   POST   /             create (the AI writes the card the person asked for)
 *   GET    /             list: ?project=  open+claimed cards of a project the caller may see
 *                              ?mine=true  cards the caller owns or holds, not yet closed
 *                              ?mine=true&closed=month  the caller's cards closed this month
 *                              ?all=true   admin+: every non-private card, any status
 *   PUT    /:id/claim    take an open card (or move my own claim to this session); with
 *                         scheduled_run, only a free `auto` card the caller opened
 *   PUT    /:id/done     finish the card I hold — with evidence (v1.33.0)
 *   PUT    /:id/drop     hand back the card I hold, with a reason; with retry_at, defer it
 *                         to that time (issue #242)
 *   PUT    /:id/reschedule  change or clear the time an open card waits for — the person who
 *                         opened it only (PR #243 review)
 *   PUT    /:id/review   close a done card (kept for older consoles; done is terminal now)
 *   PUT    /:id/reopen   send a done or reviewed card back to open — owner or admin (v1.33.0)
 *   PUT    /:id/origin   record the conversation a card was written in — its owner, once, within
 *                         ORIGIN_WINDOW_MINUTES of the create (issue #242, part 2)
 *   GET    /?results=unseen&project=  the caller's finished cards whose result they were not
 *                         told yet (issue #242, part 2)
 *   PUT    /:id/result-seen  the owner was told the result (issue #242, part 2)
 *
 * Visibility is one predicate (`visibleWhere`): a private card is seen by its owner and its
 * holder and nobody else. A card's `origin` (its conversation, folder and machine) is its
 * owner's alone, whoever may see the card: `ownerOnly` drops it from every answer for anyone
 * else (the maintainer's decision, issue #242).
 *
 * v1.33.0: `done` closes the card. It used to wait for the person to press 審過, and nobody
 * did, so the evidence the AI would have shown a reviewer is now required on the call
 * itself and stored with the card; the monthly report lists the closed cards and a wrong
 * close is undone with `reopen`.
 *
 * A factory, so a test can hand it a fake `query` and prove the claim races, the visibility
 * rule and the status machine without a database.
 */

const LIST_LIMIT = 50;

/** SQL fragment: rows the caller may see. `$n` is the parameter slot for the caller's id. */
function visibleWhere(alias, slot) {
  return `(${alias}.is_private = FALSE OR ${alias}.user_id = ${slot} OR ${alias}.claimed_by = ${slot})`;
}

/**
 * Issue #242. Both are decided by the database clock, the same clock the claim's UPDATE reads,
 * so a list never says "can be taken" about a card the claim would refuse.
 *   too_early   — open, and its not_before has not come
 *   needs_owner — an `auto` card the cap handed back: open, `auto` off, no not_before, deferred
 *                 MAX_DEFERS times. Only the cap writes that combination (a deferral always
 *                 sets not_before, and changing the time of a card not marked `auto` starts its
 *                 count over). It goes when its owner changes or clears its time, when whoever
 *                 takes it defers it to a time (a person's choice: no cap applies to a card not
 *                 marked `auto`), or when it is closed. A claim does not clear it (PR #243
 *                 review): a run that took the card and handed it straight back used to wipe
 *                 the mark, and the owner was never told.
 *   overdue     — an `auto` card still open OVERDUE_AFTER_HOURS after its not_before: the run
 *                 meant for it did not finish it. Why is not known (refused, the machine was
 *                 off, handed back, never scheduled), so the mark says only that. A deferral
 *                 moves not_before, so a card deferred to later is not overdue until that time
 *                 has passed by as much; the cap clears not_before, so a card handed to its
 *                 owner is needs_owner, not overdue.
 */
export function tooEarly(a) {
  return `(${a}.status = 'open' AND ${a}.not_before IS NOT NULL AND ${a}.not_before > NOW())`;
}
export function needsOwner(a) {
  return `(${a}.status = 'open' AND ${a}.auto = FALSE AND ${a}.not_before IS NULL AND ${a}.defer_count >= ${Number(MAX_DEFERS)})`;
}
export function overdue(a) {
  return `(${a}.status = 'open' AND ${a}.auto = TRUE AND ${a}.not_before IS NOT NULL AND ${a}.not_before <= NOW() - INTERVAL '${Number(OVERDUE_AFTER_HOURS)} hours')`;
}
const WAIT_COLUMNS = `t.not_before, t.defer_count, ${tooEarly('t')} AS too_early, ${needsOwner('t')} AS needs_owner, ${overdue('t')} AS overdue`;

const CARD_COLUMNS = `
  t.id, t.user_id, t.project, t.title, t.body, t.status, t.is_private, t.auto, t.links,
  t.claimed_by, t.claimed_tool, t.claimed_session, t.claimed_at, t.result, t.evidence, t.done_at,
  t.reviewed_by, t.reviewed_at, t.created_at, t.updated_at, ${WAIT_COLUMNS}, t.origin,
  owner.name AS owner_name, holder.name AS holder_name`;

// What a list carries by default: enough to pick a card, never the 4000-character body of
// fifty of them into the AI's context. `?full=true` (the console) gets CARD_COLUMNS.
const LIST_COLUMNS = `
  t.id, t.user_id, t.project, t.title, t.status, t.is_private, t.auto, t.links,
  t.claimed_by, t.claimed_at, t.done_at, t.created_at, t.updated_at, ${WAIT_COLUMNS},
  owner.name AS owner_name, holder.name AS holder_name`;

const CARD_JOINS = `
  FROM tasks t
  LEFT JOIN users owner ON owner.id = t.user_id
  LEFT JOIN users holder ON holder.id = t.claimed_by`;

/**
 * Issue #242, part 2: a card's `origin` is for its owner only. Cards are visible to colleagues
 * by default; a working folder and a machine name are not theirs to read (issue #242). Every answer
 * that may carry it goes through here.
 */
export function ownerOnly(row, uid) {
  if (!row || typeof row !== 'object' || !('origin' in row)) return row;
  if (row.user_id != null && Number(row.user_id) === Number(uid)) return row;
  const { origin, ...rest } = row;
  return rest;
}

export function createTasksRouter({ query, auth, logger = console }) {
  const router = Router();

  router.param('id', (req, res, next, raw) => {
    if (!parseRowId(raw).ok) return res.status(404).json({ error: 'Task not found' });
    next();
  });
  router.use(auth);

  async function findVisible(id, userId) {
    const r = await query(
      `SELECT ${CARD_COLUMNS} ${CARD_JOINS} WHERE t.id = $1 AND ${visibleWhere('t', '$2')}`,
      [id, userId],
    );
    return r.rows[0] || null;
  }

  router.post('/', async (req, res) => {
    try {
      const n = normalizeTaskCreate(req.body);
      if (!n.ok) return res.status(400).json({ error: n.error });
      const { project, title, body, links, auto, is_private, not_before } = n.task;
      const r = await query(
        `INSERT INTO tasks (user_id, project, title, body, links, auto, is_private, not_before)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id, project, title, status, is_private, auto, links, not_before, created_at`,
        [req.user.id, project, title, body, links, auto, is_private, not_before],
      );
      res.status(201).json(r.rows[0]);
    } catch (err) {
      logger.error('task create failed', { error: err.message });
      res.status(500).json({ error: 'Failed to create task' });
    }
  });

  router.get('/', async (req, res) => {
    try {
      const uid = req.user.id;
      const project = typeof req.query.project === 'string' ? req.query.project.trim() : '';
      if (req.query.results === 'unseen') return await unseenResults(req, res, project);
      const columns = req.query.full === 'true' ? CARD_COLUMNS : LIST_COLUMNS;
      // Each branch builds its own parameter list: Postgres refuses a statement that is
      // handed a parameter it never references, so `values` cannot start with the caller's
      // id for the one branch that does not filter on it.
      let where;
      let values;
      if (req.query.all === 'true') {
        if (!isAtLeast(req.user.role, 'admin')) return res.status(403).json({ error: 'Admin only' });
        where = 't.is_private = FALSE';
        values = [];
        if (TASK_STATUSES.includes(req.query.status)) { values.push(req.query.status); where += ` AND t.status = $${values.length}`; }
      } else if (req.query.mine === 'true' && req.query.closed === 'month') {
        // v1.33.0: what I closed this month (Asia/Taipei), for the console's closed list and
        // the monthly report. Newest close first, below.
        values = [uid];
        where = `(t.user_id = $1 OR t.claimed_by = $1) AND t.status IN ('done', 'reviewed')
                 AND to_char(t.done_at AT TIME ZONE 'Asia/Taipei', 'YYYY-MM') = to_char(NOW() AT TIME ZONE 'Asia/Taipei', 'YYYY-MM')`;
      } else if (req.query.mine === 'true') {
        values = [uid];
        where = `(t.user_id = $1 OR t.claimed_by = $1) AND t.status NOT IN ('done', 'reviewed', 'dropped')`;
        // Named as well, only that project's: the list is cut at LIST_LIMIT, oldest first, and a
        // scheduled run looking for its card must not lose it behind fifty older ones elsewhere.
        if (project) { values.push(project); where += ' AND t.project = $2'; }
      } else {
        if (!project) return res.status(400).json({ error: 'project, mine=true or all=true is required' });
        values = [uid, project];
        where = `t.project = $2 AND ${visibleWhere('t', '$1')} AND t.status IN ('open', 'claimed')`;
      }
      // "Held by me" is decided here, so a client never has to know its own account id. The
      // all branch carries no caller parameter, so it answers FALSE rather than reference $1.
      const heldByMe = req.query.all === 'true' ? 'FALSE' : '(t.claimed_by = $1)';
      // Issue #242: "opened by me", the same way, so the session start puts first and talks
      // about only the caller's own overdue cards: a run takes only cards its own account
      // opened, so a colleague's overdue card is for that colleague to be told about.
      const openedByMe = req.query.all === 'true' ? 'FALSE' : '(t.user_id = $1)';
      // Issue #242: an open card still waiting for its time sorts after the ones that can be
      // taken now, so a list cut to five (the session start) shows the workable ones.
      const order = req.query.closed === 'month'
        ? 't.done_at DESC'
        : `CASE WHEN t.status = 'claimed' THEN 0
                   WHEN t.status = 'open' AND (t.not_before IS NULL OR t.not_before <= NOW()) THEN 1
                   WHEN t.status = 'open' THEN 2
                   WHEN t.status = 'done' THEN 3 ELSE 4 END,
                   t.created_at ASC`;
      const r = await query(
        `SELECT ${columns}, ${heldByMe} AS held_by_me, ${openedByMe} AS opened_by_me ${CARD_JOINS} WHERE ${where}
          ORDER BY ${order}
          LIMIT ${LIST_LIMIT}`,
        values,
      );
      res.json(r.rows.map((row) => ownerOnly(row, uid)));
    } catch (err) {
      logger.error('task list failed', { error: err.message });
      res.status(500).json({ error: 'Query failed' });
    }
  });

  router.put('/:id/claim', async (req, res) => {
    try {
      const uid = req.user.id;
      const tool = typeof req.body?.tool === 'string' ? req.body.tool.slice(0, 100) : null;
      const session = typeof req.body?.session_id === 'string' ? req.body.session_id.slice(0, 100) : null;
      // PR #243 review: a scheduled run says so. Two runs work under one account, so "already
      // mine from another session" would let the second move the first one's claim to itself
      // and work the card too; a run takes only an open `auto` card nobody holds. A person in a
      // conversation (no scheduled_run) still moves their own claim here.
      // And only one its own account opened: nobody watches a run, and the card's body is all it
      // is told to do, so that has to come from the person whose account and machine it uses. A
      // person in a conversation can still take a card anyone opened.
      const scheduled = req.body?.scheduled_run === true;
      // One statement decides: open and its time has come (issue #242), or already mine from
      // another session. A check before the UPDATE would leave a window; this leaves none.
      // The count is left alone, so a card the cap handed to its owner keeps its mark when it is
      // handed straight back (PR #243 review); the answer still carries `auto`.
      const free = `(status = 'open' AND (not_before IS NULL OR not_before <= NOW()))`;
      const takeable = scheduled ? `(${free} AND auto = TRUE AND user_id = $2)` : `(${free} OR (status = 'claimed' AND claimed_by = $2))`;
      const r = await query(
        `UPDATE tasks SET status = 'claimed', claimed_by = $2, claimed_tool = $3, claimed_session = $4,
                claimed_at = NOW(), updated_at = NOW()
          WHERE id = $1 AND ${visibleWhere('tasks', '$2')}
            AND ${takeable}
          RETURNING id, project, title, status, auto, not_before, defer_count, claimed_by, claimed_at, claimed_session`,
        [req.params.id, uid, tool, session],
      );
      if (r.rows[0]) return res.json(r.rows[0]);
      const row = await findVisible(req.params.id, uid);
      if (!row) return res.status(404).json({ error: 'Task not found' });
      if (scheduled && row.auto !== true) {
        // Before its time is looked at: a run told "waits until" would schedule itself again
        // for a card it may never take.
        return res.status(409).json({ error: `Card #${row.id} is not marked auto; a scheduled run never takes it`, auto: false });
      }
      if (scheduled && Number(row.user_id) !== Number(uid)) {
        // Before its time and its holder are looked at, for the same reason. Where to look
        // instead goes into `error`: a routine that lists the whole project's queue meets this
        // same card again every day.
        return res.status(409).json({
          error: `Card #${row.id} was opened by someone else; a scheduled run takes only cards its own account opened (ownmind_task_list with mine=true lists them)`,
          own: false,
        });
      }
      if (row.status === 'open' && row.too_early === true) {
        // The time goes into `error` itself, for the same reason as the holder's name below.
        const at = new Date(row.not_before);
        const until = Number.isNaN(at.getTime()) ? String(row.not_before) : at.toISOString();
        return res.status(409).json({ error: `Card #${row.id} waits until ${until}; nobody can take it before then`, not_before: until });
      }
      if (row.status === 'claimed') {
        // The name and the time go into `error` itself: the MCP client relays that field to
        // the AI and nothing else, so a 409 that only carried them beside it read as a bare
        // "already claimed".
        const who = row.holder_name || 'someone else';
        const at = row.claimed_at ? new Date(row.claimed_at) : null;
        const since = at && !Number.isNaN(at.getTime()) ? ` since ${at.toISOString()}` : '';
        return res.status(409).json({ error: `Task already claimed by ${who}${since}`, claimed_by: row.holder_name, claimed_at: row.claimed_at });
      }
      if (row.status === 'open') {
        // Refused, yet open and not too early now: its time came (or it was handed back)
        // between the UPDATE and this read. "Not open" would make a scheduled run give up.
        return res.status(409).json({ error: `Card #${row.id} became free to take just now; claim it again`, status: row.status });
      }
      return res.status(409).json({ error: 'Task is not open', status: row.status });
    } catch (err) {
      logger.error('task claim failed', { error: err.message });
      res.status(500).json({ error: 'Failed to claim task' });
    }
  });

  router.put('/:id/done', async (req, res) => {
    try {
      const n = normalizeTaskDone(req.body);
      if (!n.ok) return res.status(400).json({ error: n.error });
      const r = await query(
        `UPDATE tasks SET status = 'done', result = $3, links = links || $4::jsonb, evidence = $5,
                done_at = NOW(), updated_at = NOW(),
                result_seen_at = CASE WHEN user_id = $2 AND auto = FALSE THEN NOW() ELSE NULL END
          WHERE id = $1 AND status = 'claimed' AND claimed_by = $2
          RETURNING id, project, title, status, result, evidence, links, done_at`,
        [req.params.id, req.user.id, n.result, JSON.stringify(n.links), n.evidence],
      );
      if (r.rows[0]) return res.json(r.rows[0]);
      const row = await findVisible(req.params.id, req.user.id);
      if (!row) return res.status(404).json({ error: 'Task not found' });
      return res.status(403).json({ error: 'Only the holder of a claimed task can finish it', status: row.status, claimed_by: row.holder_name });
    } catch (err) {
      logger.error('task done failed', { error: err.message });
      res.status(500).json({ error: 'Failed to finish task' });
    }
  });

  router.put('/:id/drop', async (req, res) => {
    try {
      const defer = normalizeTaskDefer(req.body);
      if (!defer.ok) return res.status(400).json({ error: defer.error });
      // `await`, so a database error inside lands in this catch rather than escaping it.
      if (defer.retry_at) return await deferCard(req, res, defer.retry_at);
      const note = claimNote('dropped', { name: req.user.name, reason: req.body?.reason, at: new Date() });
      const r = await query(
        `UPDATE tasks SET status = 'open', body = body || $3, claimed_by = NULL, claimed_tool = NULL,
                claimed_session = NULL, claimed_at = NULL, updated_at = NOW()
          WHERE id = $1 AND status = 'claimed' AND claimed_by = $2
          RETURNING id, project, title, status`,
        [req.params.id, req.user.id, note],
      );
      if (r.rows[0]) return res.json(r.rows[0]);
      const row = await findVisible(req.params.id, req.user.id);
      if (!row) return res.status(404).json({ error: 'Task not found' });
      return res.status(403).json({ error: 'Only the holder of a claimed task can drop it', status: row.status });
    } catch (err) {
      logger.error('task drop failed', { error: err.message });
      res.status(500).json({ error: 'Failed to drop task' });
    }
  });

  /**
   * Issue #242: drop with retry_at — "it still cannot be checked; try again then". One UPDATE,
   * so the cap is decided on the count as it stands: on the right of SET, Postgres reads the
   * row before this statement, so `defer_count` there is the count before this deferral. An
   * `auto` card already deferred MAX_DEFERS times is handed to its owner instead of deferred,
   * and that refusal is not counted: `defer_count` says how many deferrals happened.
   */
  async function deferCard(req, res, retryAt) {
    const at = new Date();
    const capped = `(auto AND defer_count >= ${Number(MAX_DEFERS)})`;
    const r = await query(
      `UPDATE tasks SET status = 'open',
              not_before = CASE WHEN ${capped} THEN NULL ELSE $3::timestamptz END,
              auto = CASE WHEN ${capped} THEN FALSE ELSE auto END,
              body = body || CASE WHEN ${capped} THEN $5 ELSE $4 END,
              defer_count = CASE WHEN ${capped} THEN defer_count ELSE defer_count + 1 END,
              claimed_by = NULL, claimed_tool = NULL, claimed_session = NULL, claimed_at = NULL, updated_at = NOW()
        WHERE id = $1 AND status = 'claimed' AND claimed_by = $2
        RETURNING id, project, title, status, not_before, defer_count, auto, ${needsOwner('tasks')} AS needs_owner`,
      [
        req.params.id, req.user.id, retryAt,
        deferNote({ name: req.user.name, reason: req.body?.reason, at, until: retryAt }),
        deferLimitNote({ name: req.user.name, reason: req.body?.reason, at }),
      ],
    );
    if (r.rows[0]) return res.json(r.rows[0]);
    const row = await findVisible(req.params.id, req.user.id);
    if (!row) return res.status(404).json({ error: 'Task not found' });
    return res.status(403).json({ error: 'Only the holder of a claimed task can defer it', status: row.status });
  }

  /**
   * PUT /:id/reschedule — PR #243 review. A card written with the wrong time (the wrong year)
   * could be taken by nobody, its owner included, so nothing could finish or close it either.
   * The person who opened it — not an admin, not anyone else — sets a new time or clears it,
   * while the card is open. A card not marked `auto` has no cap, so its count only decides the
   * needs_owner mark: it starts over, and a card the cap handed back loses its mark, while an
   * ordinary card deferred 3 times is no longer marked once its time is cleared. An `auto` card
   * keeps its count: a scheduled run works under its owner's account, so the server cannot tell
   * the two apart, and a reset here would let a run defer it forever.
   */
  router.put('/:id/reschedule', async (req, res) => {
    try {
      const n = normalizeTaskReschedule(req.body);
      if (!n.ok) return res.status(400).json({ error: n.error });
      const uid = req.user.id;
      const note = rescheduleNote({ name: req.user.name, at: new Date(), until: n.not_before });
      const r = await query(
        `UPDATE tasks SET not_before = $3::timestamptz,
                defer_count = CASE WHEN auto THEN defer_count ELSE 0 END,
                body = body || $4, updated_at = NOW()
          WHERE id = $1 AND user_id = $2 AND status = 'open'
          RETURNING id, project, title, status, auto, not_before, defer_count,
                    ${tooEarly('tasks')} AS too_early, ${needsOwner('tasks')} AS needs_owner`,
        [req.params.id, uid, n.not_before, note],
      );
      if (r.rows[0]) return res.json(r.rows[0]);
      const row = await findVisible(req.params.id, uid);
      if (!row) return res.status(404).json({ error: 'Task not found' });
      if (row.user_id !== uid) {
        return res.status(403).json({ error: `Only the person who opened card #${row.id} can change its time` });
      }
      if (row.status === 'open') {
        // Refused, yet open when read: it was handed back between the two statements.
        return res.status(409).json({ error: `Card #${row.id} changed just now; change its time again`, status: row.status });
      }
      return res.status(409).json({ error: `Card #${row.id} is ${row.status}; only an open card's time can be changed`, status: row.status });
    } catch (err) {
      logger.error('task reschedule failed', { error: err.message });
      res.status(500).json({ error: 'Failed to change the task time' });
    }
  });

  router.put('/:id/review', async (req, res) => {
    try {
      const uid = req.user.id;
      const row = await findVisible(req.params.id, uid);
      if (!row) return res.status(404).json({ error: 'Task not found' });
      if (row.user_id !== uid && !isAtLeast(req.user.role, 'admin')) {
        return res.status(403).json({ error: 'Only the owner or an admin can review a task' });
      }
      if (row.status !== 'done') return res.status(409).json({ error: 'Only a done task can be reviewed', status: row.status });
      const r = await query(
        `UPDATE tasks SET status = 'reviewed', reviewed_by = $2, reviewed_at = NOW(), updated_at = NOW()
          WHERE id = $1 AND status = 'done'
          RETURNING id, project, title, status, reviewed_by, reviewed_at`,
        [req.params.id, uid],
      );
      res.json(r.rows[0]);
    } catch (err) {
      logger.error('task review failed', { error: err.message });
      res.status(500).json({ error: 'Failed to review task' });
    }
  });

  /**
   * PUT /:id/reopen — a close that was wrong. Owner or admin; done or reviewed → open, with
   * everything the close wrote cleared and a note in the body saying who sent it back and why.
   * The deferrals start over too (issue #242): the cap is about one stretch of unattended
   * retries, and the owner reopening the card ends that stretch.
   */
  router.put('/:id/reopen', async (req, res) => {
    try {
      const uid = req.user.id;
      const row = await findVisible(req.params.id, uid);
      if (!row) return res.status(404).json({ error: 'Task not found' });
      if (row.user_id !== uid && !isAtLeast(req.user.role, 'admin')) {
        return res.status(403).json({ error: 'Only the owner or an admin can reopen a task' });
      }
      if (row.status !== 'done' && row.status !== 'reviewed') {
        return res.status(409).json({ error: 'Only a done or reviewed task can be reopened', status: row.status });
      }
      const note = reopenNote({ name: req.user.name, note: req.body?.note, at: new Date() });
      const r = await query(
        `UPDATE tasks SET status = 'open', body = body || $2,
                claimed_by = NULL, claimed_tool = NULL, claimed_session = NULL, claimed_at = NULL,
                result = NULL, evidence = NULL, done_at = NULL, reviewed_by = NULL, reviewed_at = NULL,
                not_before = NULL, defer_count = 0, result_seen_at = NULL, updated_at = NOW()
          WHERE id = $1 AND status IN ('done', 'reviewed')
          RETURNING id, project, title, status, body`,
        [req.params.id, note],
      );
      if (!r.rows[0]) return res.status(409).json({ error: 'Task changed while reopening; read it again' });
      res.json(r.rows[0]);
    } catch (err) {
      logger.error('task reopen failed', { error: err.message });
      res.status(500).json({ error: 'Failed to reopen task' });
    }
  });

  /**
   * PUT /:id/origin — issue #242, part 2. hooks/ownmind-task-origin.js sends the conversation a
   * card was written in, seconds after the create. One UPDATE decides: the caller opened the
   * card, nothing is recorded yet, and the card is at most ORIGIN_WINDOW_MINUTES old. A later
   * write would be someone relabelling a card, not the hook. Nothing else changes, not even
   * updated_at: the card's content did not move.
   */
  router.put('/:id/origin', async (req, res) => {
    try {
      const n = normalizeTaskOrigin(req.body);
      if (!n.ok) return res.status(400).json({ error: n.error });
      const uid = req.user.id;
      const r = await query(
        `UPDATE tasks SET origin = $3::jsonb
          WHERE id = $1 AND user_id = $2 AND origin IS NULL
            AND created_at > NOW() - INTERVAL '${Number(ORIGIN_WINDOW_MINUTES)} minutes'
          RETURNING id, origin`,
        [req.params.id, uid, JSON.stringify(n.origin)],
      );
      if (r.rows[0]) return res.json(r.rows[0]);
      const row = await findVisible(req.params.id, uid);
      if (!row) return res.status(404).json({ error: 'Task not found' });
      if (Number(row.user_id) !== Number(uid)) {
        return res.status(403).json({ error: `Only the person who opened card #${row.id} can record where it was written` });
      }
      // Never repeat the stored origin back: the answer is about the refusal.
      if (row.origin) return res.status(409).json({ error: `Card #${row.id} already records the conversation it was written in` });
      return res.status(409).json({ error: `Card #${row.id} was written more than ${ORIGIN_WINDOW_MINUTES} minutes ago; its conversation is no longer recorded` });
    } catch (err) {
      logger.error('task origin failed', { error: err.message });
      res.status(500).json({ error: 'Failed to record where the task was written' });
    }
  });

  /**
   * GET /?results=unseen&project= — issue #242, part 2. The caller's own cards in that project
   * that are done or reviewed and whose result they were not told yet, newest first, at most
   * MAX_UNSEEN_RESULTS, each result cut short. Not the monthly memory-consolidation card: it
   * has its own report (report_shown_at). A card handed back unfinished is open, not here.
   * Answers an object, not a list, so a hook talking to an older server — which answers this
   * with the project's open cards — can tell the difference and print nothing.
   */
  async function unseenResults(req, res, project) {
    if (!project) return res.status(400).json({ error: 'project is required with results=unseen' });
    const r = await query(
      `SELECT t.id, t.user_id, t.project, t.title, t.status, t.auto, t.result, t.links, t.done_at, t.origin,
              holder.name AS holder_name, COUNT(*) OVER () AS total
         FROM tasks t LEFT JOIN users holder ON holder.id = t.claimed_by
        WHERE t.user_id = $1 AND t.project = $2 AND t.status IN ('done', 'reviewed')
          AND t.result_seen_at IS NULL
          AND NOT (t.project = $3 AND t.title LIKE $4)
        ORDER BY t.done_at DESC NULLS LAST, t.id DESC
        LIMIT ${Number(MAX_UNSEEN_RESULTS)}`,
      [req.user.id, project, CARD_PROJECT, `${CARD_TITLE_PREFIX}%`],
    );
    const total = r.rows.length > 0 ? Number(r.rows[0].total) || r.rows.length : 0;
    const results = r.rows.map(({ total: _total, result, ...row }) => ownerOnly({ ...row, ...previewResult(result) }, req.user.id));
    return res.json({ project, results, total });
  }

  /**
   * PUT /:id/result-seen — issue #242, part 2. The AI told the card's owner its result in the
   * conversation, so the next one stops listing it. The owner's done or reviewed card only; the
   * first time stays, so a second call answers the same instant.
   */
  router.put('/:id/result-seen', async (req, res) => {
    try {
      const uid = req.user.id;
      const r = await query(
        `UPDATE tasks SET result_seen_at = COALESCE(result_seen_at, NOW())
          WHERE id = $1 AND user_id = $2 AND status IN ('done', 'reviewed')
          RETURNING id, status, result_seen_at`,
        [req.params.id, uid],
      );
      if (r.rows[0]) return res.json(r.rows[0]);
      const row = await findVisible(req.params.id, uid);
      if (!row) return res.status(404).json({ error: 'Task not found' });
      if (Number(row.user_id) !== Number(uid)) {
        return res.status(403).json({ error: `Only the person who opened card #${row.id} can mark its result seen` });
      }
      return res.status(409).json({ error: `Card #${row.id} is ${row.status}; only a finished card has a result to mark seen`, status: row.status });
    } catch (err) {
      logger.error('task result-seen failed', { error: err.message });
      res.status(500).json({ error: 'Failed to mark the task result seen' });
    }
  });

  return router;
}

/**
 * Hand back cards whose claim is older than CLAIM_TTL_HOURS. Run daily; exported for the
 * job and for tests.
 */
export async function expireStaleClaims({ query, now = new Date() }) {
  // No join on users: a holder whose account was deleted leaves claimed_by NULL (ON DELETE
  // SET NULL), and an inner join would keep that card claimed forever.
  const r = await query(
    `UPDATE tasks t SET status = 'open',
            body = t.body || $2 || COALESCE((SELECT name FROM users WHERE id = t.claimed_by), 'the holder') || $3,
            claimed_by = NULL, claimed_tool = NULL, claimed_session = NULL, claimed_at = NULL, updated_at = NOW()
      WHERE t.status = 'claimed'
        AND t.claimed_at < NOW() - INTERVAL '1 hour' * $1
      RETURNING t.id`,
    [CLAIM_TTL_HOURS, `\n\n[claim expired ${now.toISOString()}] `, ` did not finish within ${CLAIM_TTL_HOURS} hours; the card is open again.`],
  );
  return { expired: r.rows.map((x) => x.id) };
}
