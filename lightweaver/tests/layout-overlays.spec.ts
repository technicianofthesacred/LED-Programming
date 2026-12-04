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

  // Its settings are in the Pattern panel while it is selected; the row only shows them.
  await page.getByTestId('overlay-blend-shape').click();
  await page.getByTestId('overlay-amount').fill('50');
  await expect.poll(async () => (await overlaysSaved(page)).map((overlay: any) => [overlay.blend, overlay.amount]))
    .toEqual([['shape', 0.5]]);
  await expect(page.getByTestId('overlay-amount-o1')).toHaveText('50%');
  await expect(page.getByTestId('overlay-amount-value')).toHaveText('50%');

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
  // A click on the empty list below the rows lets go of it, as it does for a layer.
  await page.locator('[data-layer-tail]').click();
  await expect(page.getByTestId('overlay-row-o1')).toHaveAttribute('aria-selected', 'false');
  await page.getByTestId('placed-swatch-rings-moss').click();
  await expect(page.getByTestId('overlays-section')).toHaveAttribute('data-count', '2');
  await expect.poll(async () => (await overlaysSaved(page)).map((overlay: any) => overlay.id)).toEqual(['o2', 'o1']);
});

test('Delete on a selected overlay row, Remove, or the bin takes an overlay out of the project', async ({ page }) => {
  await openArrange(page);
  await page.getByTestId('placed-swatch-sweep-moss').click();
  await expect.poll(async () => (await overlaysSaved(page)).length).toBe(1);
  await page.getByTestId('overlay-row-o1').press('Delete');
  await expect(page.getByTestId('overlays-section')).toHaveAttribute('data-count', '0');
  await expect.poll(async () => (await overlaysSaved(page)).length).toBe(0);

  await page.getByTestId('placed-swatch-sweep-moss').click();
  await expect.poll(async () => (await overlaysSaved(page)).length).toBe(1);
  await expect(page.getByTestId('layer-delete')).toBeEnabled();
  await page.getByTestId('layer-delete').click();
  await expect.poll(async () => (await overlaysSaved(page)).length).toBe(0);

  await page.getByTestId('placed-swatch-rings-moss').click();
  await expect.poll(async () => (await overlaysSaved(page)).length).toBe(1);
  await page.getByTestId('placed-off').click();
  await expect.poll(async () => (await overlaysSaved(page)).length).toBe(0);
});

test('an overlay row reads like a layer row and has no controls but its eye; dragging it onto another reorders', async ({ page }) => {
  await twoLayers(page);
  await page.getByTestId('placed-swatch-rings-tide').click();
  await page.locator('[data-layer-tail]').click();
  await page.getByTestId('placed-swatch-sweep-ember').click();
  await expect.poll(async () => (await overlaysSaved(page)).map((overlay: any) => overlay.id)).toEqual(['o2', 'o1']);
  const row = page.getByTestId('overlay-row-o1');
  await expect(row).toHaveClass(/lyr-row/);
  await expect(row.locator('input, select')).toHaveCount(0);
  await expect(row.locator('button')).toHaveCount(1); // the eye
  await expect(row.getByTestId('overlay-name-o1')).toHaveText('Tide rings');
  await expect(row.getByTestId('overlay-amount-o1')).toHaveText('100%');
  const layer = await page.getByTestId('layer-row-l1').boundingBox();
  const own = await row.boundingBox();
  expect(Math.round(own!.height)).toBe(Math.round(layer!.height));

  await dragTo(page, row.getByTestId('overlay-name-o1'), page.getByTestId('overlay-row-o2'));
  await expect.poll(async () => (await overlaysSaved(page)).map((overlay: any) => overlay.id)).toEqual(['o1', 'o2']);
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
  await expect(chip.getByTestId('comp-overlay-note')).toHaveText('Saved to the card as a 20 second recording.');
});

// ---- overlays on some layers

const PIECE = [
  { name: 'Left inner', d: 'M 100 200 L 200 200' },
  { name: 'Left tip', d: 'M 200 200 L 260 150' },
  { name: 'Right inner', d: 'M 500 200 L 400 200' },
  { name: 'Right tip', d: 'M 400 200 L 340 150' },
];

