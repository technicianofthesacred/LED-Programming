import { test, expect } from '@playwright/test';

// Overlays on a comp: a placed swatch adds a picture to the open arrangement,
// stored in the project, listed top first in the Overlays group above the
// layers. The strip patterns keep playing under it (lib/overlays.js).

const saved = (page: any) => page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null'));
const overlaysSaved = async (page: any) => (await saved(page))?.layout?.groupings?.groupings?.[0]?.overlays || [];

async function openArrange(page: any) {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByTestId('layout-primitive-picker').getByRole('button', { name: 'Create line' }).click();
  await expect(page.getByTestId('mode-arrange')).toBeVisible();
  await page.getByTestId('mode-arrange').click();
  await expect(page.getByTestId('layers-panel')).toBeVisible();
}

const ledFills = (page: any) => page.locator('[data-testid^="strip-led-"] circle')
  .evaluateAll((nodes: Element[]) => nodes.map(node => node.getAttribute('fill')));

test('with no overlays the group is one slim line with a hint', async ({ page }) => {
  await openArrange(page);
  const section = page.getByTestId('overlays-section');
  await expect(section).toHaveAttribute('data-count', '0');
  await expect(section).toContainText('Drop a picture swatch on the artwork');
  const box = await section.boundingBox();
  expect(box!.height).toBeLessThan(40);
});

test('a placed swatch adds an overlay that is saved with the arrangement, and its blend, amount and eye are kept', async ({ page }) => {
  await openArrange(page);
  await page.getByTestId('placed-swatch-rings-tide').click();
  await expect(page.getByTestId('overlays-section')).toHaveAttribute('data-count', '1');
  await expect(page.getByTestId('overlay-name-o1')).toHaveText('Tide rings');
  await expect(page.getByTestId('placed-look-frame')).toBeVisible();
  await expect.poll(async () => (await overlaysSaved(page)).map((overlay: any) => [overlay.id, overlay.blend, overlay.amount]))
    .toEqual([['o1', 'cover', 1]]);

  await page.getByTestId('overlay-blend-o1').selectOption('shape');
  await page.getByTestId('overlay-amount-o1').fill('50');
  await expect.poll(async () => (await overlaysSaved(page)).map((overlay: any) => [overlay.blend, overlay.amount]))
    .toEqual([['shape', 0.5]]);

  const withOverlay = await ledFills(page);
  await page.getByTestId('overlay-eye-o1').click();
  await expect.poll(async () => (await overlaysSaved(page))[0]?.hidden).toBe(true);
  await expect(page.getByTestId('placed-look-picture')).toHaveCount(0);
  await expect.poll(() => ledFills(page)).not.toEqual(withOverlay);

  // With it selected, another swatch changes its picture; with none selected a swatch adds one on top.
  await expect(page.getByTestId('overlay-row-o1')).toHaveAttribute('aria-selected', 'true');
  await page.getByTestId('placed-swatch-sweep-ember').click();
  await expect(page.getByTestId('overlays-section')).toHaveAttribute('data-count', '1');
  await expect(page.getByTestId('overlay-name-o1')).toHaveText('Ember sweep');
  await page.getByTestId('overlay-name-o1').click();
  await expect(page.getByTestId('overlay-row-o1')).toHaveAttribute('aria-selected', 'false');
  await page.getByTestId('placed-swatch-rings-moss').click();
  await expect(page.getByTestId('overlays-section')).toHaveAttribute('data-count', '2');
  await expect.poll(async () => (await overlaysSaved(page)).map((overlay: any) => overlay.id)).toEqual(['o2', 'o1']);
});

test('the remove button takes an overlay out of the project', async ({ page }) => {
  await openArrange(page);
  await page.getByTestId('placed-swatch-sweep-moss').click();
  await expect.poll(async () => (await overlaysSaved(page)).length).toBe(1);
  await page.getByTestId('overlay-remove-o1').click();
  await expect(page.getByTestId('overlays-section')).toHaveAttribute('data-count', '0');
  await expect.poll(async () => (await overlaysSaved(page)).length).toBe(0);
});

test('in Patterns a comp with an overlay shows the stacked mark, the top picture, "name + overlay" and the card note', async ({ page }) => {
  await openArrange(page);
  await page.getByTestId('placed-swatch-rings-ember').click();
  await expect.poll(async () => (await overlaysSaved(page)).length).toBe(1);
  // A layer with its own pattern makes the arrangement a comp worth showing.
  await page.evaluate(() => {
    const project = JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null');
    const grouping = project.layout.groupings.groupings[0];
    grouping.name = 'Whole tree';
    grouping.layers = [{ id: 'l1', name: 'All', mirrorOf: null, look: { swatchId: 'ocean' }, children: project.layout.strips.map((strip: any) => ({ stripId: strip.id })) }];
    localStorage.setItem('lw_autosave_v3', JSON.stringify(project));
  });
  await page.goto('/#screen=pattern', { waitUntil: 'domcontentloaded' });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('tab', { name: /Project stacks/ }).click();
  const chip = page.getByTestId('comp-chip');
  await expect(chip).toHaveCount(1);
  await expect(chip).toHaveAttribute('data-overlays', '1');
  await expect(chip.getByTestId('comp-overlay-mark')).toBeVisible();
  await expect(chip).toContainText('Whole tree + Ember rings');
  await expect(chip.getByTestId('comp-overlay-note')).toHaveText('Overlays play in Studio and Live. Saving them to the card comes next.');
});
