import { test, expect, type Page } from '@playwright/test';
import { cardState } from './harness/cardStates';
import { createPracticeCard } from './harness/practiceTiming';
import { seedKnownCard, waitForCardProject } from './harness/falseFailureWatch';

// A flip in Wiring, saved to the card. A card on firmware 1.3.3 or later
// (capability directionSavesDirectly) saves it straight away and plays it
// reversed; an older card still stages it for a light test.

test.setTimeout(120_000);

async function flipAndSave(page: Page, directionSavesDirectly: boolean) {
  const { card } = createPracticeCard({ ...cardState('playing'), ...(directionSavesDirectly ? { directionSavesDirectly: true } : {}) } as never);
  await card.install(page);
  await seedKnownCard(page);
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await waitForCardProject(page);
  const outputs = async () => ((await card.handleBridge('status', {})).response as { outputs: Array<{ segments: Array<{ direction: string }> }> }).outputs;
  expect((await outputs())[0].segments[0].direction).toBe('forward');
  await page.getByTestId('mode-wiring').click();
  await page.getByRole('button', { name: 'Specs', exact: true }).click();
  await page.getByTestId('unlock-wiring').click();
  await page.getByRole('button', { name: 'Specs', exact: true }).click();
  const flip = page.locator('[data-wire-row]').first().locator('[data-testid^="wire-flip-"]');
  await flip.click();
  await expect(flip).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Save to card', exact: true }).first().click();
  return { card, outputs };
}

test('a flip saves straight to a 1.3.3 card and the card plays it reversed', async ({ page }) => {
  const { card, outputs } = await flipAndSave(page, true);
  await expect.poll(async () => (await outputs())[0].segments[0].direction, { timeout: 45_000 }).toBe('reverse');
  const paths = card.requests.filter(r => r.method === 'POST').map(r => r.path);
  expect(paths).toContain('/api/config');
  expect(paths).not.toContain('/api/wiring/candidate');
  await expect(page.getByTestId('wiring-test-start')).toHaveCount(0);
});

test('an older card still stages a flip for a light test', async ({ page }) => {
  const { card } = await flipAndSave(page, false);
  await expect.poll(() => card.requests.some(r => r.method === 'POST' && r.path === '/api/wiring/candidate'), { timeout: 45_000 }).toBe(true);
});