// Four strips in two layers, Left (l1) and Right (l2), each with its own pattern.
async function twoLayers(page: any) {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByTestId('layout-primitive-picker').getByRole('button', { name: 'Create line' }).click();
  await expect(page.locator('.la-strip-row')).toHaveCount(1);
  for (let index = 1; index < PIECE.length; index += 1) {
    await page.locator('.la-strip-item.is-editing .la-strip-menu > summary').click();
    await page.locator('.la-strip-item.is-editing .la-strip-menu-popover').getByRole('button', { name: 'Duplicate strip' }).click();
    await expect(page.locator('.la-strip-row')).toHaveCount(index + 1);
  }
  await expect.poll(async () => (await saved(page))?.layout?.strips?.length).toBe(PIECE.length);
  const ids: string[] = await page.evaluate((defs: typeof PIECE) => {
    const project = JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null');
    project.layout.strips = project.layout.strips.map((strip: any, index: number) => {
      const { pixels, ...rest } = strip;
      return { ...rest, name: defs[index].name, pathData: defs[index].d, x: 0, y: 0, reversed: false, sourceLayerId: null, sourcePathId: null };
    });
    const ids = project.layout.strips.map((strip: any) => strip.id);
    project.layout.symmetryOfferDismissed = true;
    project.layout.groupings = { version: 3, activeId: 'g1', swatches: {}, groupings: [{ id: 'g1', name: 'Wings', seeded: true, stripLooks: {}, layers: [
      { id: 'l1', name: 'Left', mirrorOf: null, look: { swatchId: 'ocean' }, children: [{ stripId: ids[0] }, { stripId: ids[1] }] },
      { id: 'l2', name: 'Right', mirrorOf: null, look: { swatchId: 'fire' }, children: [{ stripId: ids[2] }, { stripId: ids[3] }] },
    ] }] };
    localStorage.setItem('lw_autosave_v3', JSON.stringify(project));
    return ids;
  }, PIECE);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('mode-arrange')).toBeVisible();
  await page.getByTestId('mode-arrange').click();
  await expect(page.getByTestId('layers-panel')).toBeVisible();
  await expect(page.locator('[data-layer-ref="layer:l2"]')).toBeVisible();
  return ids;
}

const fillsOf = (page: any, stripIds: string[]) => page.locator(stripIds.map(id => `[data-testid^="strip-led-${id}-"] circle`).join(', '))
  .evaluateAll((nodes: Element[]) => nodes.map(node => node.getAttribute('fill')));

async function dragTo(page: any, from: any, to: any, { alt = false } = {}) {
  const a = await from.boundingBox();
  const b = await to.boundingBox();
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + a.width / 2 + 12, a.y + a.height / 2 + 12, { steps: 3 });
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 });
  if (alt) await page.keyboard.down('Alt');
  await page.mouse.up();
  if (alt) await page.keyboard.up('Alt');
}

test('a picture swatch dropped on a layer plays on that layer only; the other layer keeps its pattern', async ({ page }) => {
  const ids = await twoLayers(page);
  await dragTo(page, page.getByTestId('placed-swatch-sweep-ember'), page.locator('[data-layer-ref="layer:l1"]'));
  await expect.poll(async () => (await overlaysSaved(page)).map((overlay: any) => [overlay.targets, overlay.blend, overlay.amount]))
    .toEqual([[['layer:l1'], 'cover', 1]]);
  // It sits under Left, not in the pinned group.
  await expect(page.locator('[data-testid="overlay-row-o1"][data-on="layer:l1"]')).toBeVisible();
  await expect(page.getByTestId('overlays-section')).toHaveAttribute('data-everything', '0');
  // It is Left's first child, and its columns line up with Left's strips.
  const child = page.locator('[data-testid="overlay-row-o1"][data-on="layer:l1"]');
  const firstStrip = page.getByTestId(`layer-strip-${ids[0]}`);
  expect((await child.boundingBox())!.y).toBeLessThan((await firstStrip.boundingBox())!.y);
  expect(Math.round((await child.boundingBox())!.height)).toBe(Math.round((await firstStrip.boundingBox())!.height));
  for (const [mine, theirs] of [['.lyr-name', '.lyr-name'], ['.lyr-pixels', '.lyr-pixels'], ['.lyr-fx', '.lyr-fx'], ['.lyr-eye', '.lyr-eye']]) {
    const x = (await child.locator(mine).boundingBox())!.x;
    expect(Math.abs(x - (await firstStrip.locator(theirs).boundingBox())!.x), mine).toBeLessThan(1);
  }
  // Its frame is fitted to Left's strips.
  const frame = (await overlaysSaved(page))[0].picture.frame;
  expect(frame.x).toBeLessThan(300);

  const shown = { left: await fillsOf(page, ids.slice(0, 2)), right: await fillsOf(page, ids.slice(2)) };
  await page.locator('[data-testid="overlay-row-o1"][data-on="layer:l1"]').getByTestId('overlay-eye-o1').click();
  await expect.poll(async () => (await overlaysSaved(page))[0]?.hidden).toBe(true);
  await expect.poll(() => fillsOf(page, ids.slice(0, 2)), { message: 'Left changes with the overlay' }).not.toEqual(shown.left);
  expect(await fillsOf(page, ids.slice(2)), 'Right keeps its own pattern').toEqual(shown.right);
});

