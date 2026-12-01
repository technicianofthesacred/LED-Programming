// What the card and the open project say to each other, on connect.
// One pure function: given what the card reports, what its project store
// holds (when known), what is open in Studio and what this browser remembers
// about the card, it names the state, the one line to show, one primary action
// and at most one quiet secondary. The surfaces (Card Home row, footer chip,
// install action) only render this; none of them re-derive it.

import { isBenchProjectEvidence } from './benchConfig.js';

export const CARD_LINK_STATES = Object.freeze([
  'matches', 'different-in-library', 'different-not-in-library',
  'bench-with-project', 'bench-starter', 'wiped-remembered', 'blank',
]);

const FINGERPRINT = /^[a-f0-9]{16,64}$/;
const wellFormed = value => FINGERPRINT.test(String(value || '').trim().toLowerCase());
const text = value => String(value ?? '').trim();

function benchLine(outputs) {
  const used = Array.isArray(outputs) ? outputs.filter(output => Number(output?.pixels) > 0) : [];
  const lights = used.reduce((sum, output) => sum + Number(output.pixels), 0);
  const base = 'This card has the strip-finding setup';
  if (!lights) return base;
  const noun = lights === 1 ? '1 light' : `${lights} lights`;
  return `${base}: ${noun} on ${used.length === 1 ? 'one output' : `${used.length} outputs`}`;
}

/**
 * @param {object} input
 * @param {object} input.card        { blank, projectId, projectName, projectFingerprint, provisionalSetup, outputs }
 * @param {object|null} input.libraryMatch  the signed-in library's record for the card's project:
 *                                   { cloudId, title, revision }, or null when there is none
 * @param {boolean} input.signedIn   whether the library can be read at all
 * @param {object|null} input.openProject  { id, name, fingerprint?, starterPending? }
 * @param {object|null} input.memory this browser's note for this card; or a library record bound to it:
 *                                   { projectId, name, cloudId? }
 */
export function deriveCardProjectLink({ card, libraryMatch = null, signedIn = false, openProject, memory } = {}) {
  const open = openProject && text(openProject.id) && openProject.starterPending !== true
    ? { id: text(openProject.id), name: text(openProject.name) || 'Untitled Project', fingerprint: text(openProject.fingerprint).toLowerCase() }
    : null;
  const cardId = text(card?.projectId);
  const cardName = text(card?.projectName) || 'another project';

  if (card?.blank === true || (!cardId && !card?.outputs?.length)) {
    const note = memory && text(memory.projectId) ? memory : null;
    if (note) {
      const name = text(note.name) || 'your project';
      return {
        state: 'wiped-remembered',
        line: `This card is empty. It last played ${name}`,
        primary: { id: 'restore-remembered', label: `Restore ${name} to this card` },
        secondary: { id: 'start-fresh', label: 'Start fresh' },
        rememberedName: name,
      };
    }
    return { state: 'blank', line: 'This card is empty', primary: null, secondary: null };
  }

  if (isBenchProjectEvidence(card)) {
    const line = benchLine(card.outputs);
    return open
      ? {
        state: 'bench-with-project',
        line,
        primary: { id: 'save-open', label: `Save ${open.name} to card` },
        secondary: { id: 'make-from-strips', label: 'Make a project from these strips' },
      }
      : {
        state: 'bench-starter',
        line,
        primary: { id: 'make-from-strips', label: 'Make a project from these strips' },
        secondary: null,
      };
  }

  if (open && cardId && open.id === cardId) {
    const cardFp = text(card.projectFingerprint).toLowerCase();
    // A legacy card reports no fingerprint; id agreement is the whole claim
    // there (see the 2026-08-19 THINKING entry). Two well-formed fingerprints
    // that differ mean the open copy has moved on since the card was written.
    const editsPending = wellFormed(cardFp) && wellFormed(open.fingerprint) && cardFp !== open.fingerprint;
    return {
      state: 'matches',
      line: `${open.name} is on this card`,
      primary: null,
      secondary: null,
      editsPending,
    };
  }

  // The card plays a project that is not the open one (or nothing is open).
  const keep = open ? { id: 'keep-and-save', label: `Keep ${open.name} and save to card` } : null;
  if (libraryMatch && text(libraryMatch.title || libraryMatch.cloudId)) {
    const title = text(libraryMatch.title) || cardName;
    return {
      state: 'different-in-library',
      line: `This card plays ${title}`,
      primary: { id: 'open-library-project', label: `Open ${title}` },
      secondary: keep,
      title,
    };
  }
  return {
    state: 'different-not-in-library',
    line: `This card plays ${cardName}, which isn't in your library`,
    primary: signedIn
      ? { id: 'rebuild-from-card', label: 'Rebuild from the card' }
      : { id: 'sign-in', label: 'Sign in' },
    secondary: keep,
    cardName,
  };
}
