/**
 * GET /api/public-check/list: what may not go into the public repository, for the computer that is
 * about to push there (v1.33.26).
 *
 * The answer holds salted digests, never a name or a key: see shared/public-check.js, which both this
 * and the check on the computer use. It is for admins, who see the names and computers of all
 * accounts anyway: whoever has the answer can find a name in it by trying names.
 *
 * Of the stored secrets only the caller's own are in it, as everywhere else.
 */

import { Router } from 'express';
import { buildList } from '../../shared/public-check.js';
import { isAtLeast } from '../utils/roles.js';
import { canonicalHostOf } from './usage/admin-clients.js';

export function createPublicCheckRouter({ query, auth, decrypt, logger, canonicalUrl }) {
  const router = Router();

  /** null when it cannot be read: told as a number, and no reason to leave everybody without a check. */
  function readable(encrypted) {
    try {
      return decrypt(encrypted) || null;
    } catch {
      return null;
    }
  }

  router.get('/list', auth, async (req, res) => {
    if (!isAtLeast(req.user.role, 'admin')) return res.status(403).json({ error: 'Only admins get this list' });
    try {
      const [accounts, secrets, machines] = await Promise.all([
        query('SELECT name, email, api_key FROM users'),
        query('SELECT encrypted_value FROM secrets WHERE user_id = $1', [req.user.id]),
        query('SELECT DISTINCT machine FROM collector_heartbeat WHERE machine IS NOT NULL'),
      ]);
      const list = buildList({
        accounts: accounts.rows,
        storedValues: secrets.rows.map((row) => readable(row.encrypted_value)),
        machines: machines.rows.map((row) => row.machine),
        ownHost: canonicalHostOf(canonicalUrl()),
      });
      return res.set('Cache-Control', 'no-store').json(list);
    } catch (err) {
      logger.error('public-check/list failed', { error: err.message });
      return res.status(500).json({ error: 'The list could not be put together' });
    }
  });

  return router;
}