test('the On checklist moves an overlay onto two layers and back onto everything; dragging a row moves it too', async ({ page }) => {
  await twoLayers(page);
  await page.getByTestId('placed-swatch-rings-tide').click();
  await expect.poll(async () => (await overlaysSaved(page)).length).toBe(1);
  const pinned = page.getByTestId('overlays-section');
  await expect(pinned).toHaveAttribute('data-everything', '1');
  const on = page.getByTestId('overlay-on');
  await expect(on).toContainText('Everything');
  await on.click();
  await page.getByTestId('overlay-on-layer:l1').click();
  await expect.poll(async () => (await overlaysSaved(page))[0].targets).toEqual(['layer:l1']);
  // The checklist is in the Pattern panel, so it stays open while rows move.
  await page.getByTestId('overlay-on-layer:l2').click();
  await expect.poll(async () => (await overlaysSaved(page))[0].targets).toEqual(['layer:l1', 'layer:l2']);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('overlay-on-menu')).toHaveCount(0);
  await expect(on).toContainText('2 layers');
  const underLeft = page.locator('[data-testid="overlay-row-o1"][data-on="layer:l1"]');
  const underRight = page.locator('[data-testid="overlay-row-o1"][data-on="layer:l2"]');
  await expect(underLeft).toBeVisible();
  await expect(underRight).toBeVisible();
  await expect(underLeft.getByTestId('overlay-shared-o1')).toHaveAttribute('title', 'Also on Right');
  // Either row is the same overlay.
  await underRight.click();
  await expect(underLeft).toHaveAttribute('aria-selected', 'true');
  await page.getByTestId('overlay-blend-shape').click();
  await expect(underLeft).toHaveAttribute('data-blend', 'shape');
  await on.click();
  await page.getByTestId('overlay-on-everything').click();
  await expect.poll(async () => (await overlaysSaved(page))[0].targets).toBeUndefined();
  await expect(pinned).toHaveAttribute('data-everything', '1');
  await page.keyboard.press('Escape');

  // Drag the row from the pinned group onto Right, then back.
  await dragTo(page, pinned.getByTestId('overlay-name-o1'), page.locator('[data-layer-ref="layer:l2"]'));
  await expect.poll(async () => (await overlaysSaved(page))[0].targets).toEqual(['layer:l2']);
  await dragTo(page, underRight.getByTestId('overlay-name-o1'), page.getByTestId('overlays-section').locator('.ovl-empty'));
  await expect.poll(async () => (await overlaysSaved(page))[0].targets).toBeUndefined();
});

// A quick drag: the first move leaves the swatch onto a spot that is no swatch
// at all, before the lift has started, and the next jumps to the target. A
// drag that only worked while the pointer happened to cross other swatches on
// its way (the bug PR 653's panel changes exposed) fails here.
async function quickDragTo(page: any, from: any, to: any, { alt = false } = {}) {
  const a = await from.boundingBox();
  const b = await to.boundingBox();
  const off = { x: a.x + a.width / 2, y: a.y - 10 };
  const offIsSwatch = await page.evaluate(({ x, y }: any) => Boolean(document.elementFromPoint(x, y)?.closest('.ptn-swatch, [data-testid^="placed-swatch-"]')), off);
  expect(offIsSwatch, 'the first move lands off every swatch').toBe(false);
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(off.x, off.y);
  // One jump to the target, so no move on the way can fall on another swatch.
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  if (alt) await page.keyboard.down('Alt');
  await page.mouse.up();
  if (alt) await page.keyboard.up('Alt');
}

test('a quick drag from a picture swatch lands on a layer, a strip row or the LEDs, wherever the pointer goes on the way', async ({ page }) => {
  const ids = await twoLayers(page);
  const targets = async () => (await overlaysSaved(page)).map((overlay: any) => overlay.targets ?? 'everything');
  await quickDragTo(page, page.getByTestId('placed-swatch-sweep-moss'), page.locator('[data-layer-ref="layer:l2"]'));
  await expect.poll(targets).toEqual([['layer:l2']]);
  await quickDragTo(page, page.getByTestId('placed-swatch-rings-tide'), page.getByTestId(`layer-strip-${ids[3]}`));
  await expect.poll(targets).toEqual([[`strip:${ids[3]}`], ['layer:l2']]);
  const led = page.locator(`[data-testid^="strip-led-${ids[0]}-"] circle`).nth(3);
  await quickDragTo(page, page.getByTestId('placed-swatch-sweep-ember'), led);
  await expect.poll(targets).toEqual([[`strip:${ids[0]}`], [`strip:${ids[3]}`], ['layer:l2']]);
});

