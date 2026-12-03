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
  'revision-differs', 'another-account', 'in-archive', 'removed-from-library', 'copy-pending',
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
 * @param {object} input.card        { blank, cardId?, projectId, projectName, projectFingerprint, provisionalSetup, outputs }
 * @param {object|null} input.libraryMatch  the signed-in library's record for the card's project:
 *                                   { cloudId, title, revision }, or null when there is none
 * @param {boolean} input.signedIn   whether the library can be read at all
 * @param {object|null} input.archivedMatch the same record shape, found among the archived projects
 * @param {object|null} input.openProject  { id, name, fingerprint?, starterPending?, origin? }
 *                                   origin is the open project's provenance marker; a
 *                                   card-copy origin names the card project it was copied from
 *                                   Optional version evidence from the library list metadata:
 *                                   updatedAt, cardRevision (the card revision the record last
 *                                   saw), fingerprint (well-formed, of the library copy)
 * @param {object|null} input.backup the card's layout-only offline backup, when it holds one:
 *                                   { projectId, revision, owner: { accountId, name }|null }
 * @param {boolean} input.libraryReady whether "not in the library" can be trusted: signed in
 *                                   with the library list loaded, or known to be signed out.
 *                                   False while the session or the list is still loading.
 * @param {string|null} input.role   the signed-in account's role; a customer is never offered a save
 * @param {object|null} input.account the signed-in account: { id }
 * @param {object|null} input.memory this browser's note for this card; or a library record bound to it:
 *                                   { projectId, name, cloudId? }
 */
