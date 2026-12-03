import { sendCardBridgeRequest } from './cardBridge.js';
import { captureCardMutation, fetchCardMutation } from './cardTransport.js';
import { cardHostToUrl } from './cardConnection.js';
import { guardDirectCardMutation } from './cardIdentity.js';
import {
  CARD_NAME_MAX_BYTES, normalizeCardNameInput, supportsCardName, supportsCardNameBridge,
} from './cardNameRules.js';

export {
  CARD_NAME_MAX_BYTES, cardNameFromStatus, normalizeCardNameInput, supportsCardName, supportsCardNameBridge,
} from './cardNameRules.js';

export class CardNameError extends Error {
  constructor(reason, message) {
    super(message);
    this.name = 'CardNameError';
    // 'too-long' | 'not-printable' | 'refused' | 'unacknowledged'
    this.reason = reason;
  }
}

/**
 * Writes the card's own name over the direct connection. The write goes through
 * the same selected-card and exact-write (card id and boot id) guards as every
 * other direct write. No touch or button press is involved.
 */
export async function writeCardName({
  host, name, timeoutMs = 8000, fetchImpl, guardImpl = guardDirectCardMutation,
} = {}) {
  const checked = normalizeCardNameInput(name);
  if (!checked.ok) {
    throw new CardNameError(checked.reason, checked.reason === 'too-long'
      ? `A card name can be at most ${CARD_NAME_MAX_BYTES} bytes.` : 'A card name must be plain printable text.');
  }
  const binding = captureCardMutation(host);
  await guardImpl(host, { fetchImpl, timeoutMs });
  const doFetch = fetchImpl || globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchCardMutation(`${cardHostToUrl(host)}/api/card-name`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cardName: checked.name }),
      signal: controller.signal,
    }, doFetch, binding);
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body?.ok !== true) {
      throw new CardNameError('refused', body?.error || `The card refused the name (${response.status}).`);
    }
    if (typeof body.cardName !== 'string' || body.cardName !== checked.name) {
      throw new CardNameError('unacknowledged', 'The card did not confirm the name it saved.');
    }
    return { ok: true, cardName: body.cardName };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Writes the card's own name through the card-page bridge, for a card that
 * advertises capabilities.cardNameBridge. The card page forwards it to the same
 * exact-write route a direct write uses, so the card id and boot id Studio
 * verified are checked on the card itself. No touch or button press is involved.
 */
export async function writeCardNameViaBridge({
  host, name, cardId, bootId, timeoutMs = 8000, sendImpl = sendCardBridgeRequest,
} = {}) {
  const checked = normalizeCardNameInput(name);
  if (!checked.ok) {
    throw new CardNameError(checked.reason, checked.reason === 'too-long'
      ? `A card name can be at most ${CARD_NAME_MAX_BYTES} bytes.` : 'A card name must be plain printable text.');
  }
  if (!cardId || !bootId) {
    throw new CardNameError('refused', 'Verify the selected card before changing its name.');
  }
  let body;
  try {
    body = await sendImpl('card-name', {
      cardName: checked.name, expectedCardId: cardId, expectedBootId: bootId,
    }, { host, timeoutMs });
  } catch (error) {
    throw new CardNameError('refused', error?.message || 'The card did not take the name.');
  }
  if (body?.ok !== true) {
    throw new CardNameError('refused', body?.error || 'The card refused the name.');
  }
  if (typeof body.cardName !== 'string' || body.cardName !== checked.name) {
    throw new CardNameError('unacknowledged', 'The card did not confirm the name it saved.');
  }
  return { ok: true, cardName: body.cardName };
}

export const CARD_RENAME_LATER_SENTENCE = 'The card takes this name the next time it is connected directly.';

/**
 * Whether a rename saved off the card is true to say the card will take later.
 * That holds only for a card that has shown it can hold a name: the connected
 * card's live status advertises it, or the picker remembers a name the card
 * itself once reported. A card on older firmware, or one never read, gets no
 * promise.
 */
export function cardKnownToTakeName({ link, card } = {}) {
  const live = card?.id && link?.card?.id === card.id && link.readiness?.cardId === card.id ? link.readiness : null;
  if (live) return supportsCardName(live);
  return typeof card?.cardName === 'string' && card.cardName.trim() !== '';
}

/**
 * The one quiet line after a rename, or ''. Said only when the card did not
 * take the name now (the write was skipped, not attempted and refused: a
 * refusal has its own message), the card can take it later, and a name was
 * given. It names where the name was saved: the account when that save
 * landed, this browser otherwise.
 */
export function cardRenameNotice({
  name = '', wroteToCard = false, writeFailed = false, takesNameLater = false, accountSaved = false,
} = {}) {
  if (wroteToCard || writeFailed || !takesNameLater || String(name).trim() === '') return '';
  return `${accountSaved ? 'Saved to your account.' : 'Saved in this browser.'} ${CARD_RENAME_LATER_SENTENCE}`;
}

/**
 * How a rename reaches the connected card: 'direct' (a direct link to a card
 * that holds a name), 'bridge' (the card-page bridge, only to a card that
 * advertises cardNameBridge, so a 1.2.21 card is never sent the message), or
 * '' when the card cannot take it now.
 */
export function cardNameWriteRoute({ link, card, activeCardId } = {}) {
  if (!card?.id || card.id !== activeCardId || link?.card?.id !== card.id
    || link.readiness?.cardId !== card.id || !supportsCardName(link.readiness)) return '';
  if (link.state === 'connected-direct') return 'direct';
  if (link.state === 'connected-bridge' && supportsCardNameBridge(link.readiness)
    && link.validatedBootId) return 'bridge';
  return '';
}
