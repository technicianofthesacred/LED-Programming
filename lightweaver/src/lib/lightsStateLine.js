// The words a lights control shows about the lights, as plain functions so
// they can be tested without a browser. WiringPanel draws them.

// Why a stream that was wanted is not reaching the strip, or '' while it is
// fine. A stream that died after starting ends 'restored' with its error kept.
// 'reconnecting' is not a problem: the director is trying again by itself, so
// the control stays on and says so (see lightsStateOf).
export function liveStreamProblem(live) {
  // Another browser window has the lights. That is not a fault: the control
  // stays on, says so, and offers to take them back (see lightsStateOf).
  if (live?.state === 'superseded' && live.otherWindow === true) return '';
  const failed = live?.state === 'error' || live?.state === 'superseded' || (live?.state === 'restored' && live?.error);
  if (!failed) return '';
  return String(live.error?.message || 'The card did not take the live frames').replace(/\.$/, '');
}

export const FOLLOWING_WINDOW_LINE = 'The lights are following another Studio window.';
export const RECONNECTING_LINE = 'Reconnecting to the card. The lights will follow again by themselves.';

// The one short line that says what a lights control is doing, or null when it
// has nothing to say. `reason` is why it cannot play (shown while the owner has
// asked for it); otherwise it follows the control's status from the director.
export function lightsStateOf({ wanted, live, reason = '' }) {
  if (reason) return { tone: 'refused', text: reason };
  if (!wanted || !live) return null;
  // Another window of this browser took the stream. This one stands down and
  // never takes it back by itself; the owner does, with the button.
  if (live.state === 'superseded' && live.otherWindow === true) return { tone: 'window', text: FOLLOWING_WINDOW_LINE, takeBack: true };
  if (live.state === 'reconnecting') return { tone: 'reconnecting', text: RECONNECTING_LINE };
  // Live, but the card has stopped taking frames (it restarted, or a request is
  // hanging): say so now instead of waiting for the director to give up.
  if (live.state === 'live' && live.delivered !== true && live.stalledMs > 0) return { tone: 'reconnecting', text: RECONNECTING_LINE };
  if (live.state === 'live' && live.delivered === true) return { tone: 'live', text: 'On the lights' };
  if (live.state === 'starting' || live.state === 'live') return { tone: 'starting', text: 'Starting' };
  return null;
}
