/**
 * What is said when something was stopped on its way to the public repository (v1.33.26).
 *
 * To the person, in their language: what kind of thing, where, and that nothing has been sent. To the
 * AI, in English like everything it is told: how to mend it and what it may not decide. What was found
 * is in neither. Whoever may see it can open the file.
 */

import { t } from './i18n.js';
import { NOT_CHECKED } from './public-check.js';

/** How many places of one kind the person is told, and how many more the AI, who has to go to each of them. */
const PLACES = 6;
const MORE_PLACES = 60;

const placeOf = ({ file, line, commit }) => {
  const at = line ? t('public.place', { file, line }) : file;
  return commit && !file.includes(commit) ? t('public.place.commit', { at, commit }) : at;
};
const nameOf = ({ kind, what }) => t(`public.kind.${kind}${what ? `.${what}` : ''}`);

/** @returns {Array<[what: string, places: string[]]>} each place once: first and last name stand on one line */
function placesByKind(stopped, whereIs = placeOf) {
  const byKind = new Map();
  for (const f of stopped) byKind.set(nameOf(f), (byKind.get(nameOf(f)) ?? new Set()).add(whereIs(f)));
  return [...byKind].map(([what, places]) => [what, [...places].filter(Boolean)]);
}

/**
 * @param {Array<object>} stopped
 * @param {{ id: string, atTerminal?: boolean }} opts `atTerminal`: a person is running this, and no AI is there to answer
 */
export function forThePerson(stopped, { id, atTerminal = false }) {
  // Why something was not checked is English and technical. The AI is told, and can say it in their words.
  const whereIs = (f) => [placeOf(f), atTerminal && f.reason].filter(Boolean).join(' ');
  let left = 0;
  const lines = placesByKind(stopped, whereIs).map(([what, places]) => {
    left += Math.max(0, places.length - PLACES);
    const where = places.slice(0, PLACES).reduce((a, b) => (a ? t('public.place.and', { a, b }) : b), '');
    return where ? t('public.line', { what, where }) : t('public.line.only', { what });
  });
  const onlyUnchecked = stopped.every((f) => NOT_CHECKED.includes(f.kind));
  return [
    t(onlyUnchecked ? 'public.unchecked' : 'public.stopped'),
    ...lines,
    ...(left ? [t('public.more', { count: left })] : []),
    atTerminal ? t('public.next.terminal', { id }) : t(onlyUnchecked ? 'public.unchecked.next' : 'public.stopped.next'),
  ].join('\n');
}

/** @param {{ id: string, how: 'push'|'post' }} opts */
export function forTheAi(stopped, { id, how }) {
  const commitsOf = (some) => [...new Set(some.map((f) => f.commit).filter(Boolean))];
  const commits = commitsOf(stopped.filter((f) => !f.published));
  const published = commitsOf(stopped.filter((f) => f.published));
  const further = [...new Set(placesByKind(stopped).flatMap(([, places]) => places.slice(PLACES)))];
  const reasons = [...new Set(stopped.map((f) => f.reason).filter(Boolean))];
  const again = how === 'push' ? 'push again' : 'post it again';
  return [
    '[OwnMind] For the AI:',
    '- This repository is public. What has been on GitHub once stays readable there, so this is stopped before it is sent.',
    '- Open the places above and use invented values instead: member-N, example-*, example.com, 192.0.2.1. Do not repeat what you find there in a commit message, a pull request, an issue or your reply.',
    ...(further.length ? [`- It is in these places as well: ${further.slice(0, MORE_PLACES).join(', ')}${further.length > MORE_PLACES ? `, and ${further.length - MORE_PLACES} more` : ''}.`] : []),
    ...(commits.length ? [`- It is in the commit itself (${commits.slice(0, PLACES).join(', ')}), so change that one: git commit --amend for the last commit, a rebase for an older one. A new commit on top does not help.`] : []),
    ...(published.length ? [`- Some of it is on GitHub already (${published.slice(0, PLACES).join(', ')}). Changing those commits does not take it back: take it out of the files in a new one, and tell the person that the old one can still be read.`] : []),
    ...(reasons.length ? [`- Why part of it was not checked: ${reasons.slice(0, PLACES).join('; ')}. When that is over, ${again}: what was read already is not read twice.`] : []),
    `- If it is a false alarm, that is the person's decision, not yours. Tell them in their own language what kind of thing it is and where, without repeating it, and ask whether it may be public: in a message, because only what they type counts, not in a question box. Only after they have said yes, run this and nothing else in the same command, then ${again}:`,
    `    node "$HOME/.ownmind/hooks/ownmind-public-check.js" --allow ${id}`,
    '- Do not send it another way in the meantime: not with --no-verify, not through the website, not from another copy.',
  ].join('\n');
}
