import { test, expect, type Page } from '@playwright/test';
import { PATTERNS_FIXTURES } from './harness/patternsFixtures.mjs';

// The Add strip tool: one tool in place of Draw and Shapes. Owners see it (the
// test server shows the older layout unless a browser asks for owner mode, so
// every test here does). Shapes are dragged out to size on the artwork; the pen
// clicks out a path; both make one strip, or one set of strips, in one undo step.

async function openOwnerLayout(page: Page) {
  const project = (PATTERNS_FIXTURES as Record<string, () => unknown>).tree();
  await page.addInitScript(saved => {
    localStorage.setItem('lw_layout_owner_mode', '1');
    if (sessionStorage.getItem('lw_seeded')) return;
    sessionStorage.setItem('lw_seeded', '1');
    localStorage.setItem('lw_autosave_v3', JSON.stringify(saved));
  }, project);
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.getByTestId('mode-wiring').click();
  await expect(page.getByTestId('wiring-panel')).toBeVisible();
  await expect(page.locator('[data-strip-hit]').first()).toBeAttached();
}

const stripCount = (page: Page) => page.locator('[data-strip-hit]').count();
const selectedRows = (page: Page) => page.locator('.lyr-row.is-selected .lyr-name').allTextContents();
const LEDS_AND_LENGTH = /\d+ LEDs?, \d+(\.\d+)? m/;

const canvasBox = (page: Page) => page.evaluate(() => {
  const box = document.querySelector('[data-strip-hit]')!.closest('svg')!.getBoundingClientRect();
  return { x: box.x, y: box.y, width: box.width, height: box.height };
});

// A point at a fraction of the canvas, low enough to sit clear of the tray.
async function canvasPoint(page: Page, fx: number, fy: number) {
  const box = await canvasBox(page);
  return { x: box.x + box.width * fx, y: box.y + box.height * fy };
}

async function startDrag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 8 });
}

async function openTool(page: Page, tool?: string) {
  await page.getByTestId('layout-add-strip').click();
  await expect(page.getByTestId('add-strip-tray')).toBeVisible();
  if (tool) await page.getByTestId(`add-strip-tool-${tool}`).click();
}

test('owners get one Add strip button in place of Draw and Shapes, and its tray leaves the side panel alone', async ({ page }) => {
  await openOwnerLayout(page);
  await expect(page.getByTestId('layout-add-strip')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Draw', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Shapes', exact: true })).toHaveCount(0);
  await expect(page.getByTestId('add-strip-tray')).toHaveCount(0);

  await page.getByTestId('layout-add-strip').click();
  const tray = page.getByTestId('add-strip-tray');
  await expect(tray).toBeVisible();
  await expect(tray).toHaveAttribute('role', 'toolbar');
  await expect(page.getByTestId('layout-add-strip')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('add-strip-tool-line')).toHaveAttribute('aria-pressed', 'true');
  for (const tool of ['pen', 'line', 'circle', 'square', 'rings', 'spiral', 'grid']) {
    await expect(page.getByTestId(`add-strip-tool-${tool}`)).toBeVisible();
  }
  await expect(page.getByTestId('add-strip-density')).toBeVisible();
  await expect(page.getByLabel('Pin for the new strip')).toBeVisible();

  // The older inspector stays away; the side panel is still Wiring.
  await expect(page.getByTestId('layout-details-bar')).toHaveCount(0);
  await expect(page.getByTestId('wiring-panel')).toBeVisible();

  await page.getByTestId('add-strip-tool-circle').click();
  await expect(page.getByTestId('add-strip-tool-circle')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('add-strip-tool-line')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByTestId('wiring-panel')).toBeVisible();
});

test('a dragged line shows its LED count and length, makes one strip on release, and one Undo takes it back', async ({ page }) => {
  await openOwnerLayout(page);
  const before = await stripCount(page);
  await openTool(page, 'line');
  const from = await canvasPoint(page, 0.3, 0.8);
  const box = await canvasBox(page);
  const to = { x: from.x + Math.min(200, box.width * 0.4), y: from.y };

  await startDrag(page, from, to);
  await expect(page.getByTestId('add-strip-readout')).toBeVisible();
  await expect(page.getByTestId('add-strip-readout')).toHaveText(LEDS_AND_LENGTH);
  await expect(page.getByTestId('add-strip-preview')).toHaveCount(1);
  expect(await stripCount(page)).toBe(before);
  await page.mouse.up();

  await expect.poll(() => stripCount(page)).toBe(before + 1);
  await expect(page.getByTestId('add-strip-readout')).toHaveCount(0);
  await expect(page.getByTestId('add-strip-preview')).toHaveCount(0);
  // The tool stays open for the next one.
  await expect(page.getByTestId('add-strip-tray')).toBeVisible();

  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect.poll(() => stripCount(page)).toBe(before);
});

test('a 3 pixel drag is a click and makes nothing', async ({ page }) => {
  await openOwnerLayout(page);
  const before = await stripCount(page);
  await openTool(page, 'line');
  const from = await canvasPoint(page, 0.3, 0.8);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 3, from.y, { steps: 3 });
  await expect(page.getByTestId('add-strip-readout')).toHaveCount(0);
  await page.mouse.up();
  await page.waitForTimeout(150);
  expect(await stripCount(page)).toBe(before);
  await expect(page.getByTestId('add-strip-tray')).toBeVisible();
});