export function deriveCardProjectLink({ card, libraryMatch = null, archivedMatch = null, signedIn = false, libraryReady = false, role = null, openProject, memory, backup = null, account = null } = {}) {
  const open = openProject && text(openProject.id) && openProject.starterPending !== true
    ? { id: text(openProject.id), name: text(openProject.name) || 'Untitled Project', fingerprint: text(openProject.fingerprint).toLowerCase(), origin: openProject.origin || null, draftMoved: openProject.draftMoved === true }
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
    // Same project, but the open copy has changes the card does not play yet
    // (a Layout arrangement, a pattern, a playlist). Saying "matches" here hid
    // exactly the edits the owner was waiting to see on the wall. Claimed only
    // on the install record's evidence (openProject.draftMoved): a fingerprint
    // difference alone cannot tell an edit from a project adopted off a card,
    // whose fingerprint Studio can never recompute.
    if (open.draftMoved) {
      return {
        state: 'matches',
        line: `${open.name} is on this card, but your latest changes are not`,
        hint: 'Save to card to play your current layout and patterns on the lights.',
        primary: { id: 'save-changes', label: 'Save changes to card' },
        secondary: null,
        editsPending,
        changesNotOnCard: true,
        ...(libraryReady && !libraryMatch && !archivedMatch && role !== 'customer' ? { notInLibrary: true } : {}),
      };
    }
    // The card and the open project agree, but the account's library has no
    // project with this id: other computers would get it without its artwork.
    // Offered, never done by itself, and only once the library is known.
    if (libraryReady && !libraryMatch && !archivedMatch && role !== 'customer') {
      return {
        state: 'matches',
        line: `${open.name} is on this card`,
        hint: signedIn
          ? 'It is not in your online library yet. Other computers open it without its artwork.'
          : 'Sign in to keep it online, so other computers open it with its artwork.',
        primary: signedIn
          ? { id: 'save-online', label: 'Save this project online' }
          : { id: 'sign-in-to-save', label: 'Sign in to save this project online' },
        secondary: null,
        editsPending,
        notInLibrary: true,
      };
    }
    return {
      state: 'matches',
      line: `${open.name} is on this card`,
      primary: null,
      secondary: null,
      editsPending,
    };
  }

  // The open project is this window's own copy of the card's project: its id
  // differs by design until the copy is saved to the card.
  const origin = open?.origin;
  if (open && cardId && origin?.kind === 'card-copy' && text(origin.sourceProjectId) === cardId
    && !(text(origin.cardId) && text(card?.cardId) && text(origin.cardId) !== text(card.cardId))) {
    return {
      state: 'copy-pending',
      line: `${open.name} is your copy of this card's project. Save it to the card to link them.`,
      primary: { id: 'save-open', label: `Save ${open.name} to card` },
      secondary: null,
      cardName,
    };
  }

  // The card plays a project that is not the open one (or nothing is open).
  const keep = open ? { id: 'keep-and-save', label: `Keep ${open.name} and save to card` } : null;
  const hasBackup = Boolean(backup);
  const backupAction = { id: 'open-offline-backup', label: 'Open the offline copy' };

  if (libraryMatch && text(libraryMatch.title || libraryMatch.cloudId)) {
    const title = text(libraryMatch.title) || cardName;
    const difference = revisionDifference(card, libraryMatch);
    if (difference) {
      const openLibrary = { id: 'open-library-project', label: 'Open library version' };
      const { direction } = difference;
      if (direction === 'card-behind') {
        return {
          state: 'revision-differs',
          direction,
          line: `This card plays an older ${title}${difference.cardDate ? ` from ${difference.cardDate}` : ''}. Your library has newer changes.`,
          primary: { id: 'open-library-project', label: `Open ${title}` },
          secondary: { id: 'keep-card-version', label: "Keep the card's version" },
          title,
        };
      }
      if (direction === 'card-ahead') {
        return {
          state: 'revision-differs',
          direction,
          line: `This card has a newer ${title} than your library.`,
          primary: { id: 'keep-card-version', label: "Open the card's version" },
          secondary: openLibrary,
          title,
        };
      }
      return {
        state: 'revision-differs',
        direction: 'both-changed',
        line: `This card and your library have different versions of ${title}.`,
        primary: openLibrary,
        secondary: { id: 'keep-card-version', label: "Open the card's version" },
        title,
      };
    }
    return {
      state: 'different-in-library',
      line: `This card plays ${title}`,
      primary: { id: 'open-library-project', label: `Open ${title}` },
      secondary: keep,
      title,
    };
  }

  // The project is in the library's archive: restore it rather than rebuild a duplicate.
  if (signedIn && archivedMatch && text(archivedMatch.title || archivedMatch.cloudId)) {
    const title = text(archivedMatch.title) || cardName;
    return {
      state: 'in-archive',
      line: `This card plays ${title}, which is in your archive`,
      primary: { id: 'restore-archived', label: `Restore ${title}` },
      secondary: keep,
      title,
    };
  }

  // Signed in as someone other than the backup's owner: say whose it is.
  const ownerName = text(backup?.owner?.name);
  const ownerId = text(backup?.owner?.accountId);
  const accountId = text(account?.id);
  // The session may only know a username; compare the identifiers both sides have.
  const ownerUser = text(backup?.owner?.username).toLowerCase();
  const accountUser = text(account?.username).toLowerCase();
  const otherOwner = (ownerId && accountId && ownerId !== accountId)
    || (!(ownerId && accountId) && ownerUser && accountUser && ownerUser !== accountUser);
  const ownerIsMe = (ownerId && accountId && ownerId === accountId)
    || (!(ownerId && accountId) && ownerUser && accountUser && ownerUser === accountUser);
  const takeCopy = { id: 'take-a-copy', label: 'Make my own copy' };
  if (signedIn && ownerName && otherOwner) {
    return {
      state: 'another-account',
      line: `This card plays ${cardName} from ${ownerName}'s library. A copy here is yours, and theirs stays as it is.`,
      primary: takeCopy,
      secondary: keep,
      cardName,
      ownerName,
    };
  }
  // Signed in as the owner of the card's copy, yet the project is gone from the library.
  if (signedIn && hasBackup && ownerIsMe) {
    return {
      state: 'removed-from-library',
      line: `${cardName} was removed from your library. The card still has its strips and wiring, without the artwork.`,
      primary: { id: 'open-offline-backup', label: "Open the card's copy" },
      secondary: keep,
      cardName,
    };
  }
  if (!signedIn) {
    return {
      state: 'different-not-in-library',
      line: `This card plays ${cardName}, which isn't in your library`,
      primary: hasBackup ? backupAction : { id: 'sign-in', label: 'Sign in' },
      secondary: hasBackup ? { id: 'sign-in', label: 'Sign in' } : keep,
      cardName,
    };
  }
  return {
    state: 'different-not-in-library',
    line: `This card plays ${cardName}, which isn't in your library`,
    primary: takeCopy,
    secondary: keep,
    cardName,
  };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function whenLabel(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '';
  const date = new Date(n);
  return `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}`;
}

// Whether the library's record and the card's copy of the same project are
// different versions, from the evidence the list metadata carries. Returns null
// when there is no evidence of a difference (never guesses from silence).
function revisionDifference(card, libraryMatch) {
  const cardFp = text(card?.projectFingerprint).toLowerCase();
  const libFp = text(libraryMatch?.fingerprint).toLowerCase();
  const cardRev = Number(card?.projectRevision);
  const libRev = Number(libraryMatch?.cardRevision);
  const revisionKnown = Number.isFinite(cardRev) && cardRev > 0 && Number.isFinite(libRev) && libRev > 0;
  const fingerprintDiffers = wellFormed(cardFp) && wellFormed(libFp) && cardFp !== libFp;
  const revisionDiffers = revisionKnown && cardRev !== libRev;
  if (!fingerprintDiffers && !revisionDiffers) return null;
  const cardSaved = Number(card?.savedAt);
  const libSaved = Number(libraryMatch?.updatedAt);
  let direction = 'both-changed';
  if (revisionDiffers) direction = libRev > cardRev ? 'card-behind' : 'card-ahead';
  else if (Number.isFinite(cardSaved) && cardSaved > 0 && Number.isFinite(libSaved) && libSaved > 0 && cardSaved !== libSaved) {
    direction = libSaved > cardSaved ? 'card-behind' : 'card-ahead';
  }
  return { direction, cardDate: whenLabel(card?.savedAt) };
}
