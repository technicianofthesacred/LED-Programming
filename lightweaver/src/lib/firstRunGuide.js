// First run on a new computer: three facts and the door to each. It exists for
// one browser state only, the untouched starter project, and it never owns a
// gate: every step is an ordinary action that stays available elsewhere.
// Once all three are true, or the owner puts it away, it never returns here.

export const FIRST_RUN_GUIDE_KEY = 'lw_first_run_guide_v1';

export function readFirstRunGuideDone(storage = globalThis.localStorage) {
  try { return storage?.getItem(FIRST_RUN_GUIDE_KEY) === 'done'; } catch { return false; }
}

export function markFirstRunGuideDone(storage = globalThis.localStorage) {
  try { storage?.setItem(FIRST_RUN_GUIDE_KEY, 'done'); } catch { /* It just shows again next visit. */ }
}

/**
 * @param {object} input
 * @param {boolean} input.starterPending    this browser holds only the untouched starter project
 * @param {boolean} input.signedIn
 * @param {boolean} input.cardAnswering     a card is answering Studio
 * @param {boolean} input.cardProjectOpen   the project open here is the card's project
 * @param {boolean} [input.done]            dismissed, or finished before
 */
export function deriveFirstRunGuide({ starterPending = false, signedIn = false, cardAnswering = false, cardProjectOpen = false, done = false } = {}) {
  const steps = [
    { id: 'sign-in', title: 'Sign in', text: 'Your saved projects come with you.', done: Boolean(signedIn), door: 'Sign in' },
    { id: 'card', title: 'Find your card', text: 'Studio needs to reach it.', done: Boolean(cardAnswering), door: 'Find my card' },
    { id: 'project', title: 'Open the card’s project', text: 'Then you work on what it plays.', done: Boolean(cardProjectOpen), door: 'Open it' },
  ];
  const complete = steps.every(step => step.done);
  return {
    steps,
    complete,
    visible: starterPending === true && !done && !complete,
  };
}
