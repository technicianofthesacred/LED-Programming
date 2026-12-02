import { test, expect, type Page } from '@playwright/test';
import { cardState } from './harness/cardStates';
import { createPracticeCard } from './harness/practiceTiming';
import { seedKnownCard, waitForCardProject } from './harness/falseFailureWatch';

// Live in Layout: the practice card receives live frames while the
// switch is on, and gets its own look back when it goes off. Nothing is saved.

async function openLayoutWithCard(page: Page) {
  const { card } = createPracticeCard({
    ...cardState('playing'),
    currentId: 'installed-evening',
    currentIndex: 0,
    patterns: [{ id: 'installed-evening', label: 'Evening' }, { id: 'aurora', label: 'Aurora' }, { id: 'fire', label: 'Fire' }],
  }, { previewPlayback: {
    syncZones: false,
    zones: [{ id: 'outer', patternId: 'aurora' }, { id: 'inner', patternId: 'fire' }],
    installedLook: { id: 'installed-evening', brightness: 1 },
  } });
  await card.install(page);
  await seedKnownCard(page);
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await waitForCardProject(page);
  const status = async () => (await card.handleBridge('status', {})).response;
  return { card, status };
}

test('Arrange: with a card connected the strip follows the artwork from the first edit, and turning it off hands the card back and is remembered', async ({ page }) => {
  const { card, status } = await openLayoutWithCard(page);
  expect(card.frames.length).toBe(0);
  await page.getByTestId('mode-arrange').click();
  const live = page.getByTestId('arrange-live');
  // Opening Arrange alone never touches the card.
  await expect(live).toBeEnabled({ timeout: 15_000 });
  await page.waitForTimeout(1200);
  await expect(live).toHaveAttribute('aria-pressed', 'false');
  expect(card.frames.length).toBe(0);
  // The first edit is what starts it: no tick needed.
  await page.locator('.lyr-scroll .lyr-row').first().click();
  await page.getByTestId('pattern-swatch-plasma').click();
  await expect(live).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });
  await expect.poll(() => card.frames.length).toBeGreaterThan(0);
  expect(await status()).toMatchObject({ streaming: true });

  await live.click();
  await expect.poll(async () => (await status()).streaming).toBe(false);
  expect(await status()).toMatchObject({ currentLookId: 'installed-evening' });

  // Off is the owner's choice and stays off across a reload.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByTestId('mode-arrange').click();
  await expect(live).toBeEnabled({ timeout: 15_000 });
  await page.locator('.lyr-scroll .lyr-row').first().click();
  await page.getByTestId('pattern-swatch-fire').click();
  await page.waitForTimeout(1500);
  await expect(live).toHaveAttribute('aria-pressed', 'false');
});

test('Wiring: On the lights streams the marker, and leaving Wiring hands the card back', async ({ page }) => {
  const { card, status } = await openLayoutWithCard(page);
  await page.getByTestId('mode-wiring').click();
  const wire = page.getByTestId('wire-live');
  await expect(wire).toBeEnabled({ timeout: 15_000 });
  await wire.click();
  await expect.poll(() => card.frames.length).toBeGreaterThan(0);
  expect(await status()).toMatchObject({ streaming: true });

  // Leaving Wiring stops its stream.
  await page.getByTestId('mode-arrange').click();
  await expect.poll(async () => (await status()).streaming).toBe(false);
  await expect(page.getByTestId('arrange-live')).toHaveAttribute('aria-pressed', 'false');
});

test('Wiring: Test on a pin lights that pin on the card and stopping hands the card back', async ({ page }) => {
  const { card, status } = await openLayoutWithCard(page);
  await page.getByTestId('mode-wiring').click();
  const test = page.locator('[data-testid^="wire-pin-test-"]').first();
  await expect(test).toBeVisible();
  await expect(page.getByTestId('wire-live')).toBeEnabled({ timeout: 15_000 });
  expect(card.frames.length).toBe(0);
  await test.click();
  await expect(test).toHaveAttribute('aria-pressed', 'true');
  // The test turns Live on by itself.
  await expect(page.getByTestId('wire-live')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => card.frames.length).toBeGreaterThan(0);
  expect(await status()).toMatchObject({ streaming: true });
  await expect(page.locator('.lyr-wire-row.is-testing').first()).toBeVisible();

  await test.click();
  await expect(test).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(async () => (await status()).streaming).toBe(false);
  expect(await status()).toMatchObject({ currentLookId: 'installed-evening' });
});
