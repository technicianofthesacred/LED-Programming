// What the connected card reports it can do, read from the card link.
//
// What Studio builds for a card depends on those capabilities: a project whose
// playlist spans several Layout arrangements compiles to zone sets only for a
// card that reports `lookZoneSets`. So anything that builds a card config to
// WRITE it, or to COMPARE it with what the card holds (fingerprints, wall
// checks, edit-pending verdicts), must pass the same capabilities the save path
// did. Otherwise a card that holds exactly the open project reads back as
// "differs" (THINKING.md, 2026-12-01, "Open").
//
// The card link's `readiness` is the card's own status envelope, which carries
// `capabilities` as the card reported them.
import { getCardLinkState, isCardLinkConnected } from './cardLink.js';
import { cardConfigLimitBytes } from './cardStoragePayload.js';
import { cardProjectFingerprintVariants, reconcileCardProjectFingerprint } from './cardProjectResolver.js';

// Capabilities of the card Studio is connected to right now, or undefined when
// no card is connected (export, offline preview) or the card reported none.
// With `cardId`, only that card's capabilities: a different card's answer is
// never evidence about this one.
export function connectedCardCapabilities(link = getCardLinkState(), { cardId = '' } = {}) {
  if (!link || !isCardLinkConnected(link)) return undefined;
  const expected = String(cardId || '').trim();
  const actual = String(link.card?.id || link.readiness?.cardId || '').trim();
  if (expected && actual && expected !== actual) return undefined;
  const capabilities = link.readiness?.capabilities;
  return capabilities && typeof capabilities === 'object' && !Array.isArray(capabilities)
    ? capabilities
    : undefined;
}

// The byte limit for a save to the connected card; the fixed limit when no
// card is connected or the card does not report the file store.
export function connectedCardConfigLimitBytes(link = getCardLinkState()) {
  return cardConfigLimitBytes(link && isCardLinkConnected(link) ? link.readiness : undefined);
}

// The evidence argument of prepareCardDeployment for the connected card.
export function connectedCardEvidence(link = getCardLinkState()) {
  const capabilities = connectedCardCapabilities(link);
  return capabilities ? { capabilities } : {};
}

// The Studio structural fingerprint(s) of a project, built the way the
// connected card was (or would be) written: for the card's capabilities first,
// then without them, which is how cards written before capabilities were passed
// along hold it. Compare a recorded or card-reported fingerprint against the
// whole list; record the first (or `reconcileCardProjectFingerprint`'s pick).
export function studioFingerprintsForCard(project, link = getCardLinkState()) {
  return cardProjectFingerprintVariants(project, connectedCardCapabilities(link));
}

// One fingerprint to show or record: the variant a reference (the card's own
// report, a recorded stand-in) already holds, else the card-capability one.
export function studioFingerprintForCard(project, link = getCardLinkState(), ...references) {
  return reconcileCardProjectFingerprint(studioFingerprintsForCard(project, link), ...references);
}
