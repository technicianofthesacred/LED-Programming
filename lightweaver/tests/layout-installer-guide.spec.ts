import { test, expect } from '@playwright/test';
import { mkdirSync } from 'node:fs';

const ART = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 500 300">
  <g id="branch" data-name="Branch"><path d="M 100 120 C 180 18 210 220 350 105" fill="none" stroke="white"/></g>
</svg>`;

async function openWithStrips(page: import('@playwright/test').Page, hash: string) {
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.setInputFiles('input[accept=".svg"]', { name: 'branch.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(ART) });
  await expect(page.getByTestId('layout-tab-details')).toBeVisible();
  await page.evaluate(h => { window.location.hash = h; }, hash);
}

test('the installer guide is one short row and the Layers panel stays available', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openWithStrips(page, '#screen=layout&mode=draw&installer=1');
  const guide = page.getByTestId('layout-installer-guide');
  await expect(guide).toContainText('Step 3 of 4');
  await expect(guide).toContainText('Connect strips');
  const box = await guide.boundingBox();
  expect(box!.height).toBeLessThanOrEqual(34);
  // Layers and Wiring stay reachable: the guide never takes over the panel.
  await expect(page.getByTestId('mode-arrange')).toBeVisible();
  await page.getByTestId('mode-arrange').click();
  await expect(page.locator('[data-testid="layers-panel"]').first()).toBeVisible();
  await page.getByTestId('mode-wiring').click();
  await expect(page.getByRole('group', { name: 'GPIO 16' })).toBeVisible();
  await expect(page.getByRole('button', { name: /^One LED more on / })).toBeVisible();
  await expect(guide.getByRole('link', { name: 'Count LEDs' })).toHaveAttribute('href', /screen=discovery&installer=1/);
  mkdirSync('/mnt/project-files/fix-round-1203/', { recursive: true });
  await page.getByTestId('mode-arrange').click();
  await page.screenshot({ path: '/mnt/project-files/fix-round-1203/installer-guide-after.png' });
});

test('closing the guide drops installer=1 from the route and keeps the screen', async ({ page }) => {
  await openWithStrips(page, '#screen=layout&mode=draw&installer=1');
  await page.getByTestId('layout-installer-dismiss').click();
  await expect(page.getByTestId('layout-installer-guide')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.location.hash)).not.toContain('installer=1');
  await expect.poll(() => page.evaluate(() => window.location.hash)).toContain('screen=layout');
});
