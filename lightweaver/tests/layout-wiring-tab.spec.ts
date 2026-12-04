import { test, expect } from '@playwright/test';

// Wiring is the first tab of the Layout side panel; arrangements follow it.

const ARTWORK = `
  <svg xmlns="http://www.w3.org/2000/svg" width="720mm" viewBox="0 0 720 340">
    <g id="outer" data-name="Outer ring"><path d="M 40 50 H 330" fill="none" stroke="white"/><path d="M 390 50 H 680" fill="none" stroke="white"/></g>
    <g id="branches" data-name="Branches"><path d="M 90 125 H 330" fill="none" stroke="white"/><path d="M 390 125 H 630" fill="none" stroke="white"/></g>
    <g id="trunk" data-name="Trunk"><path d="M 200 200 H 520" fill="none" stroke="white"/></g>
    <g id="roots" data-name="Roots"><path d="M 140 275 H 330" fill="none" stroke="white"/><path d="M 390 275 H 580" fill="none" stroke="white"/></g>
  </svg>`;

async function openWiring(page: any) {
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.setInputFiles('input[accept=".svg"]', { name: 'four-layers.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(ARTWORK) });
  await expect(page.getByTestId('mode-wiring')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('wiring-panel')).toBeVisible();
}

test('a fixed switch on top goes between Wiring and Arrange, Wiring first, and no comp is open on Wiring', async ({ page }) => {
  await openWiring(page);
  const modes = page.getByTestId('layers-modes').locator('[role="tab"]');
  await expect(modes).toHaveCount(2);
  await expect(modes.first()).toHaveAttribute('data-testid', 'mode-wiring');
  await expect(modes.last()).toHaveAttribute('data-testid', 'mode-arrange-tab');
  await expect(page.locator('.la-side-switch')).toHaveCount(0);
  await expect(page.locator('[data-testid^="grouping-"][aria-selected="true"]')).toHaveCount(0);
  await expect(page.getByTestId('wiring-titlebar')).toHaveCount(0);
  await expect(page.getByTestId('wire-totals')).toContainText(/\d+\s*LEDs · 4 pins/);

  // Arrange opens the layers and Wiring stops being the open tab.
  await page.getByTestId('mode-arrange-tab').click();
  await expect(page.getByTestId('layers-titlebar')).toBeVisible();
  await expect(page.getByTestId('mode-wiring')).toHaveAttribute('aria-selected', 'false');
  await expect(page.locator('[data-testid^="grouping-"][role="tab"][aria-selected="true"]')).toHaveCount(1);
  await page.getByTestId('mode-wiring').click();
  await expect(page.getByTestId('wiring-panel')).toBeVisible();
});

test('the padlock sits on the Wiring tab, and locking or unlocking does not change the view', async ({ page }) => {
  await openWiring(page);
  const lock = page.getByTestId('wire-lock');
  await expect(lock).toHaveAttribute('aria-pressed', 'false');
  await lock.click();
  await expect(lock).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('wiring-panel')).toBeVisible();

  // Seen from an arrangement tab it is still there, still shut.
  await page.getByTestId('mode-arrange').click();
  await expect(page.getByTestId('layers-titlebar')).toBeVisible();
  await expect(lock).toHaveAttribute('aria-pressed', 'true');
  await lock.click();
  await expect(lock).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByTestId('layers-titlebar')).toBeVisible();
  await expect(page.getByTestId('wiring-panel')).toHaveCount(0);
});

test('the GPIO chip in an arrangement row opens Wiring with that strip selected, and selection carries across tabs', async ({ page }) => {
  await openWiring(page);
  const wireRows = page.locator('[data-wire-row]');
  const id = String(await wireRows.nth(1).getAttribute('data-wire-row'));
  await wireRows.nth(1).locator('.lyr-name').click();
  await page.getByTestId('mode-arrange').click();
  // The strip is still the selected one in Arrange.
  await expect(page.getByTestId(`layer-strip-${id}`)).toHaveAttribute('aria-selected', 'true');

  const other = String(await page.locator('.lyr-scroll [data-testid^="layer-strip-"]').last().getAttribute('data-testid')).replace('layer-strip-', '');
  const chip = page.getByTestId(`layer-pin-${other}`);
  await expect(chip).toHaveAttribute('title', /^GPIO \d+\. Click to see it in Wiring\.$/);
  await chip.click();
  await expect(page.getByTestId('wiring-panel')).toBeVisible();
  await expect(page.getByTestId(`wire-strip-${other}`)).toHaveClass(/is-selected/);
  await expect(page.locator('.lyr-wire-row.is-selected')).toHaveCount(1);
});
