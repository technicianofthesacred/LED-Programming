import { captureCardMutation, fetchCardMutation } from './cardTransport.js';
import { cardHostToUrl } from './cardConnection.js';
import { getCardBridgeVersion, sendCardBridgeRequest } from './cardBridge.js';
import { guardDirectCardMutation } from './cardIdentity.js';
import { CARD_NAME_MAX_BYTES, normalizeCardNameInput } from './cardNameRules.js';

export {
  CARD_NAME_MAX_BYTES, cardNameFromStatus, normalizeCardNameInput, supportsCardName,
} from './cardNameRules.js';

// LW_BRIDGE_VERSION 10 (LightweaverWeb.cpp) added the 'card-name' relay.
export const CARD_NAME_MIN_BRIDGE_VERSION = 10;
export const CARD_NAME_NEEDS_UPDATE_MESSAGE = 'This card needs its next update before it can take the name over Wi-Fi.';

export class CardNameError extends Error {
  constructor(reason, message) {
    super(message);
    this.name = 'CardNameError';
    // 'too-long' | 'not-printable' | 'refused' | 'unacknowledged' | 'bridge-too-old'
    this.reason = reason;
  }
}

/**
 * Writes the card's own name over the direct connection, or through the card-page bridge when asked. The write goes through
 * the same selected-card and exact-write (card id and boot id) guards as every
 * other direct write. No touch or button press is involved.
 */
export async function writeCardName({
  host, name, timeoutMs = 8000, fetchImpl, guardImpl = guardDirectCardMutation,
  // 'bridge' relays through the card page when Studio cannot fetch the card.
  transport = 'direct',
  bridgeRequestImpl = sendCardBridgeRequest,
  bridgeVersion = getCardBridgeVersion(),
} = {}) {
  const checked = normalizeCardNameInput(name);
  if (!checked.ok) {
    throw new CardNameError(checked.reason, checked.reason === 'too-long'
      ? `A card name can be at most ${CARD_NAME_MAX_BYTES} bytes.` : 'A card name must be plain printable text.');
  }
  if (transport === 'bridge') {
    if (bridgeVersion < CARD_NAME_MIN_BRIDGE_VERSION) {
      throw new CardNameError('bridge-too-old', CARD_NAME_NEEDS_UPDATE_MESSAGE);
    }
    const body = await bridgeRequestImpl('card-name', { cardName: checked.name }, { host, timeoutMs });
    if (body?.ok !== true) {
      throw new CardNameError('refused', body?.error || 'The card refused the name.');
    }
    if (typeof body.cardName !== 'string' || body.cardName !== checked.name) {
      throw new CardNameError('unacknowledged', 'The card did not confirm the name it saved.');
    }
    return { ok: true, cardName: body.cardName };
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
