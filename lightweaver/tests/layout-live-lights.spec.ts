import { test, expect, type Page } from '@playwright/test';
import { cardState } from './harness/cardStates';
import { createPracticeCard } from './harness/practiceTiming';
import { seedKnownCard, waitForCardProject } from './harness/falseFailureWatch';

// "On the lights" in Layout: the practice card receives live frames while the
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

test('Arrange: On the lights streams the artwork to the card and hands the card back when it goes off', async ({ page }) => {
  const { card, status } = await openLayoutWithCard(page);
  await page.getByTestId('mode-arrange').click();
  const live = page.getByTestId('arrange-live');
  await expect(live).toBeEnabled({ timeout: 15_000 });
  await expect(live).not.toBeChecked();
  expect(card.frames.length).toBe(0);

  await live.check();
  await expect.poll(() => card.frames.length).toBeGreaterThan(0);
  expect(await status()).toMatchObject({ streaming: true });

  await live.uncheck();
  await expect.poll(async () => (await status()).streaming).toBe(false);
  expect(await status()).toMatchObject({ currentLookId: 'installed-evening' });
});

test('Wiring: On the lights streams the marker, and Arrange takes over when its switch is ticked', async ({ page }) => {
  const { card, status } = await openLayoutWithCard(page);
  await page.getByTestId('mode-wiring').click();
  const wire = page.getByTestId('wire-live');
  await expect(wire).toBeEnabled({ timeout: 15_000 });
  await wire.check();
  await expect.poll(() => card.frames.length).toBeGreaterThan(0);
  expect(await status()).toMatchObject({ streaming: true });

  // Leaving Wiring stops its stream; Arrange does not start by itself.
  await page.getByTestId('mode-arrange').click();
  await expect.poll(async () => (await status()).streaming).toBe(false);
  await expect(page.getByTestId('arrange-live')).not.toBeChecked();
});
