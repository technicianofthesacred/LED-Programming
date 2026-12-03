// The "this is your card" summary: which card, its firmware, the project it
// plays. One pure function so the popover only renders. Project wording and
// actions come from deriveCardProjectLink (passed in as `link`); firmware state
// comes from classifyFooterFirmwareStatus (passed in as `firmwareStatus`).
// Nothing here re-derives either.
import { cardDisplayName } from './cardDisplayName.js';

const SEEN_PREFIX = 'lw.cardSummary.seen.';
const seenInMemory = new Set();

function seenKey(cardId, bootId) {
  return `${SEEN_PREFIX}${cardId}:${bootId || ''}`;
}

/** Has the summary already opened by itself for this card on this boot, in this browser session? */
export function cardSummaryAutoOpened(cardId, bootId) {
  if (!cardId) return false;
  const key = seenKey(cardId, bootId);
  if (seenInMemory.has(key)) return true;
  try { return window.sessionStorage.getItem(key) === '1'; } catch { return false; }
}

export function markCardSummaryAutoOpened(cardId, bootId) {
  if (!cardId) return;
  const key = seenKey(cardId, bootId);
  seenInMemory.add(key);
  try { window.sessionStorage.setItem(key, '1'); } catch { /* The in-memory copy still holds for this page. */ }
}

function buildNumberOf(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function firmwareRow({ firmwareVersion, buildId, firmwareStatus, tooOld, tooOldText, updateDismissed }) {
  const version = String(firmwareVersion || '').trim();
  const installed = buildNumberOf(firmwareStatus?.installedBuildNumber);
  const release = buildNumberOf(firmwareStatus?.releaseBuildNumber);
  const state = firmwareStatus?.state || '';
  const development = String(buildId || '').toLowerCase() === 'dev';
  const text = `Firmware${version ? ` ${version}` : ''}${installed ? `, build ${installed}` : development ? ', development build' : ''}`;

  if (tooOld) {
    return { id: 'firmware', text, verdict: tooOldText, kind: 'too-old', needsOwner: true, updateReady: false };
  }
  if (firmwareStatus?.actionable === true && (state === 'update-available' || state === 'legacy') && release) {
    return {
      id: 'firmware',
      text,
      verdict: `Update ready: build ${release}`,
      kind: 'update-ready',
      needsOwner: updateDismissed !== true,
      updateReady: true,
    };
  }
  if (state === 'current') return { id: 'firmware', text, verdict: 'Up to date', kind: 'current', needsOwner: false, updateReady: false };
  if (state === 'development-build') return { id: 'firmware', text, verdict: 'Newer than the signed release', kind: 'development', needsOwner: false, updateReady: false };
  return { id: 'firmware', text, verdict: '', kind: 'unknown', needsOwner: false, updateReady: false };
}

/**
 * @param {object} input
 * @param {string} input.cardId
 * @param {string} [input.cardName]            the card's own name, when it reports one
 * @param {string} [input.bootId]
 * @param {string} [input.firmwareVersion]
 * @param {string} [input.buildId]
 * @param {object|null} input.firmwareStatus   classifyFooterFirmwareStatus result
 * @param {boolean} [input.tooOld]             the card cannot prove itself to Studio
 * @param {string} [input.tooOldText]          the existing sentence for that
 * @param {object|null} input.link             deriveCardProjectLink result, or null while unknown
 * @param {boolean} [input.updateDismissed]    "Later" was chosen for this release
 * @param {boolean} [input.onCardScreen]       a Card screen is showing (the only place it opens by itself)
 * @param {boolean} [input.alreadyAutoOpened]  it already opened by itself for this card and boot
 * @param {Storage} [input.storage]
 */
export function deriveCardSummary({
  cardId = '', cardName = '', firmwareVersion = '', buildId = '', firmwareStatus = null, tooOld = false, tooOldText = '',
  link = null, updateDismissed = false, onCardScreen = false, alreadyAutoOpened = false, storage,
} = {}) {
  const name = cardDisplayName(cardId, storage, { cardName });
  const firmware = firmwareRow({ firmwareVersion, buildId, firmwareStatus, tooOld, tooOldText, updateDismissed });
  const project = link ? {
    id: 'project',
    state: link.state,
    line: link.line,
    primary: link.primary || null,
    secondary: link.secondary || null,
  } : null;
  const projectNeedsOwner = Boolean(link) && link.state !== 'matches';
  const needsOwner = projectNeedsOwner || firmware.needsOwner;
  // The update button exists whenever an update can be offered, even after
  // "Later"; only the nagging (auto-open, dot) stops.
  const showUpdate = firmware.updateReady || tooOld;
  const projectPrimary = Boolean(project?.primary);
  return {
    name,
    cardId,
    rows: [
      { id: 'card', title: name, detail: cardId },
      firmware,
      ...(project ? [project] : []),
    ],
    firmware,
    project,
    showUpdate,
    showLater: firmware.updateReady && updateDismissed !== true,
    // One primary: the project's own when it has one, else the update.
    primary: projectPrimary ? 'project' : showUpdate ? 'update' : null,
    needsOwner,
    // Card Home already carries the project line and its buttons, so the
    // summary opens by itself only for firmware (it took over from the old
    // update box). A project that needs the owner shows the dot instead.
    autoOpen: Boolean(cardId) && onCardScreen && firmware.needsOwner && !alreadyAutoOpened,
    dot: Boolean(cardId) && needsOwner,
  };
}
