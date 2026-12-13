/**
 * Issue #229: metadata sent with a memory update is a patch over the stored object, not its
 * replacement.
 *
 * Before this, `PUT /api/memory/:id` wrote the caller's metadata over the whole column. The
 * server's own write instructions ask every write to record machine / tool / model / timestamp
 * in metadata, so an AI that followed them while editing an iron rule sent exactly those keys,
 * and the rule lost its origin_context, verification and enforcement without anyone noticing.
 *
 * The contract:
 *   - a key that is sent replaces that key (one level deep: `verification` and `enforcement`
 *     are read as units, so a sent one replaces the old one whole instead of keeping its stale
 *     sub-keys);
 *   - a key sent as `null` is removed;
 *   - a key that is not sent keeps its stored value.
 *
 * The write itself happens in SQL (`metadata || set - remove`), so a key another request wrote
 * between this request's read and its write (a rule_stats increment, say) is not lost either.
 */

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Split a metadata patch into the keys to write and the keys to remove.
 *
 * @param {object} patch - what the caller sent; must be a plain object
 * @returns {{ set: object, remove: string[] }}
 */
export function splitMetadataPatch(patch) {
  const set = {};
  const remove = [];
  for (const [key, value] of Object.entries(patch || {})) {
    if (value === null) remove.push(key);
    else set[key] = value;
  }
  return { set, remove };
}

/**
 * What the stored metadata will look like once the patch is applied, for the checks that run
 * before the write (secret guard, iron-rule lint, invocable-standard validation). Stored
 * metadata that is not an object (NULL, or a stray scalar from old data) counts as empty,
 * matching the SQL.
 *
 * @param {*} stored - the row's current metadata
 * @param {{ set: object, remove: string[] }} split - from splitMetadataPatch
 * @returns {object}
 */
export function previewMetadataPatch(stored, { set, remove }) {
  const next = { ...(isPlainObject(stored) ? stored : {}), ...set };
  for (const key of remove) delete next[key];
  return next;
}

/**
 * Keys that describe one row's own history rather than what the memory says or how it is
 * enforced. `POST /merge` does not carry these from the dropped memory: its counters were
 * earned by a rule that is now disabled, its provenance describes writes to that row, and its
 * merge trail is not the kept row's.
 */
/** The daily-tip keys of a team standard; they only make sense together. */
export const INVOCATION_KEYS = ['user_invocable', 'invocation_hint', 'invocation_projects'];

/**
 * Keys that describe one decision together. A merge moves a group whole or not at all: the
 * kept row holding any key of a group means it already made that decision.
 */
const KEY_GROUPS = [
  INVOCATION_KEYS,
  ['required_skills', 'required_skills_source'],
];

const ROW_HISTORY_KEYS = new Set([
  'stats', 'merged_from', 'admin_write', 'lint_warnings', 'update_reason',
  'tier_change', 'title_change', 'machine', 'tool', 'model', 'timestamp',
]);

/**
 * Issue #229: what a merge carries from the dropped memory into the kept one. Only keys the
 * kept memory lacks, so its own origin_context and settings win; the point is that a
 * duplicate's verification or enforcement does not vanish with it.
 *
 * Grouped keys (KEY_GROUPS: the daily-tip keys of a team standard, a rule's required skills
 * and their source) move as one group, and only when the kept memory has none of them: a kept
 * row that already made that decision must not pick up half of the dropped one's.
 *
 * @param {*} dropped - the dropped row's metadata
 * @param {*} kept - the kept row's metadata
 * @returns {object} keys to place under the kept row's metadata (kept keys still win)
 */
export function inheritableMetadata(dropped, kept) {
  if (!isPlainObject(dropped)) return {};
  const keptMeta = isPlainObject(kept) ? kept : {};
  const blocked = new Set();
  for (const group of KEY_GROUPS) {
    if (group.some((key) => keptMeta[key] !== undefined)) group.forEach((key) => blocked.add(key));
  }
  const out = {};
  for (const [key, value] of Object.entries(dropped)) {
    if (ROW_HISTORY_KEYS.has(key) || blocked.has(key) || value === null) continue;
    if (keptMeta[key] !== undefined) continue;
    out[key] = value;
  }
  return out;
}

