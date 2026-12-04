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
  // Select a GPIO, then Test lights scopes to that pin.
  await page.locator('[data-wire-pin-head]').first().click();
  const test = page.getByTestId('wire-check');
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
  // Live lingers a few seconds after an automatic test, so the next one is instant.
  await expect.poll(async () => (await status()).streaming, { timeout: 20_000 }).toBe(false);
  expect(await status()).toMatchObject({ currentLookId: 'installed-evening' });
});

test('Wiring: Check wiring lights every strip blue to red on the card, follows a split and a flip, and stopping hands the card back', async ({ page }) => {
  const { card, status } = await openLayoutWithCard(page);
  await page.getByTestId('mode-wiring').click();
  const check = page.getByTestId('wire-check');
  await expect(page.getByTestId('wire-live')).toBeEnabled({ timeout: 15_000 });
  // The card's colour calibration tints what Studio sends, so read the marker by channel.
  const BLUE = 'blue';
  const RED = 'red';
  const kind = (hex: string) => {
    const [r, g, b] = [0, 2, 4].map(at => parseInt(String(hex).slice(at, at + 2), 16));
    if (!r && !g && !b) return 'dark';
    if (!r && !g) return 'blue';
    if (!g && !b) return 'red';
    return 'white';
  };
  const last = () => (card.frames.at(-1) || []).map(kind);
  const count = (name: string) => last().filter(value => value === name).length;
  const rows = page.locator('[data-wire-row]');
  // The card's project arrives verified and locked; editing needs it unlocked (in Specs).
  await page.getByRole('button', { name: 'Specs', exact: true }).click();
  await page.getByTestId('unlock-wiring').click();
  await page.getByRole('button', { name: 'Specs', exact: true }).click();
  await expect(page.getByTestId('wiring-panel')).toBeVisible();

  await check.click();
  await expect(check).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('wire-live')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => count(BLUE)).toBe(await rows.count());
  expect(count('dark')).toBe(0);
  expect(await status()).toMatchObject({ streaming: true });

  // Cut a strip in two: the new end lights at once. Picking a row narrows the test to that strip,
  // and clearing the selection (Escape) widens it to the whole piece again.
  await rows.first().click();
  await page.getByTestId('wire-split').click();
  await expect(rows).toHaveCount(2);
  await page.locator('body').press('Escape');
  await expect(page.getByTestId('wire-test-scope')).toHaveText('whole piece');
  await expect.poll(() => count(BLUE)).toBe(2);
  expect(count(RED)).toBe(2);
  expect(count('dark')).toBe(0);

  // Flip the first strip: its blue moves to its other end on the lights at once.
  const before = last();
  const firstBlue = before.indexOf(BLUE);
  const firstRed = before.indexOf(RED);
  expect(firstBlue).toBeLessThan(firstRed);
  // The flip sits on the row, beside the minus.
  const flip = rows.first().locator('[data-testid^="wire-flip-"]');
  await expect(flip).toBeEnabled();
  await flip.click();
  await expect(flip).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => last()[firstBlue]).toBe(RED);
  expect(last()[firstRed]).toBe(BLUE);
  await expect(check).toHaveAttribute('aria-pressed', 'true');
  if (process.env.LW_CHECK_EVIDENCE) await page.screenshot({ path: `${process.env.LW_CHECK_EVIDENCE}/wiring-check-flipped.png` });

  await check.click();
  await expect(check).toHaveAttribute('aria-pressed', 'false');
  // A pin test straight after the check needs no new start: the stream is still up.
  await page.locator('[data-wire-pin-head]').first().click();
  const pinTest = page.getByTestId('wire-check');
  const framesBefore = card.frames.length;
  const clicked = Date.now();
  await pinTest.click();
  await expect(pinTest).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => card.frames.length).toBeGreaterThan(framesBefore + 2);
  expect(Date.now() - clicked).toBeLessThan(1500);
  expect(await status()).toMatchObject({ streaming: true });
  await pinTest.click();
  await expect(pinTest).toHaveAttribute('aria-pressed', 'false');
  // Live lingers a few seconds after an automatic test, so the next one is instant.
  await expect.poll(async () => (await status()).streaming, { timeout: 20_000 }).toBe(false);
  expect(await status()).toMatchObject({ currentLookId: 'installed-evening' });
});

test('Wiring: when the card still holds earlier wiring, Check wiring holds the lights back, says why, and Test anyway goes ahead', async ({ page }) => {
  const { card } = await openLayoutWithCard(page);
  await page.getByTestId('mode-wiring').click();
  await expect(page.getByTestId('wire-live')).toBeEnabled({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Specs', exact: true }).click();
  await page.getByTestId('unlock-wiring').click();
  await page.getByRole('button', { name: 'Specs', exact: true }).click();
  await expect(page.getByTestId('wiring-panel')).toBeVisible();
  // Matching wiring shows no warning.
  await expect(page.getByTestId('wiring-card-differs')).toHaveCount(0);

  // The card is found holding a second data wire this project does not have:
  // a frame laid out for one wire would spill onto the other.
  const held = (await card.handleBridge('status', {})).response.outputs[0];
  card.state.explicitOutputs = [
    { ...held },
    { id: 'out2', pin: held.pin === 17 ? 18 : 17, pixels: 12, segments: [{ id: 'run-extra', count: 12, direction: 'forward' }] },
  ];
  const line = page.getByTestId('wiring-card-differs');
  // Studio reads the card's wiring on its 5 second status poll; let one pass
  // so the press below is judged against what the card holds now.
  await page.waitForTimeout(7000);
  await page.getByTestId('wire-check').click();
  await expect(line).toBeVisible();
  expect(card.frames.length).toBe(0);
  await expect(line).toContainText('is on the card but not in this project');
  await expect(page.getByTestId('wiring-card-save')).toBeVisible();
  await page.waitForTimeout(800);
  expect(card.frames.length).toBe(0);

  await page.getByTestId('wiring-card-anyway').click();
  await expect(line).toHaveCount(0);
  await page.getByTestId('wire-check').click();
  await expect.poll(() => card.frames.length).toBeGreaterThan(0);
});
