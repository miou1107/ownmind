/**
 * Pick the rules worth judging this turn.
 *
 * This is the most fragile part of the feature. A rule that is not selected is a rule that
 * is not enforced, and it fails silently: "nothing was selected" looks exactly like a quiet,
 * correct turn. So the bias is deliberately towards over-selection, with a token budget as
 * the only limit rather than a relevance threshold, and the caller records what was
 * considered - because "never selected" and "selected and misjudged" need different fixes
 * and are indistinguishable afterwards otherwise.
 */

import { inferActionTriggers, tagsMatchTrigger } from '../../../shared/helpers.js';
import { compareTier } from '../../../shared/iron-rule-tier.js';

/**
 * How many contextual matches (repo, keyword, trigger tag) one turn may judge.
 *
 * #231: this cap used to count the standing rules (always_check / trigger:always) as well.
 * They are exempt from it and sort first, so once an account had more than six of them -
 * the account with the judge on has 17 - every contextual match was dropped on every turn.
 * The cap now counts contextual matches only.
 */
const DEFAULT_MAX_RULES = 6;

/**
 * How many action matches one turn may judge (#237).
 *
 * An action match is a rule tagged for an action the reply itself announces - "I'll commit
 * this now" brings in the rules tagged trigger:commit. They get their own cap instead of the
 * six contextual slots: on a reply turn those slots fill up with generic reply-tag matches,
 * and the commit rules would lose to them on id order every time - the same crowding-out #231
 * fixed for standing rules. Still capped, because a reply that mentions "release" in passing
 * should not bring in every deploy rule the account has.
 */
const DEFAULT_MAX_ACTION_RULES = 6;

/**
 * Characters of rule text one judge prompt may carry.
 *
 * Deliberately not raised for #231. The 17 standing rules on that account already come to
 * about 27,000 characters, so this budget was full before; fitting all of them plus six
 * contextual matches would take roughly 37,000 (+85%) on every judged turn, paid from the
 * user's own quota, against a local-judge timeout sized from a measured 150s run on a
 * 12,349-character prompt. What changed instead is which rules the budget keeps: severity
 * first, then the rules that match this turn - see `budgetOrder`.
 */
const DEFAULT_MAX_CHARS = 20_000;

/** Summary layer plus every fragment. A prohibition list often lives in a fragment. */
function buildJudgeText(rule) {
  const parts = [rule.content || ''];
  if (Array.isArray(rule.fragments)) {
    for (const fragment of rule.fragments) {
      if (!fragment) continue;
      const heading = fragment.title ? `\n\n## ${fragment.title}\n` : '\n\n';
      parts.push(heading + (fragment.content || ''));
    }
  }
  return parts.join('').trim();
}

function haystack(context) {
  return [
    context.assistantText || '',
    ...(Array.isArray(context.userPrompts) ? context.userPrompts : []),
  ].join('\n').toLowerCase();
}

function matchesKeyword(rule, hay) {
  const keywords = rule?.metadata?.enforcement?.keywords;
  if (!Array.isArray(keywords)) return false;
  return keywords.some((k) => typeof k === 'string' && k && hay.includes(k.toLowerCase()));
}

function matchesRepo(rule, repoRemote) {
  const repoMatch = rule?.metadata?.enforcement?.guard?.repo_match;
  if (!repoMatch || typeof repoRemote !== 'string' || !repoRemote) return false;
  return repoRemote.includes(repoMatch);
}

/**
 * The trigger tags a rule already carries.
 *
 * This is what brings in the rules nobody has annotated - which on day one is nearly all of
 * them. Without it the judge would cover only the handful with an enforcement block, and the
 * instruction was every rule.
 */
// v1.26.171: the hook sends trigger as an array (a reply is both a respond and a report).
// The old template string turned that array into "trigger:respond,report", which matches no
// tag — measured on the live bundle, 6 of 310 rules were ever judged. Any element may match.
//
// v1.30.32: through TRIGGER_TAG_ALIASES. Neither `respond` nor `report` was in that table, so
// the words people actually tag a rule about replies with (`reply`, `language`, 回覆) were
// never selected — 0 of 40 rules on the test account.
function matchesTag(rule, trigger) {
  if (!trigger) return false;
  return tagsMatchTrigger(rule?.tags, trigger);
}

/**
 * A rule tagged for an action the reply announces (#237).
 *
 * The reply check is sent ['respond', 'report'], so before this a rule tagged only
 * `trigger:commit` was reached only if its text shared a keyword with the reply. Goes through
 * the same alias table as matchesTag, so trigger:git / trigger:release answer as well.
 */
function matchesAction(rule, actionTriggers) {
  if (actionTriggers.length === 0) return false;
  return tagsMatchTrigger(rule?.tags, actionTriggers);
}

/** trigger:always is a standing instruction, not a contextual match — ranked with always_check. */
function isAlwaysTagged(rule) {
  return Array.isArray(rule?.tags) && rule.tags.includes('trigger:always');
}

/**
 * Where a candidate sits inside its tier when the character budget is spent.
 *
 * A repo or keyword match is a real signal about this turn, so it comes first. A standing
 * rule (always_check / trigger:always) comes next: the user said "every turn" in so many
 * words. An action match (#237) follows: the reply says it is about to commit or deploy, but
 * that is read from a verb and can be wrong, so a guess never pushes out a rule the user
 * marked for every turn. A trigger-tag match comes last - on the reply path the hook always
 * sends ['respond', 'report'], whose aliases (reply, report, language, ...) match a large
 * share of all rules on every turn, so in practice it is a standing rule the user never
 * marked as one.
 */
// Ranks: 0 standing, 1 repo, 2 keyword, 3 generic trigger tag, 4 action (#237).
const BUCKET_BY_RANK = { 1: 0, 2: 1, 0: 2, 4: 3, 3: 4 };

