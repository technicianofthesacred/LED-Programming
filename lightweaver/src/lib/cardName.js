import { captureCardMutation, fetchCardMutation } from './cardTransport.js';
import { cardHostToUrl } from './cardConnection.js';
import { guardDirectCardMutation } from './cardIdentity.js';
import { CARD_NAME_MAX_BYTES, normalizeCardNameInput } from './cardNameRules.js';

export {
  CARD_NAME_MAX_BYTES, cardNameFromStatus, normalizeCardNameInput, supportsCardName,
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
