// Card Home names the CARD, not the project. Every project starts as
// "Untitled Project", so a title taken from the project made cards
// indistinguishable. An unnamed card is "Card 1b44" with a quiet
// "Playing: <project>" beside it; the Name row renames it in place with the
// same guarded write the card picker uses (POST /api/card-name).
import { test, expect, type Page } from '@playwright/test';
import { createCardSimulator } from './harness/cardSimulator';
import { cardState, MATRIX_BUILD_ID, MATRIX_FIRMWARE_VERSION } from './harness/cardStates';

// A real hardware id: the picker's label store only accepts lw-<12 hex>.
const CARD_ID = 'lw-b0fe81f61b44';

async function openHome(page: Page, overrides: Record<string, unknown>) {
  const spec = { ...cardState('installed-match'), ...overrides };
  const card = createCardSimulator(spec, { cardId: CARD_ID });
  await card.install(page);
  await page.addInitScript(({ id, firmwareVersion, buildId }) => {
    if (window !== window.top) return;
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({ version: 1, id, firmwareVersion, buildId }));
    localStorage.setItem('lw_card_host', 'lightweaver.local');
    localStorage.setItem('lw_chip_card_host', 'lightweaver.local');
  }, { id: CARD_ID, firmwareVersion: MATRIX_FIRMWARE_VERSION, buildId: MATRIX_BUILD_ID });
  await page.goto('/#screen=card&section=overview', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('card-facts')).toBeVisible({ timeout: 20000 });
  return card;
}

test('an unnamed card is titled by its short id and renamed in the Name row', async ({ page }) => {
  const card = await openHome(page, { cardNameSupported: true, cardName: '' });
  const shortName = `Card ${CARD_ID.slice(-4)}`;
  const heading = page.getByTestId('card-workspace-heading');
  await expect(heading).toHaveText(shortName);
  await expect(heading).not.toHaveText(/Untitled/i);
  await expect(page.getByTestId('fact-card-name')).toContainText('Not named yet');

  await page.getByTestId('fact-card-name-edit').click();
  const input = page.getByTestId('fact-card-name-input');
  await input.fill('Hallway');
  await input.press('Enter');

  await expect(heading).toHaveText('Hallway', { timeout: 10000 });
  await expect(page.getByTestId('fact-card-name-value')).toHaveText('Hallway');
  const writes = card.requests.filter(request => request.method === 'POST' && request.path === '/api/card-name');
  expect(writes.map(write => write.body)).toEqual([{ cardName: 'Hallway' }]);
  expect(card.state.cardName).toBe('Hallway');
});

test('a card that already holds a name titles with it', async ({ page }) => {
  await openHome(page, { cardNameSupported: true, cardName: 'Gallery east' });
  await expect(page.getByTestId('card-workspace-heading')).toHaveText('Gallery east');
});

test('a card on older firmware renames in this browser only', async ({ page }) => {
  const card = await openHome(page, { cardNameSupported: false });
  await page.getByTestId('fact-card-name-edit').click();
  await page.getByTestId('fact-card-name-input').fill('Porch');
  await page.getByTestId('fact-card-name-input').press('Enter');
  await expect(page.getByTestId('card-workspace-heading')).toHaveText('Porch', { timeout: 10000 });
  expect(card.requests.filter(request => request.path === '/api/card-name')).toEqual([]);
});
