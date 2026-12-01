// The one-button prompt that offers the preserving Wi-Fi update when the
// connected card runs older firmware than the signed release.

const DISMISS_PREFIX = 'lw.cardUpdatePrompt.dismissed.';
const AUTOSTART_TTL_MS = 60_000;

export function shouldOfferCardUpdate({ firmwareStatus, transportConnected, cardId, onUpdateScreen, dismissedBuild } = {}) {
  if (!transportConnected) return false;
  if (typeof cardId !== 'string' || !cardId) return false;
  if (!firmwareStatus || firmwareStatus.actionable !== true) return false;
  if (firmwareStatus.state !== 'update-available' && firmwareStatus.state !== 'legacy') return false;
  const release = firmwareStatus.releaseBuildNumber;
  if (!Number.isSafeInteger(release) || release <= 0) return false;
  if (onUpdateScreen) return false;
  if (dismissedBuild === release) return false;
  return true;
}

export function readDismissedCardUpdate(cardId) {
  if (!cardId) return null;
  try {
    const raw = window.localStorage.getItem(`${DISMISS_PREFIX}${cardId}`);
    const value = Number(raw);
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

export function dismissCardUpdate(cardId, releaseBuildNumber) {
  if (!cardId || !Number.isSafeInteger(releaseBuildNumber)) return;
  try {
    window.localStorage.setItem(`${DISMISS_PREFIX}${cardId}`, String(releaseBuildNumber));
  } catch {
    // Storage can be blocked; the prompt then simply returns next visit.
  }
}

let autostart = null;

export function requestCardUpdateAutostart(cardId, now = Date.now()) {
  autostart = cardId ? { cardId, at: now } : null;
}

export function consumeCardUpdateAutostart(cardId, now = Date.now()) {
  const pending = autostart;
  if (!pending) return false;
  if (now - pending.at > AUTOSTART_TTL_MS) {
    autostart = null;
    return false;
  }
  if (!cardId || pending.cardId !== cardId) return false;
  autostart = null;
  return true;
}

export function cardUpdatePromptCopy({ installedBuildNumber, releaseBuildNumber } = {}) {
  const rest = 'Your project, looks and Wi-Fi stay on the card, and the lights pause for about a minute while it restarts.';
  const known = Number.isSafeInteger(installedBuildNumber) && installedBuildNumber > 0;
  const lead = known
    ? `Your card runs build ${installedBuildNumber}. Build ${releaseBuildNumber} is ready.`
    : `Build ${releaseBuildNumber} is ready for this card.`;
  return { title: 'Card update ready', body: `${lead} ${rest}`, action: 'Update card', later: 'Later' };
}
