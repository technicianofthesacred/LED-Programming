import { test, expect, type Page } from '@playwright/test';
import { PATTERNS_FIXTURES } from './harness/patternsFixtures.mjs';

// Selecting strips on the artwork, the way a drawing tool does it: a modified
// click adds or removes one strip, a dragged box takes the strips inside it,
// and the selection shows as highlighted rows in the panel, in place.

async function openTree(page: Page) {
  const project = (PATTERNS_FIXTURES as Record<string, () => unknown>).tree();
  await page.addInitScript(saved => {
    if (sessionStorage.getItem('lw_seeded')) return;
    sessionStorage.setItem('lw_seeded', '1');
    localStorage.setItem('lw_autosave_v3', JSON.stringify(saved));
  }, project);
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.getByTestId('mode-wiring').click();
  await expect(page.getByTestId('wiring-panel')).toBeVisible();
  await expect(page.locator('[data-strip-hit]').first()).toBeAttached();
}

const selectedRows = (page: Page) => page.locator('.lyr-row.is-selected .lyr-name').allTextContents();

// A point on screen in the middle of each of the first few strips.
const stripPoints = (page: Page, count: number) => page.evaluate(n => [...document.querySelectorAll('[data-strip-hit]')].slice(0, n).map(node => {
  const element = node as SVGGeometryElement;
  const point = element.getPointAtLength(element.getTotalLength() / 2);
  const m = element.getScreenCTM()!;
  return { x: point.x * m.a + point.y * m.c + m.e, y: point.x * m.b + point.y * m.d + m.f };
}), count);

test('Shift-click and Cmd-click add strips on the artwork, and a second Shift-click takes one away', async ({ page }) => {
  await openTree(page);
  const [first, second, third] = await stripPoints(page, 3);
  await page.mouse.click(first.x, first.y);
  await expect.poll(() => selectedRows(page)).toHaveLength(1);
  const [firstName] = await selectedRows(page);

  await page.keyboard.down('Shift');
  await page.mouse.click(second.x, second.y);
  await page.keyboard.up('Shift');
  await expect.poll(() => selectedRows(page)).toHaveLength(2);

  await page.keyboard.down('ControlOrMeta');
  await page.mouse.click(third.x, third.y);
  await page.keyboard.up('ControlOrMeta');
  await expect.poll(() => selectedRows(page)).toHaveLength(3);
  expect(await selectedRows(page)).toContain(firstName);

  await page.keyboard.down('Shift');
  await page.mouse.click(second.x, second.y);
  await page.keyboard.up('Shift');
  await expect.poll(() => selectedRows(page)).toHaveLength(2);
  expect(await selectedRows(page)).toContain(firstName);
});

test('a box dragged on the artwork selects the strips inside it as rows in the panel, with no separate selection box', async ({ page }) => {
  await openTree(page);
  const canvas = await page.evaluate(() => {
    const box = document.querySelector('[data-strip-hit]')!.closest('svg')!.getBoundingClientRect();
    return { x: box.x, y: box.y, width: box.width, height: box.height };
  });
  const total = await page.locator('[data-strip-hit]').count();
  // From empty space at the left edge to just past the middle: the left half.
  await page.mouse.move(canvas.x + 60, canvas.y + 140);
  await page.mouse.down();
  await page.mouse.move(canvas.x + canvas.width / 2 + 40, canvas.y + canvas.height / 2 + 40, { steps: 10 });
  await page.mouse.up();
  await expect.poll(async () => (await selectedRows(page)).length).toBeGreaterThan(1);
  expect((await selectedRows(page)).length).toBeLessThan(total);
  await expect(page.getByTestId('selection-section')).toHaveCount(0);
});