test('a click with a layer selected plays there; an overlay row dragged onto a layer moves there, and with Alt it plays there too', async ({ page }) => {
  await twoLayers(page);
  await page.locator('[data-layer-ref="layer:l1"]').click();
  await page.getByTestId('placed-swatch-rings-ember').click();
  await expect.poll(async () => (await overlaysSaved(page)).map((overlay: any) => overlay.targets)).toEqual([['layer:l1']]);
  const underLeft = page.locator('[data-testid="overlay-row-o1"][data-on="layer:l1"]');
  await dragTo(page, underLeft.getByTestId('overlay-name-o1'), page.locator('[data-layer-ref="layer:l2"]'));
  await expect.poll(async () => (await overlaysSaved(page))[0].targets).toEqual(['layer:l2']);
  const underRight = page.locator('[data-testid="overlay-row-o1"][data-on="layer:l2"]');
  await dragTo(page, underRight.getByTestId('overlay-name-o1'), page.locator('[data-layer-ref="layer:l1"]'), { alt: true });
  await expect.poll(async () => (await overlaysSaved(page))[0].targets).toEqual(['layer:l2', 'layer:l1']);
  // A row is still renamed by a double-click on its name.
  await page.locator('[data-testid="overlay-row-o1"][data-on="layer:l1"]').getByTestId('overlay-name-o1').dblclick();
  await expect(page.locator('[data-testid="overlay-row-o1"][data-on="layer:l1"] input')).toHaveCount(1);
});

test('deleting the last layer an overlay plays on deletes the overlay', async ({ page }) => {
  await twoLayers(page);
  await dragTo(page, page.getByTestId('placed-swatch-sweep-moss'), page.locator('[data-layer-ref="layer:l2"]'));
  await expect.poll(async () => (await overlaysSaved(page)).map((overlay: any) => overlay.targets)).toEqual([['layer:l2']]);
  await page.locator('[data-layer-ref="layer:l2"]').click();
  await page.locator('[data-layer-ref="layer:l2"]').press('Delete');
  await expect.poll(async () => (await saved(page))?.layout?.groupings?.groupings?.[0]?.layers?.length).toBe(1);
  await expect.poll(async () => (await overlaysSaved(page)).length).toBe(0);
  await expect(page.getByTestId('overlays-section')).toHaveAttribute('data-count', '0');
});

// ---- effects on an overlay

// How many LEDs are lit, over a few frames. A dark LED is drawn in the resting
// colour, so a trail behind a sweep leaves more lit LEDs.
async function litLeds(page: any, frames = 10) {
  let lit = 0;
  for (let i = 0; i < frames; i += 1) {
    lit += await page.locator('[data-testid^="strip-led-"] circle').evaluateAll((nodes: Element[]) => nodes.filter(node => {
      const match = /^rgb\((\d+)[ ,]+(\d+)[ ,]+(\d+)/.exec(node.getAttribute('fill') || '');
      return Boolean(match) && Math.max(Number(match![1]), Number(match![2]), Number(match![3])) >= 24;
    }).length);
    await page.waitForTimeout(120);
  }
  return lit / frames;
}

test('Effects: a fold under the overlay settings; Trails smear the picture over time, and the values are kept', async ({ page }) => {
  await openArrange(page);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.getByTestId('placed-swatch-sweep-ember').click();
  await expect.poll(async () => (await overlaysSaved(page)).length).toBe(1);

  const fold = page.getByTestId('overlay-effects-fold');
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  await expect(fold).toHaveText(/^.?Effects$/);
  await expect(page.getByTestId('overlay-fx-trails')).toHaveCount(0);
  await fold.click();
  await expect(fold).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByTestId('overlay-fx-trails-value')).toHaveText('0 s');
  await expect(page.getByTestId('overlay-fx-speed-value')).toHaveText('100%');

  const plain = await litLeds(page);
  await page.getByTestId('overlay-fx-trails').fill('150');
  await expect(page.getByTestId('overlay-fx-trails-value')).toHaveText('1.5 s');
  await page.getByTestId('overlay-fx-speed').fill('40');
  await expect(fold).toContainText('Trails 1.5 s, Speed 40%');
  await expect.poll(async () => (await overlaysSaved(page))[0]?.effects).toEqual({ slow: 0.4, trails: 1.5 });
  await page.waitForTimeout(1500);
  const trailed = await litLeds(page);
  expect(trailed).toBeGreaterThan(plain + 2);

  // The row is still a layer row: its eye is its only control.
  const row = page.getByTestId('overlay-row-o1');
  await expect(row.locator('input, select')).toHaveCount(0);
  await expect(row.locator('button')).toHaveCount(1);

  // After a reload the effects are in the project and the fold is still open.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('layers-panel')).toBeVisible();
  await page.getByTestId('overlay-row-o1').click();
  await expect(page.getByTestId('overlay-effects-fold')).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByTestId('overlay-fx-trails')).toHaveValue('150');
  await expect(page.getByTestId('overlay-fx-speed-value')).toHaveText('40%');
  expect((await overlaysSaved(page))[0]?.effects).toEqual({ slow: 0.4, trails: 1.5 });
});
