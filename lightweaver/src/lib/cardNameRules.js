// The card's own name: stored on the card (NVS key cardName, firmware 1.2.21),
// separate from the project's name, kept through project saves, project clears
// and firmware updates. These are the pure rules; nothing here imports another
// module, so readiness and identity code can use them without a cycle.

export const CARD_NAME_MAX_BYTES = 32;
// Controls and invisible formatting, the same set the firmware refuses (as
// code point ranges): C0 and DEL, C1, zero-width space, the left-to-right and
// right-to-left marks, line and paragraph separators, the bidirectional
// override and isolate controls, and the byte order mark.
const NOT_PRINTABLE_RANGES = [
  [0x0000, 0x001f], [0x007f, 0x009f], [0x200b, 0x200b], [0x200e, 0x200f],
  [0x2028, 0x2029], [0x202a, 0x202e], [0x2066, 0x2069], [0xfeff, 0xfeff],
];
const hasNotPrintable = text => Array.from(text).some(character => {
  const point = character.codePointAt(0);
  return NOT_PRINTABLE_RANGES.some(([low, high]) => point >= low && point <= high);
});

export function supportsCardName(status) {
  return Number(status?.capabilities?.cardName) >= 1 || status?.cardNameSupported === true;
}

/**
 * Firmware after 1.2.21 also takes the name through the card-page bridge
 * (capabilities.cardNameBridge). A 1.2.21 card holds names but never gets the
 * bridge message, so this is a separate fact from supportsCardName.
 */
export function supportsCardNameBridge(status) {
  return supportsCardName(status)
    && (Number(status?.capabilities?.cardNameBridge) >= 1 || status?.cardNameBridgeSupported === true);
}

/**
 * The name a card reports for itself, or ''. A card that does not advertise the
 * capability is never asked: an older fixture or firmware that puts the project
 * name under `cardName` must not have it mistaken for a name of the card.
 */
export function cardNameFromStatus(status) {
  if (!supportsCardName(status)) return '';
  return typeof status?.cardName === 'string' ? status.cardName.trim().slice(0, 64) : '';
}

/** Validates what an owner typed before it is sent. Empty means "no name". */
export function normalizeCardNameInput(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (new TextEncoder().encode(name).length > CARD_NAME_MAX_BYTES) {
    return { ok: false, reason: 'too-long', name: '' };
  }
  if (hasNotPrintable(name)) return { ok: false, reason: 'not-printable', name: '' };
  return { ok: true, reason: '', name };
}
