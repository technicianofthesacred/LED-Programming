import { test, expect } from '@playwright/test';

// The Illustrator-style side of Layout: arrangement tabs that always fit, a
// swatch grid that never moves, and one options box that holds the gradient.

async function openArrange(page: any, sideWidth = 0) {
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.evaluate(width => {
    localStorage.clear();
    if (width) localStorage.setItem('lw_layout_side_w', String(width));
  }, sideWidth);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByTestId('layout-primitive-picker').getByRole('button', { name: 'Create line' }).click();
  await expect(page.locator('.la-strip-detail')).toBeVisible();
  await page.getByTestId('mode-arrange').click();
  await expect(page.getByTestId('layers-panel')).toBeVisible();
}

// A tab's accessible name also carries its X, so tabs are found by their visible name.
const tab = (page: any, name: string) => page.getByTestId('arrangement-tabs').locator('[role="tab"]')
  .filter({ has: page.locator('.arr-tab-name').getByText(name, { exact: true }) });

async function addArrangement(page: any, name: string) {
  await page.getByTestId('grouping-add').click();
  await page.keyboard.type(name);
  await page.keyboard.press('Enter');
  await expect(tab(page, name)).toHaveAttribute('aria-selected', 'true');
}

test('arrangement tabs always fit: no sideways scroll, the open tab stays visible, the rest sit in a menu', async ({ page }) => {
  await openArrange(page, 280);
  for (const name of ['Mirrored halves', 'Rings', 'Roots only', 'Party']) await addArrangement(page, name);

  const tabs = page.getByTestId('arrangement-tabs');
  const fit = await tabs.evaluate((element: HTMLElement) => ({ scroll: element.scrollWidth, client: element.clientWidth }));
  expect(fit.scroll).toBeLessThanOrEqual(fit.client);
  await expect(tab(page, 'Party')).toBeVisible();

  await page.getByTestId('grouping-overflow').click();
  const hidden = page.getByTestId('grouping-overflow-list');
  await expect(hidden).toContainText('Rings');
  await hidden.getByText('Rings', { exact: true }).click();
  await expect(tab(page, 'Rings')).toHaveAttribute('aria-selected', 'true');
  const after = await tabs.evaluate((element: HTMLElement) => ({ scroll: element.scrollWidth, client: element.clientWidth }));
  expect(after.scroll).toBeLessThanOrEqual(after.client);
});

test('the X on a tab asks before it deletes an arrangement, and the last one has no X', async ({ page }) => {
  await openArrange(page);
  await expect(page.locator('[data-testid^="grouping-close-"]')).toHaveCount(0);
  await addArrangement(page, 'Second');

  page.once('dialog', dialog => dialog.dismiss());
  await page.locator('[data-testid^="grouping-close-"]').last().click();
  await expect(tab(page, 'Second')).toBeVisible();

  page.once('dialog', dialog => dialog.accept());
  await page.locator('[data-testid^="grouping-close-"]').last().click();
  await expect(tab(page, 'Second')).toHaveCount(0);
  await expect(page.locator('[data-testid^="grouping-close-"]')).toHaveCount(0);
});

test('choosing a swatch never moves the swatches; recently used has its own line', async ({ page }) => {
  await openArrange(page);
  const row = page.locator('.lyr-scroll .lyr-row').first();
  await row.click();
  const swatch = page.getByTestId('pattern-swatch-plasma');
  const before = await swatch.boundingBox();
  await swatch.click();
  await page.getByTestId('pattern-swatch-fire').click();
  const after = await swatch.boundingBox();
  expect(after).toEqual(before);
  await expect(page.getByTestId('pattern-recent').locator('.ptn-swatch')).toHaveCount(2);
  await expect(row.locator('.lyr-fx')).toHaveAttribute('data-pattern', 'fire');
});

test('the Pattern panel has no sliders; a double-click opens the options box with the gradient, a copy and the original', async ({ page }) => {
  await openArrange(page);
  await expect(page.getByTestId('pattern-panel').locator('input[type="range"]')).toHaveCount(0);
  const row = page.locator('.lyr-scroll .lyr-row').first();
  await row.click();
  await page.getByTestId('pattern-swatch-plasma').click();
  await row.locator('.lyr-tab').dblclick();
  await expect(page.getByTestId('lopt-swatch-editor')).toBeVisible();
  await expect(page.getByTestId('lopt-swatch-original')).toHaveAttribute('aria-pressed', 'true');

  await page.getByTestId('lopt-swatch-own').click();
  await page.keyboard.type('Plasma slow');
  await expect(page.getByTestId('lopt-swatch-name')).toHaveValue('Plasma slow');
  await expect(page.getByTestId('lopt-swatch-own')).toHaveAttribute('aria-pressed', 'true');

  await page.getByTestId('lopt-swatch-original').click();
  await expect(page.getByTestId('lopt-strip-pattern').or(page.getByTestId('lopt-pattern'))).toHaveValue('plasma');
});

const FOUR_LAYER_ARTWORK = `
  <svg xmlns="http://www.w3.org/2000/svg" width="720mm" viewBox="0 0 720 340">
    <g id="outer" data-name="Outer ring"><path d="M 40 50 H 330" fill="none" stroke="white"/><path d="M 390 50 H 680" fill="none" stroke="white"/></g>
    <g id="branches" data-name="Branches"><path d="M 90 125 H 330" fill="none" stroke="white"/><path d="M 390 125 H 630" fill="none" stroke="white"/></g>
    <g id="trunk" data-name="Trunk"><path d="M 200 200 H 520" fill="none" stroke="white"/></g>
    <g id="roots" data-name="Roots"><path d="M 140 275 H 330" fill="none" stroke="white"/><path d="M 390 275 H 580" fill="none" stroke="white"/></g>
  </svg>`;

test('importing a four-layer SVG into an empty piece wires each layer to its own GPIO and shows Wiring', async ({ page }) => {
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.setInputFiles('input[accept=".svg"]', {
    name: 'four-layers.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(FOUR_LAYER_ARTWORK),
  });
  await expect(page.getByTestId('mode-wiring')).toHaveAttribute('aria-pressed', 'true');
  const headers = page.locator('[data-wire-pin-head]');
  await expect(headers).toHaveCount(4);
  const ids = await headers.evaluateAll((items: HTMLElement[]) => items.map(item => item.getAttribute('data-testid')));
  expect(new Set(ids).size).toBe(4);
  await expect(page.getByTestId('artwork-create-all-strips')).toBeHidden();
});
