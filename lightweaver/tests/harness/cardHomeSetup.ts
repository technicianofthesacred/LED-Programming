// Opening Card Home on a simulated card the way a returning owner's browser
// would: the card is remembered, then Studio loads on the Card screen.
import type { createCardSimulator } from './cardSimulator';

export const REMEMBER_CARD = ({ id, firmwareVersion, buildId }: Record<string, string>) => {
  if (window !== window.top) return;
  localStorage.setItem('lw_card_identity_v1', JSON.stringify({ version: 1, id, firmwareVersion, buildId }));
  localStorage.setItem('lw_card_host', 'lightweaver.local');
  localStorage.setItem('lw_chip_card_host', 'lightweaver.local');
};

export async function openCardHome(page: any, card: ReturnType<typeof createCardSimulator>) {
  await page.addInitScript(REMEMBER_CARD, { id: card.state.cardId, firmwareVersion: card.state.firmwareVersion, buildId: card.state.buildId });
  // Studio is already loaded on the install route (hash-only change would not rerun init scripts).
  await page.goto('/#screen=card', { waitUntil: 'domcontentloaded' });
  await page.reload({ waitUntil: 'domcontentloaded' });
}