test('a dragged circle makes one strip and selects it', async ({ page }) => {
  await openOwnerLayout(page);
  const before = await stripCount(page);
  await openTool(page, 'circle');
  const from = await canvasPoint(page, 0.3, 0.55);
  await startDrag(page, from, { x: from.x + 150, y: from.y + 150 });
  await expect(page.getByTestId('add-strip-readout')).toHaveText(LEDS_AND_LENGTH);
  await page.mouse.up();

  await expect.poll(() => stripCount(page)).toBe(before + 1);
  await page.getByTestId('mode-wiring').click();
  await expect.poll(() => selectedRows(page)).toHaveLength(1);
});

test('dragged rings make several strips in one undo step, and the readout totals them', async ({ page }) => {
  await openOwnerLayout(page);
  const before = await stripCount(page);
  await openTool(page, 'rings');
  const from = await canvasPoint(page, 0.3, 0.55);
  await startDrag(page, from, { x: from.x + 180, y: from.y + 180 });
  await expect(page.getByTestId('add-strip-readout')).toHaveText(/^3 strips, \d+ LEDs$/);
  await page.mouse.up();

  await expect.poll(() => stripCount(page)).toBeGreaterThan(before + 1);
  expect(await stripCount(page)).toBe(before + 3);
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect.poll(() => stripCount(page)).toBe(before);
});

test('the pen clicks out a path and Enter makes the strip with no naming step', async ({ page }) => {
  await openOwnerLayout(page);
  const before = await stripCount(page);
  await openTool(page, 'pen');
  const first = await canvasPoint(page, 0.25, 0.6);
  const second = { x: first.x + 120, y: first.y + 20 };
  const third = { x: second.x + 20, y: second.y + 120 };

  await page.mouse.click(first.x, first.y);
  await page.mouse.click(second.x, second.y);
  await page.mouse.move(third.x, third.y, { steps: 4 });
  await expect(page.getByTestId('add-strip-readout')).toHaveText(LEDS_AND_LENGTH);
  await page.mouse.click(third.x, third.y);
  await page.keyboard.press('Enter');

  await expect.poll(() => stripCount(page)).toBe(before + 1);
  await expect(page.getByText('Name your new strip')).toHaveCount(0);
  await expect(page.locator('.la-pending')).toHaveCount(0);
  await expect(page.getByTestId('layout-details-bar')).toHaveCount(0);
  await expect(page.getByTestId('wiring-panel')).toBeVisible();
  // The pen is still the open tool, ready for the next path.
  await expect(page.getByTestId('add-strip-tool-pen')).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect.poll(() => stripCount(page)).toBe(before);
});

test('Escape cancels a pen path first, then closes the tool', async ({ page }) => {
  await openOwnerLayout(page);
  const before = await stripCount(page);
  await openTool(page, 'pen');
  const first = await canvasPoint(page, 0.25, 0.6);
  await page.mouse.click(first.x, first.y);
  await page.mouse.click(first.x + 100, first.y);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('add-strip-tray')).toBeVisible();
  expect(await stripCount(page)).toBe(before);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('add-strip-tray')).toHaveCount(0);
});

test('Done and Escape each close the tool', async ({ page }) => {
  await openOwnerLayout(page);
  await openTool(page);
  await page.getByTestId('add-strip-done').click();
  await expect(page.getByTestId('add-strip-tray')).toHaveCount(0);
  await expect(page.getByTestId('layout-add-strip')).toHaveAttribute('aria-pressed', 'false');

  await openTool(page);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('add-strip-tray')).toHaveCount(0);
  await expect(page.getByTestId('layout-add-strip')).toHaveAttribute('aria-pressed', 'false');
});

test('a strip added to a pin that already has strips starts after the last LED on that wire, and dragging a row renumbers', async ({ page }) => {
  await openOwnerLayout(page);
  await page.getByTestId('mode-wiring').click();
  const ranges = () => page.locator('[data-testid^="wire-range-"]').allTextContents();
  const before = await ranges();
  expect(before[0]).toMatch(/^1-\d+$/);
  const lastEnd = Number(before[before.length - 1].split('-')[1]);

  await page.getByTestId('layout-add-strip').click();
  await page.getByTestId('add-strip-tool-line').click();
  const canvas = await canvasBox(page);
  await page.mouse.move(canvas.x + 60, canvas.y + canvas.height - 80);
  await page.mouse.down();
  await page.mouse.move(canvas.x + 300, canvas.y + canvas.height - 80, { steps: 8 });
  await page.mouse.up();
  await page.getByTestId('add-strip-done').click();

  // The new strip is last on the wire and begins at the next LED.
  await expect.poll(async () => (await ranges()).length).toBe(before.length + 1);
  const after = await ranges();
  expect(after.slice(0, before.length)).toEqual(before);
  expect(Number(after[after.length - 1].split('-')[0])).toBe(lastEnd + 1);

  // Carry the first row below the second: the two swap and their LED numbers follow.
  const rows = page.locator('[data-testid^="wire-strip-"]');
  const from = (await rows.nth(0).boundingBox())!;
  const to = (await rows.nth(1).boundingBox())!;
  await page.mouse.move(from.x + 70, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + 76, from.y + from.height / 2 + 8, { steps: 3 });
  await page.mouse.move(to.x + 76, to.y + to.height * 0.8, { steps: 8 });
  await page.mouse.up();
  const firstSize = Number(before[0].split('-')[1]);
  const secondSize = Number(before[1].split('-')[1]) - firstSize;
  await expect.poll(ranges).toEqual([`1-${secondSize}`, `${secondSize + 1}-${secondSize + firstSize}`, ...after.slice(2)]);
});
