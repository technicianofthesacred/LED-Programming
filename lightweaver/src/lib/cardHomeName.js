// The card's name on Card Home: the title, the quiet "Playing:" line, and the
// one in-row rename. One display rule (cardDisplayName.js): the card's own
// name, then this browser's label, then the account's name, then "Card 1b44".
// The project's name is never the card's name; it is the line beneath.
import { cardDisplayName, shortCardName } from './cardDisplayName.js';
import {
  cardKnownToTakeName, cardNameWriteRoute, cardRenameNotice, writeCardName, writeCardNameViaBridge,
} from './cardName.js';
import { supportsCardName } from './cardNameRules.js';
import { renamePickerCard } from './cardPicker.js';

// What was just saved this session, so the title updates before the next
// status read brings the name back. Keyed by card id.
const saved = new Map();
const listeners = new Set();
let version = 0;

export function subscribeCardHomeName(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
export function cardHomeNameVersion() { return version; }
function bump() { version += 1; listeners.forEach(listener => listener()); }
export function resetCardHomeNameForTests() { saved.clear(); bump(); }

/**
 * `named` is true when something other than the short fallback names the card.
 * `project` is the project the card plays, or '' when there is none to show.
 */
export function deriveCardHomeName({ link, accountName = '', storage } = {}) {
  const cardId = String(link?.card?.id || link?.readiness?.cardId || '').trim();
  const readiness = link?.readiness?.cardId === cardId ? link.readiness : null;
  const takesName = Boolean(readiness) && supportsCardName(readiness);
  const reported = takesName && typeof readiness.cardName === 'string' ? readiness.cardName.trim() : '';
  const ownName = reported || saved.get(cardId) || '';
  const title = cardId ? cardDisplayName(cardId, storage, { cardName: ownName, accountName }) : '';
  const projectRaw = typeof link?.card?.name === 'string' ? link.card.name.trim() : '';
  // The identity falls back to the product name when the card holds no project.
  const project = projectRaw && projectRaw !== 'Lightweaver' && projectRaw !== title ? projectRaw : '';
  return { cardId, title, ownName, named: Boolean(cardId) && title !== shortCardName(cardId), takesName, project };
}

/**
 * Saves a name for the connected card. It goes to the card when the link and
 * firmware allow (the same guarded write the picker uses), to this browser,
 * and to the account when signed in. Never throws: `failure` is a sentence.
 */
export async function saveCardHomeName({
  link, name, cloud = null,
  writeDirect = writeCardName, writeBridge = writeCardNameViaBridge, renameLocal = renamePickerCard,
} = {}) {
  const cardId = link?.card?.id || '';
  const label = String(name ?? '').trim();
  if (!cardId) return { ok: false, failure: 'Connect the card before naming it.', notice: '' };
  if (!renameLocal(cardId, label, { allowUnrecorded: true })) {
    return { ok: false, failure: 'This browser could not save the card name.', notice: '' };
  }
  const card = { id: cardId };
  const route = cardNameWriteRoute({ link, card, activeCardId: cardId });
  let ownName = saved.get(cardId) || '';
  let failure = '';
  if (route) {
    try {
      const result = route === 'bridge'
        ? await writeBridge({ host: link.host, name: label, cardId, bootId: link.validatedBootId })
        : await writeDirect({ host: link.host, name: label });
      ownName = result.cardName;
    } catch (error) {
      failure = error?.reason === 'too-long' || error?.reason === 'not-printable'
        ? error.message
        : 'The name is saved here, but the card itself could not take it. Try again while it is connected.';
    }
  }
  if (route && !failure) saved.set(cardId, ownName);
  const accountRow = await cloud?.renameCard?.({ id: cardId, label, cardName: ownName }, ownName || label);
  bump();
  return {
    ok: !failure,
    failure,
    notice: cardRenameNotice({
      name: label, wroteToCard: route !== '' && !failure, writeFailed: Boolean(failure),
      takesNameLater: cardKnownToTakeName({ link, card }), accountSaved: Boolean(accountRow),
    }),
  };
}
