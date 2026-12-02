// The name an owner sees for a card: the label they gave it in the card
// picker, else a short form of the card's own id ("Card 4f7c"). The picker
// owns writing the label; this only reads the same browser key.

const LABEL_PREFIX = 'lw_card_picker_label_v1:';

function defaultStorage() {
  try { return globalThis.window?.localStorage || null; } catch { return null; }
}

export function shortCardName(cardId) {
  const id = String(cardId || '').trim();
  return id ? `Card ${id.slice(-4)}` : '';
}

export function cardDisplayName(cardId, storage = defaultStorage()) {
  const id = String(cardId || '').trim();
  if (!id) return '';
  try {
    const label = String(storage?.getItem(`${LABEL_PREFIX}${id}`) || '').trim().slice(0, 80);
    if (label) return label;
  } catch { /* Storage can be blocked; the short form still names the card. */ }
  return shortCardName(id);
}
