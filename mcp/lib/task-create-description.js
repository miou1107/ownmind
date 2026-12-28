/**
 * Issue #242, part 2 — the sentence that has the AI write a card for a later check on its own.
 *
 * Tool descriptions reach every user in every project, and the trial is DaaS only (the maintainer: try it
 * there first, then open it to other projects). So the sentence is added only when the session
 * runs in one of LATER_CHECK_PROJECTS (AUTO_PROJECT, the folder name: shared/helpers.js
 * resolveProjectName). Anywhere else the description is exactly what it was.
 *
 * Probabilistic, declared as such (CLAUDE.md, inference 2): a description raises the odds the
 * AI writes the card; the check that a reply naming a later check was followed by one comes in
 * the next PR (log only during the trial).
 */

export const LATER_CHECK_PROJECTS = Object.freeze(['daas']);

export const LATER_CHECK_SENTENCE = 'In this project: when your reply tells the person that something can only be checked '
  + 'after a later time (a run whose results land then, a figure that needs days to settle), '
  + 'write a card with not_before set to that time and the check in its body, without waiting to be asked; '
  + 'set auto as described above.';

/**
 * @param {string} description the description every project gets
 * @param {string|null|undefined} project this session's project
 * @returns {string}
 */
export function taskCreateDescription(description, project) {
  const p = typeof project === 'string' ? project.trim().toLowerCase() : '';
  return p && LATER_CHECK_PROJECTS.includes(p) ? `${description} ${LATER_CHECK_SENTENCE}` : description;
}