/**
 * The order in which the character budget is spent: severity first, so a critical rule added
 * last week is not the first thing dropped just because its id is the newest; then the bucket
 * above; then the older rule. A missing or unknown tier counts as default (normalizeTier),
 * never as critical.
 */
function budgetOrder(a, b) {
  return compareTier(a.rule.tier, b.rule.tier)
    || BUCKET_BY_RANK[a.rank] - BUCKET_BY_RANK[b.rank]
    || (a.rule.id || 0) - (b.rule.id || 0);
}

/**
 * @param {Array<object>} memories
 * @param {{assistantText?: string, userPrompts?: string[], repoRemote?: string|null,
 *          toolsUsed?: string[], trigger?: string|string[]}} context
 * @param {{maxRules?: number, maxActionRules?: number, maxChars?: number}} [opts]
 * @returns {{selected: Array<object>, dropped: Array<number>, budgetExceeded: boolean}}
 */
export function selectRules(memories, context = {}, opts = {}) {
  const maxRules = opts.maxRules ?? DEFAULT_MAX_RULES;
  const maxActionRules = opts.maxActionRules ?? DEFAULT_MAX_ACTION_RULES;
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
  if (!Array.isArray(memories) || memories.length === 0) {
    // Same shape as every other return. An early exit that omits a field the caller reads is
    // a TypeError that only fires for the account with no rules yet - the one population
    // least likely to report it.
    return { selected: [], dropped: [], budgetExceeded: false };
  }

  const hay = haystack(context);
  const repoRemote = context.repoRemote || null;
  const trigger = context.trigger || '';
  // Only the actions the caller did not already ask for. A caller that sends trigger 'commit'
  // matches a commit rule through matchesTag and its count cap, exactly as before #237; the
  // action kind exists for the reply path, which never names the action.
  const sent = new Set((Array.isArray(trigger) ? trigger : [trigger])
    .filter((t) => typeof t === 'string').map((t) => t.toLowerCase()));
  const actionTriggers = inferActionTriggers(context.assistantText)
    .filter((t) => !sent.has(t));

  // Ranked, not filtered: anything that matches at all is a candidate, and only the budget
  // removes any of them.
  const candidates = [];
  for (const rule of memories) {
    if (!rule) continue;
    let rank = null;
    if (rule?.metadata?.enforcement?.always_check === true || isAlwaysTagged(rule)) rank = 0;
    else if (matchesRepo(rule, repoRemote)) rank = 1;
    else if (matchesKeyword(rule, hay)) rank = 2;
    // Before the generic tag match: a rule about commits often carries a reply-ish tag too,
    // and ranked as a generic match it would wait for the six slots behind rules that match
    // every reply.
    else if (matchesAction(rule, actionTriggers)) rank = 4;
    else if (matchesTag(rule, trigger)) rank = 3;
    if (rank === null) continue;
    candidates.push({ rank, rule });
  }

  const standing = candidates.filter((c) => c.rank === 0);
  // Which action matches get their own slots: the more severe rule, then the older one.
  const actions = candidates
    .filter((c) => c.rank === 4)
    .sort((a, b) => compareTier(a.rule.tier, b.rule.tier)
      || (a.rule.id || 0) - (b.rule.id || 0));
  // Which contextual matches get the slots: closest match first (repo, then keyword, then
  // tag), and within one kind the more severe rule, then the older one.
  const contextual = candidates
    .filter((c) => c.rank !== 0 && c.rank !== 4)
    .sort((a, b) => a.rank - b.rank
      || compareTier(a.rule.tier, b.rule.tier)
      || (a.rule.id || 0) - (b.rule.id || 0));

  // The count budget is for contextual matches only. Standing rules are exempt from it: a
  // standing instruction the user marked "every turn" being silently evicted by the count of
  // its siblings is exactly the rule-delivered-but-not-enforced failure this module exists to
  // prevent. And they no longer use up the contextual slots either (#231).
  const inSlots = contextual.slice(0, maxRules);
  const waiting = contextual.slice(maxRules);
  const actionsInSlots = actions.slice(0, maxActionRules);
  const actionsWaiting = actions.slice(maxActionRules);

  const selected = [];
  const dropped = [];
  let chars = 0;
  let contextualKept = 0;
  let actionKept = 0;
  // The character budget skips a rule that does not fit and keeps going, rather than ending
  // the loop. Stopping would let one oversized rule silently take every rule after it out of
  // scope, and the only visible symptom would be a turn that reported nothing to check.
  const tryAdd = ({ rank, rule }) => {
    const judgeText = buildJudgeText(rule);
    if (chars + judgeText.length > maxChars) return false;
    chars += judgeText.length;
    selected.push({ ...rule, judgeText });
    if (rank === 4) actionKept += 1;
    else if (rank !== 0) contextualKept += 1;
    return true;
  };

  for (const candidate of [...standing, ...inSlots, ...actionsInSlots].sort(budgetOrder)) {
    if (!tryAdd(candidate)) dropped.push(candidate.rule.id);
  }
  // A slot the character budget freed goes to the next contextual match that fits, as it did
  // before the cap stopped counting standing rules.
  for (const candidate of waiting) {
    if (contextualKept >= maxRules || !tryAdd(candidate)) dropped.push(candidate.rule.id);
  }
  // Same for the action slots, against their own cap.
  for (const candidate of actionsWaiting) {
    if (actionKept >= maxActionRules || !tryAdd(candidate)) dropped.push(candidate.rule.id);
  }

  // `dropped` is returned so the caller can record it. A rule that was relevant and did not
  // fit is a coverage gap, and one that is never written down is one nobody can act on.
  return { selected, dropped, budgetExceeded: dropped.length > 0 };
}
