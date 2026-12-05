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
  // The strip exists once the side switch does. Which panel Layout opens on
  // differs between owners (Wiring or Arrange) and the legacy test server (the
  // older inspector), so this waits on the switch, not on either panel.
  await expect(page.getByTestId('mode-arrange')).toBeVisible();
  await page.getByTestId('mode-arrange').click();
  await expect(page.getByTestId('layers-panel')).toBeVisible();
}

// A tab's accessible name also carries its X, so tabs are found by their visible name.
const tab = (page: any, name: string) => page.getByTestId('arrangement-tabs').locator('[role="tab"]')
  .filter({ has: page.locator('.arr-tab-name').getByText(name, { exact: true }) });

async function addArrangement(page: any, name: string) {
  // A new arrangement takes the next free number as its name; a double-click on its tab renames it.
  await page.getByTestId('grouping-add').click();
  const made = page.getByTestId('arrangement-tabs').locator('[role="tab"][aria-selected="true"]');
  await expect(made.locator('.arr-tab-name')).toHaveText(/^\d+$/);
  await made.locator('.arr-tab-name').dblclick();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type(name);
  await page.keyboard.press('Enter');
  await expect(tab(page, name)).toHaveAttribute('aria-selected', 'true');
}

// The overlay pictures live in the Overlays tab of the Pattern panel.
const overlaysTab = async (page: any) => {
  await page.getByTestId('pattern-tab-overlays').click();
  await expect(page.getByTestId('pattern-placed')).toBeVisible();
};

test('arrangement tabs always fit: no sideways scroll, the open tab stays visible, the rest sit in a menu', async ({ page }) => {
  await openArrange(page, 280);
  // The row is all tabs but the plus, so it takes more of them before any go to the menu.
  for (const name of ['Mirrored halves', 'Rings', 'Roots only', 'Halves', 'Quarters', 'Trunk', 'Tips', 'Party']) await addArrangement(page, name);

  const tabs = page.getByTestId('arrangement-tabs');
  const fit = await tabs.evaluate((element: HTMLElement) => ({ scroll: element.scrollWidth, client: element.clientWidth }));
  expect(fit.scroll).toBeLessThanOrEqual(fit.client);
  await expect(tab(page, 'Party')).toBeVisible();

  await page.getByTestId('grouping-overflow').click();
  const hidden = page.getByTestId('grouping-overflow-list');
  const moved = (await hidden.locator('[role="menuitem"]').first().innerText()).trim();
  await hidden.getByText(moved, { exact: true }).click();
  await expect(tab(page, moved)).toHaveAttribute('aria-selected', 'true');
  const after = await tabs.evaluate((element: HTMLElement) => ({ scroll: element.scrollWidth, client: element.clientWidth }));
  expect(after.scroll).toBeLessThanOrEqual(after.client);
});

test('tabs carry no X; Delete in the arrangement menu asks first, and the last arrangement cannot go', async ({ page }) => {
  await openArrange(page);
  await addArrangement(page, 'Second');
  await expect(page.locator('[data-testid^="grouping-close-"]')).toHaveCount(0);

  page.once('dialog', dialog => dialog.dismiss());
  await page.getByTestId('grouping-menu').click();
  await page.getByTestId('grouping-remove').click();
  await expect(tab(page, 'Second')).toBeVisible();

  page.once('dialog', dialog => dialog.accept());
  await page.getByTestId('grouping-menu').click();
  await page.getByTestId('grouping-remove').click();
  await expect(tab(page, 'Second')).toHaveCount(0);

  await page.getByTestId('grouping-menu').click();
  await expect(page.getByTestId('grouping-remove')).toHaveAttribute('aria-disabled', 'true');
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

test('the Pattern panel has no sliders; a double-click on a layer opens the options box with the gradient, a copy and the original', async ({ page }) => {
  await openArrange(page);
  await expect(page.getByTestId('pattern-panel').locator('input[type="range"]')).toHaveCount(0);
  await page.locator('.lyr-scroll [data-testid^="layer-strip-"]').first().click();
  await page.getByTestId('layer-new').click();
  const row = page.locator('.lyr-scroll [data-testid^="layer-row-"]').first();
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
  await expect(page.getByTestId('lopt-pattern')).toHaveValue('plasma');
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
  await expect(page.getByTestId('mode-wiring')).toHaveAttribute('aria-selected', 'true');
  const headers = page.locator('[data-wire-pin-head]');
  await expect(headers).toHaveCount(4);
  const ids = await headers.evaluateAll((items: HTMLElement[]) => items.map(item => item.getAttribute('data-testid')));
  expect(new Set(ids).size).toBe(4);
  await expect(page.getByTestId('artwork-create-all-strips')).toBeHidden();
});

test('Wiring marks the picked strip with white chips, a blue first pixel and a red last pixel, and "On the lights" waits for a card', async ({ page }) => {
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.setInputFiles('input[accept=".svg"]', {
    name: 'four-layers.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(FOUR_LAYER_ARTWORK),
  });
  await expect(page.getByTestId('mode-wiring')).toHaveAttribute('aria-selected', 'true');

  const first = page.locator('[data-wire-row]').first();
  const stripId = await first.getAttribute('data-wire-row');
  await first.locator('.lyr-name').click();
  const chips = page.locator(`[data-strip-chips="${stripId}"] > g[data-marker]`);
  await expect(chips.first()).toHaveAttribute('data-marker', 'blue');
  await expect(chips.last()).toHaveAttribute('data-marker', 'red');
  const count = await chips.count();
  expect(count).toBeGreaterThan(2);
  await expect(chips.nth(Math.floor(count / 2))).toHaveAttribute('data-marker', 'white');

  // No card is connected: the Live key is there, not pressed and marked unavailable, and says why
  // when it is clicked (it stays clickable so the reason shows as text, not only as a tooltip).
  const live = page.getByTestId('wire-live');
  await expect(live).toBeVisible();
  await expect(live).toHaveAttribute('aria-pressed', 'false');
  await expect(live).toHaveAttribute('aria-disabled', 'true');
  await live.click({ force: true }); // marked unavailable, not disabled: the click is what shows the reason
  await expect(live).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByTestId('wire-live-lights-state')).toHaveText('Connect the card to see this on the strips.');
});

test('a playlist entry names its arrangement, and that arrangement tab counts it', async ({ page }) => {
  await openArrange(page);
  await addArrangement(page, 'Second');
  const firstName = await page.getByTestId('arrangement-tabs').locator('[role="tab"] .arr-tab-name').first().innerText();

  await page.evaluate(() => { window.location.hash = '#screen=playlist'; });
  const tile = page.locator('.pl-pattern-tile:not(.is-added)').first();
  await expect(tile).toBeVisible();
  const label = await tile.locator('.pl-chip-nm').innerText();
  await tile.click();

  // The new entry remembers the arrangement that was open.
  const row = page.locator('.pl-row').filter({ hasText: label });
  const picker = row.locator('select[data-testid^="playlist-arrangement-"]');
  await expect(picker).toBeVisible();
  await expect(picker.locator('option:checked')).toHaveText('Second');

  await picker.selectOption({ label: firstName });
  await expect(picker.locator('option:checked')).toHaveText(firstName);

  await page.evaluate(() => { window.location.hash = '#screen=layout'; });
  await expect(page.getByTestId('layers-panel')).toBeVisible();
  const counted = tab(page, firstName).locator('[data-testid^="grouping-uses-"]');
  await expect(counted).toHaveText('▸1');
  await expect(counted).toHaveAttribute('title', 'Used by 1 playlist entry');
  await expect(tab(page, 'Second').locator('[data-testid^="grouping-uses-"]')).toHaveCount(0);
});

test('Kaleidoscope: two selected layers become groups of one tag reading "Mirror"; the tag menu sets 4 sides and the parts meter follows', async ({ page }) => {
  const rows = await arrangeFourLayers(page);
  const parts = page.getByTestId('layers-parts');
  await rows.nth(0).click();
  await rows.nth(1).click({ modifiers: ['Shift'] });
  await page.getByTestId('layer-kaleidoscope').click();

  const tags = page.locator('[data-testid^="layer-kaleidoscope-"]');
  await expect(tags).toHaveCount(1);
  await expect(tags).toHaveText('Mirror');
  // The two layers are now its groups, each marked with its divisor.
  await expect(page.locator('[data-testid^="layer-kal-group-"]')).toHaveCount(2);
  await expect(page.locator('[data-testid^="layer-kal-group-"]').first()).toHaveText('÷2');
  const before = await parts.innerText();

  await tags.click();
  const menu = page.getByTestId('kaleidoscope-menu');
  await expect(menu).toBeVisible();
  await expect(menu.getByTestId('kaleidoscope-sides-2')).toHaveAttribute('aria-current', 'true');
  await menu.getByTestId('kaleidoscope-sides-4').click();
  await expect(menu).toHaveCount(0);
  await expect(tags).toHaveText('4 sides');
  await expect(page.locator('[data-testid^="layer-kal-group-"]').first()).toHaveText('÷4');
  expect(await parts.innerText()).not.toBe(before);

  // The footer button on the selected Kaleidoscope removes the effect; its layers stay.
  await page.locator('[data-testid^="layer-row-"]').filter({ has: page.locator('[data-testid^="layer-kaleidoscope-"]') }).locator('.lyr-layer-name').click();
  await page.getByTestId('layer-kaleidoscope').click();
  await expect(tags).toHaveCount(0);
});

test('Kaleidoscope with nothing selected adds an empty one at the root', async ({ page }) => {
  const rows = await arrangeFourLayers(page);
  await page.locator('.lyr-scroll').click({ position: { x: 4, y: 4 } });
  await page.getByTestId('layer-kaleidoscope').click();
  await expect(rows).toHaveCount(5);
  const tags = page.locator('[data-testid^="layer-kaleidoscope-"]');
  await expect(tags).toHaveCount(1);
  await expect(tags).toHaveText('Mirror');
});

// A finger cannot drag a row the way a mouse does: the browser would scroll. So it presses and
// holds. These tests drive that with synthetic touch pointer events on the row, which holds the
// pointer capture and so hears the moves and the release.
async function touchEvent(page: any, testId: string, type: 'pointerdown' | 'pointermove' | 'pointerup', point: { dx?: number; y: number }) {
  await page.evaluate(({ testId: id, type: kind, point: where }: any) => {
    const target = document.querySelector(`[data-testid="${id}"]`) as HTMLElement;
    const box = target.getBoundingClientRect();
    const x = box.left + (where.dx ?? 40);
    target.dispatchEvent(new PointerEvent(kind, {
      pointerType: 'touch', isPrimary: true, bubbles: true, cancelable: true, pointerId: 41,
      button: kind === 'pointermove' ? -1 : 0, buttons: kind === 'pointerup' ? 0 : 1, clientX: x, clientY: where.y,
    }));
  }, { testId, type, point });
}
async function arrangeFourLayers(page: any) {
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.setInputFiles('input[accept=".svg"]', {
    name: 'four-layers.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(FOUR_LAYER_ARTWORK),
  });
  await expect(page.getByTestId('mode-wiring')).toHaveAttribute('aria-selected', 'true');
  await page.getByTestId('mode-arrange').click();
  await expect(page.getByTestId('layers-panel')).toBeVisible();
  const rows = page.locator('.lyr-scroll [data-testid^="layer-row-"]');
  await expect(rows).toHaveCount(4);
  return rows;
}

test.describe('a finger picks rows up by holding', () => {
  // Tall enough that the rows being dragged sit clear of the bottom edge, where a held drag scrolls the list.
  test.use({ hasTouch: true, viewport: { width: 1280, height: 900 } });

  test('holding a layer row and dragging above the first reorders; a quick swipe does not', async ({ page }) => {
    const rows = await arrangeFourLayers(page);
    const names = () => page.locator('.lyr-scroll [data-testid^="layer-row-"] .lyr-layer-name').allInnerTexts();
    const before = await names();
    const second = await rows.nth(1).getAttribute('data-testid');
    const boxes = await rows.evaluateAll((items: HTMLElement[]) => items.map(item => { const r = item.getBoundingClientRect(); return { top: r.top, height: r.height }; }));
    const startY = boxes[1].top + boxes[1].height / 2;

    // A quick move is a scroll: nothing is picked up and nothing moves.
    await touchEvent(page, second!, 'pointerdown', { y: startY });
    for (const step of [1, 2, 3]) await touchEvent(page, second!, 'pointermove', { y: startY - 30 * step });
    await touchEvent(page, second!, 'pointerup', { y: startY - 90 });
    expect(await names()).toEqual(before);

    // Held for longer than 350ms, then moved to the top edge of the first row.
    await touchEvent(page, second!, 'pointerdown', { y: startY });
    await page.waitForTimeout(450);
    await expect(rows.nth(1)).toHaveAttribute('data-held', 'true');
    const targetY = boxes[0].top + 3;
    for (let step = 1; step <= 6; step += 1) {
      await touchEvent(page, second!, 'pointermove', { y: startY + ((targetY - startY) * step) / 6 });
    }
    await touchEvent(page, second!, 'pointerup', { y: targetY });
    await expect.poll(async () => (await names())[0]).toBe(before[1]);
  });

  test('holding a layer row and lifting without moving opens its menu', async ({ page }) => {
    const rows = await arrangeFourLayers(page);
    const first = await rows.nth(0).getAttribute('data-testid');
    const box = await rows.nth(0).boundingBox();
    const y = box!.y + box!.height / 2;
    await touchEvent(page, first!, 'pointerdown', { y });
    await page.waitForTimeout(450);
    await touchEvent(page, first!, 'pointerup', { y });
    await expect(page.getByTestId('layer-menu')).toBeVisible();
  });
});

test('a new rings starter lands inside what the canvas shows, as three strips', async ({ page }) => {
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });

  await page.getByTestId('layout-add-strip').click();
  const picker = page.getByTestId('layout-primitive-picker');
  await picker.getByRole('button', { name: 'Rings', exact: true }).click();
  await picker.getByRole('button', { name: 'Create rings' }).click();

  const paths = page.locator('path[data-strip-path]');
  await expect(paths).toHaveCount(3);
  const fit = await page.evaluate(() => {
    const list = Array.from(document.querySelectorAll('path[data-strip-path]'));
    const canvas = list[0].ownerSVGElement!.getBoundingClientRect();
    return list.map(element => {
      const box = element.getBoundingClientRect();
      return {
        left: box.left - canvas.left,
        top: box.top - canvas.top,
        right: canvas.right - box.right,
        bottom: canvas.bottom - box.bottom,
      };
    });
  });
  for (const edge of fit) {
    expect(edge.left).toBeGreaterThanOrEqual(0);
    expect(edge.top).toBeGreaterThanOrEqual(0);
    expect(edge.right).toBeGreaterThanOrEqual(0);
    expect(edge.bottom).toBeGreaterThanOrEqual(0);
  }
});

// The placed look is a movable frame over the artwork, turned on from its own
// swatches in the Overlays tab of the Pattern panel.
test('a placed swatch puts the frame on the artwork and the status line in the panel, and a second click takes both away', async ({ page }) => {
  await openArrange(page);
  await overlaysTab(page);
  const swatch = page.getByTestId('placed-swatch-sweep-ember');
  await expect(swatch).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByTestId('placed-look-frame')).toHaveCount(0);
  await expect(page.getByTestId('placed-status')).toHaveCount(0);

  await swatch.click();
  await expect(swatch).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('placed-look-frame')).toBeVisible();
  await expect(page.getByTestId('placed-status')).toBeVisible();
  // The new strip is selected, so the overlay plays on it: its row is listed under the strip.
  await expect(page.locator('[data-testid="overlay-row-o1"][data-on^="strip:"]')).toBeVisible();
  await expect(page.getByTestId('placed-look-picture')).toHaveAttribute('data-mode', 'sweep');

  await swatch.click();
  await expect(swatch).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByTestId('placed-look-frame')).toHaveCount(0);
  await expect(page.getByTestId('placed-status')).toHaveCount(0);

  await swatch.click();
  await page.getByTestId('placed-off').click();
  await expect(page.getByTestId('placed-look-frame')).toHaveCount(0);
});

test('with a placed look on, another swatch changes only its mode and colours and keeps the frame', async ({ page }) => {
  await openArrange(page);
  await overlaysTab(page);
  await page.getByTestId('placed-swatch-sweep-ember').click();
  const frame = page.getByTestId('placed-look-frame');
  await expect(frame).toBeVisible();
  const before = await frame.evaluate((element: Element) => ({
    x: element.getAttribute('data-x'), y: element.getAttribute('data-y'),
    halfWidth: element.getAttribute('data-half-width'), halfHeight: element.getAttribute('data-half-height'),
  }));

  await page.getByTestId('placed-swatch-rings-tide').click();
  await expect(page.getByTestId('placed-look-picture')).toHaveAttribute('data-mode', 'rings');
  await expect(page.getByTestId('placed-swatch-rings-tide')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('placed-swatch-sweep-ember')).toHaveAttribute('aria-pressed', 'false');
  await expect(frame).toHaveAttribute('data-x', before.x!);
  await expect(frame).toHaveAttribute('data-y', before.y!);
  await expect(frame).toHaveAttribute('data-half-width', before.halfWidth!);
  await expect(frame).toHaveAttribute('data-half-height', before.halfHeight!);
});

test('Options... opens Overlay options over the side panel with the whole control, and Done closes it', async ({ page }) => {
  await openArrange(page);
  await overlaysTab(page);
  await page.getByTestId('placed-swatch-rings-moss').click();
  await expect(page.getByTestId('placed-edit')).toHaveText('Options...');
  await page.getByTestId('placed-edit').click();
  const dialog = page.getByTestId('overlay-options-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAttribute('data-placement', 'side');
  await expect(dialog.getByTestId('overlay-opt-name')).toBeFocused();
  await expect(dialog.getByTestId('overlay-opt-width')).toBeVisible();
  await expect(dialog.getByTestId('overlay-opt-speed')).toBeVisible();

  await dialog.getByTestId('overlay-opt-done').click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId('placed-edit')).toBeFocused();
});

// A strip's settings live in the Advanced fold at the foot of the side panel.
// A double-click on a strip opens it; a single click shows that strip in it.
async function openAdvanced(page: any) {
  const fold = page.getByTestId('strip-advanced-fold');
  if (await fold.getAttribute('aria-expanded') !== 'true') await fold.click();
  await expect(page.getByTestId('strip-advanced-body')).toBeVisible();
}

test('a double-click on a strip opens Advanced, with no dialog and nothing the row already shows', async ({ page }) => {
  await openArrange(page);
  await page.getByTestId('strip-advanced-fold').click();
  await expect(page.getByTestId('strip-advanced-fold')).toHaveAttribute('aria-expanded', 'false');
  const row = page.locator('.lyr-scroll [data-testid^="layer-strip-"]').first();
  await row.locator('[data-testid^="layer-pixels-"]').dblclick();
  await expect(page.getByTestId('layer-options-dialog')).toHaveCount(0);
  await expect(page.getByTestId('strip-advanced-fold')).toHaveAttribute('aria-expanded', 'true');
  const advanced = page.getByTestId('strip-advanced');
  await expect(advanced.getByTestId('sadv-density')).toBeVisible();
  // Name, pixel count and pattern have their own places.
  await expect(advanced.locator('input[type="text"]')).toHaveCount(0);
  await expect(advanced.getByText('Pattern')).toHaveCount(0);
  // Folded stays folded through a single click on a strip.
  await page.getByTestId('strip-advanced-fold').click();
  await row.click();
  await expect(page.getByTestId('strip-advanced-body')).toHaveCount(0);
});

test('Advanced divides a strip into sections, and one Undo puts it back', async ({ page }) => {
  await openArrange(page);
  const rows = page.locator('.lyr-scroll [data-testid^="layer-strip-"]');
  await expect(rows).toHaveCount(1);
  await rows.first().click();
  await openAdvanced(page);
  await page.getByTestId('sadv-divide-count').fill('3');
  await page.getByTestId('sadv-divide').click();
  await expect(rows).toHaveCount(3);

  await page.getByTitle(/Undo/).first().click();
  await expect(rows).toHaveCount(1);
});

test('pinch and ctrl-scroll zoom the canvas, not the page', async ({ page }) => {
  await openArrange(page);
  const svg = page.locator('.lw-viewport > svg').first();
  const before = await svg.getAttribute('viewBox');
  const prevented = await page.evaluate(() => {
    const viewport = document.querySelector('.lw-viewport')!;
    const rect = viewport.getBoundingClientRect();
    const event = new WheelEvent('wheel', { deltaY: -40, ctrlKey: true, bubbles: true, cancelable: true,
      clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 });
    viewport.dispatchEvent(event);
    return event.defaultPrevented;
  });
  expect(prevented).toBe(true);
  await expect.poll(() => svg.getAttribute('viewBox')).not.toBe(before);
});

test('Advanced duplicates a strip', async ({ page }) => {
  await openArrange(page);
  const rows = page.locator('.lyr-scroll [data-testid^="layer-strip-"]');
  await expect(rows).toHaveCount(1);
  await rows.first().locator('[data-testid^="layer-pixels-"]').dblclick();
  await page.getByTestId('sadv-duplicate').click();
  await expect(rows).toHaveCount(2);
});

// Advanced sits under Wiring too, and a double-click on a Wiring row opens it.
async function openStripOptionsFromWiring(page: any, index = 0) {
  await page.getByTestId('mode-wiring').click();
  await expect(page.getByTestId('wiring-panel')).toBeVisible();
  await page.locator('[data-wire-row]').nth(index).locator('.lyr-tab').dblclick();
  await expect(page.getByTestId('strip-advanced-body')).toBeVisible();
}

test('Advanced lengthens a strip by 10 percent, and Wiring shows the new pixel count', async ({ page }) => {
  await openArrange(page);
  await page.getByTestId('mode-wiring').click();
  const field = page.locator('[data-wire-pixels]').first();
  const before = Number(await field.inputValue());
  await openStripOptionsFromWiring(page);
  await page.getByTestId('sadv-length-up').click();
  await expect.poll(async () => Number(await field.inputValue())).toBeGreaterThan(before);
});

test('Advanced edits the parts of a divided strip and merges them', async ({ page }) => {
  await openArrange(page);
  await page.locator('.lyr-scroll [data-testid^="layer-strip-"]').first().locator('[data-testid^="layer-pixels-"]').dblclick();
  await page.getByTestId('sadv-divide-count').fill('3');
  await page.getByTestId('sadv-divide').click();

  await openStripOptionsFromWiring(page);
  const counts = page.locator('[data-testid^="sadv-part-count-"]');
  await expect(counts).toHaveCount(3);
  const firstTestId = await counts.first().getAttribute('data-testid');
  const firstId = String(firstTestId).replace('sadv-part-count-', '');
  const next = Number(await counts.first().inputValue()) - 1;
  await counts.first().fill(String(next));
  await counts.first().press('Tab');
  await expect(counts.first()).toHaveValue(String(next));
  await expect(page.getByTestId(`wire-pixels-${firstId}`)).toHaveValue(String(next));

  await openStripOptionsFromWiring(page);
  await page.getByTestId(`sadv-part-merge-${firstId}`).click();
  await expect(page.locator('[data-testid^="sadv-part-count-"]')).toHaveCount(2);
});

test('Alt with the arrow keys moves a focused Wiring row one step along the wire', async ({ page }) => {
  await openArrange(page);
  await page.locator('.lyr-scroll [data-testid^="layer-strip-"]').first().locator('[data-testid^="layer-pixels-"]').dblclick();
  await page.getByTestId('sadv-duplicate').click();
  await page.getByTestId('mode-wiring').click();
  const rows = page.locator('[data-wire-row]');
  await expect(rows).toHaveCount(2);
  const firstId = await rows.nth(0).getAttribute('data-wire-row');
  await rows.nth(0).focus();
  await page.keyboard.press('Alt+ArrowDown');
  await expect(rows.nth(1)).toHaveAttribute('data-wire-row', String(firstId));
  await expect(rows.nth(1)).toBeFocused();
});

test('Arrange has a Live key in the toolbar that waits for a card', async ({ page }) => {
  await openArrange(page);
  const live = page.getByTestId('arrange-live');
  await expect(live).toBeVisible();
  await expect(live).toHaveAttribute('aria-pressed', 'false');
  await expect(live).toHaveAttribute('aria-disabled', 'true');
  await expect(live).toHaveAttribute('title', 'Connect the card to see this on the strips.');
  await live.click({ force: true });
  await expect(live).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByTestId('arrange-live-lights-state')).toHaveText('Connect the card to see this on the strips.');
});

test('the Arrange footer is a total and three icon buttons, and Live sits in the toolbar beside LEDs', async ({ page }) => {
  await arrangeFourLayers(page);
  const foot = page.locator('[data-testid="layers-panel"] .lyr-foot');
  await expect(foot.getByTestId('layer-total-leds')).toHaveText(/^\d+$/);
  await expect(foot.getByTestId('layer-totals')).toContainText('LEDs');
  await expect(foot.locator('input')).toHaveCount(0);
  await expect(foot.getByRole('button')).toHaveCount(3);
  await expect(foot.getByTestId('layer-new')).toBeVisible();
  await expect(foot.getByTestId('layer-kaleidoscope')).toBeVisible();
  await expect(foot.getByTestId('layer-delete')).toBeVisible();
  expect((await foot.boundingBox())!.height).toBeLessThanOrEqual(27);
  // The removed footer buttons stay reachable from menus.
  await page.locator('.lyr-scroll [data-testid^="layer-row-"]').first().click({ button: 'right' });
  await expect(page.getByTestId('layer-menu-duplicate')).toBeVisible();
  await expect(page.getByTestId('layer-menu-new-layer')).toBeVisible();
  await expect(page.getByTestId('layer-menu-new-sublayer')).toBeVisible();
  await page.keyboard.press('Escape');
  // Live shares a toolbar element with the LEDs button.
  const toolbar = page.locator('.toolbar').filter({ has: page.getByRole('button', { name: 'LEDs' }) }).first();
  await expect(toolbar.getByTestId('arrange-live')).toBeVisible();
});

// Symmetry lives in Arrange now: a button beside Mirror opens the same control
// the older inspector carried, in a side box like Placed look options.
test('Symmetry opens from the arrangement menu, choosing 2 sides puts side bands on the artwork, and Done closes it', async ({ page }) => {
  await arrangeFourLayers(page);
  await expect(page.locator('[data-testid^="side-band-"]')).toHaveCount(0);

  const opener = page.getByTestId('grouping-menu');
  await opener.click();
  await page.getByTestId('arrange-symmetry').click();
  const dialog = page.getByTestId('symmetry-options-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAttribute('data-placement', 'side');
  await expect(dialog.getByTestId('layout-symmetry')).toBeVisible();

  await dialog.getByTestId('layout-symmetry-2').click();
  await expect(dialog.getByTestId('layout-symmetry-2')).toHaveAttribute('aria-pressed', 'true');
  // A band on a straight horizontal strip has no height of its own, so count it instead of asking if it is visible.
  await expect.poll(() => page.locator('[data-testid^="side-band-"]').count()).toBeGreaterThan(0);

  await dialog.getByTestId('symmetry-options-done').click();
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test('the arrangement menu also opens Symmetry options, and Escape closes it', async ({ page }) => {
  await arrangeFourLayers(page);
  await page.getByTestId('grouping-menu').click();
  await page.getByTestId('arrange-symmetry').click();
  const dialog = page.getByTestId('symmetry-options-dialog');
  await expect(dialog.getByTestId('layout-symmetry')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

// Lines picked on the canvas are shown inside the Layers panel, not in the older inspector.
// The two lines of the first layer (Outer ring) are picked by sending the canvas's own click
// to their hit paths, the second with Shift so it joins the selection.
async function pickLine(page: any, index: number, shift = false) {
  await page.locator('[data-vector-path-id]').nth(index).evaluate((element: Element, withShift: boolean) => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: withShift }));
  }, shift);
}
async function selectTwoLines(page: any) {
  await arrangeFourLayers(page);
  await expect(page.locator('[data-vector-path-id]').first()).toBeAttached();
  await pickLine(page, 0);
  await pickLine(page, 1, true);
  await expect(page.getByTestId('selection-section')).toBeVisible();
}

test('selecting two artwork lines keeps the Layers panel and lists them in the Selection section', async ({ page }) => {
  await selectTwoLines(page);
  await expect(page.getByTestId('layers-panel')).toBeVisible();
  await expect(page.getByTestId('selection-count')).toHaveText('2 lines');
  await expect(page.locator('[data-testid^="selection-row-"]')).toHaveCount(2);
  await expect(page.getByTestId('selection-one-strip')).toBeVisible();
  await expect(page.getByTestId('selection-separate')).toBeVisible();
  await expect(page.getByTestId('selection-grouped')).toBeVisible();
  await expect(page.getByTestId('selection-group-lines')).toBeVisible();
  await expect(page.locator('.la-pathsel')).toBeHidden();
});

test('One strip makes a strip from the selected lines and the Selection section goes away', async ({ page }) => {
  await selectTwoLines(page);
  await page.getByTestId('selection-name').fill('Outer pair');
  await page.getByTestId('selection-one-strip').click();
  await expect(page.getByTestId('selection-section')).toBeHidden();
  await expect(page.getByTestId('layers-panel')).toBeVisible();
});

test('the small X on a Selection row drops that line from the selection', async ({ page }) => {
  await selectTwoLines(page);
  await page.getByTestId('selection-drop-0').click();
  await expect(page.locator('[data-testid^="selection-row-"]')).toHaveCount(1);
  await expect(page.getByTestId('selection-count')).toHaveText('1 line');
  await expect(page.getByTestId('selection-separate')).toBeHidden();
});

test('the X in the Selection bar clears the selection', async ({ page }) => {
  await selectTwoLines(page);
  await page.getByTestId('selection-clear').click();
  await expect(page.getByTestId('selection-section')).toBeHidden();
  await expect(page.getByTestId('layers-panel')).toBeVisible();
});

test('dragging a Selection row below the other swaps the order the strip will run', async ({ page }) => {
  await selectTwoLines(page);
  const names = () => page.locator('[data-testid^="selection-row-"] .lyr-name').allTextContents();
  const before = await names();
  const first = await page.getByTestId('selection-row-0').boundingBox();
  const second = await page.getByTestId('selection-row-1').boundingBox();
  await page.mouse.move(first!.x + 40, first!.y + first!.height / 2);
  await page.mouse.down();
  await page.mouse.move(first!.x + 40, first!.y + first!.height / 2 + 10, { steps: 4 });
  await page.mouse.move(second!.x + 40, second!.y + second!.height * 0.85, { steps: 6 });
  await page.mouse.up();
  await expect.poll(names).toEqual([before[1], before[0]]);
});

test('Cmd+G groups strips selected on the artwork into a layer, inside a layer it makes a sublayer, and Cmd+Shift+G ungroups', async ({ page }) => {
  await arrangeFourLayers(page);
  const hits = page.locator('[data-strip-hit]');
  await hits.nth(0).dispatchEvent('click');
  await hits.nth(1).dispatchEvent('click', { shiftKey: true });
  const layers = page.locator('.lyr-scroll [data-layer-ref^="layer:"]');
  const before = await layers.count();
  // Focus is on the artwork, not on a row.
  await page.locator('.la svg').first().focus().catch(() => {});
  await page.keyboard.press('ControlOrMeta+g');
  await expect(layers).toHaveCount(before + 1);
  await page.keyboard.press('Escape');
  // The two strips now sit one level down, inside the new layer.
  const depthOf = (index: number) => page.locator('.lyr-scroll [data-layer-ref^="strip:"][aria-selected="true"]').nth(index).getAttribute('aria-level');
  await hits.nth(0).dispatchEvent('click');
  await hits.nth(1).dispatchEvent('click', { shiftKey: true });
  const grouped = Number(await depthOf(0));
  // Grouping again, inside that layer, makes a sublayer one level deeper.
  await page.keyboard.press('ControlOrMeta+g');
  await expect(layers).toHaveCount(before + 2);
  await page.keyboard.press('Escape');
  await hits.nth(0).dispatchEvent('click');
  await hits.nth(1).dispatchEvent('click', { shiftKey: true });
  await expect.poll(async () => Number(await depthOf(0))).toBe(grouped + 1);
  // Ungroup lifts them one level back up.
  await page.keyboard.press('ControlOrMeta+Shift+g');
  await expect.poll(async () => Number(await depthOf(0))).toBe(grouped);
});

test('a right-click on a strip in the artwork opens the row menu with Group and Ungroup', async ({ page }) => {
  await arrangeFourLayers(page);
  await page.locator('[data-strip-hit]').first().dispatchEvent('contextmenu', { clientX: 400, clientY: 300, bubbles: true });
  await expect(page.getByTestId('layer-menu-new-layer')).toHaveText('Group');
  await expect(page.getByTestId('layer-menu-release')).toHaveText('Ungroup');
});

// A project rebuilt from a card has straight placeholder strips and no link to the
// artwork. The seed here imports artwork, waits for the autosave, then rewrites the
// first two strips to the placeholder form (both the autosave and its backup copy,
// since boot prefers the primary and falls back to the backup) and reloads.
async function seedUnplacedStrips(page: any, which: number[] | 'all' = [0, 1]) {
  await arrangeFourLayers(page);
  await expect.poll(() => page.evaluate(() => {
    try { return JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null')?.layout?.strips?.length || 0; } catch { return 0; }
  })).toBeGreaterThan(1);
  // Let the debounced autosave settle so nothing rewrites the copies after the edit.
  await page.waitForTimeout(900);
  const ids: string[] = await page.evaluate((which: number[] | 'all') => {
    let picked: string[] = [];
    for (const key of ['lw_autosave_v3', 'lw_autosave_v3_backup']) {
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const project = JSON.parse(raw);
      const strips = project.layout.strips;
      picked = (which === 'all' ? strips.map((_: unknown, index: number) => index) : which).map((index: number) => {
        const strip = strips[index];
        const y = 100 + index * 70;
        strip.pathData = `M 80 ${y} L 400 ${y}`;
        strip.svgLength = 320;
        strip.closed = false;
        strip.x = 0;
        strip.y = 0;
        strip.pixels = Array.from({ length: strip.pixelCount }, (_, i) => ({
          x: strip.pixelCount === 1 ? 80 : 80 + (320 * i) / (strip.pixelCount - 1), y, index: i,
        }));
        delete strip.sourceLayerId;
        delete strip.sourcePathId;
        delete strip.calibratedFromArtwork;
        delete strip.svgLayerWired;
        return strip.id as string;
      });
      localStorage.setItem(key, JSON.stringify(project));
    }
    return picked;
  }, which);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByTestId('mode-wiring').click();
  await expect(page.getByTestId('wiring-panel')).toBeVisible();
  return ids;
}

test('Wiring marks strips that are not on the artwork yet and says how many', async ({ page }) => {
  const [first, second] = await seedUnplacedStrips(page);
  await expect(page.getByTestId('wire-unplaced-note')).toContainText('2 strips are not on the artwork yet. Drag a line onto a strip, or a strip onto a line.');
  await expect(page.getByTestId(`wire-unplaced-${first}`)).toBeVisible();
  await expect(page.getByTestId(`wire-unplaced-${second}`)).toBeVisible();
  await expect(page.getByTestId(`wire-strip-${first}`)).toHaveClass(/is-unplaced/);
});

test('choosing a strip for one selected line puts that strip on the line and keeps its wiring', async ({ page }) => {
  const [first] = await seedUnplacedStrips(page);
  const row = page.getByTestId(`wire-strip-${first}`);
  const pinBefore = await row.getAttribute('data-wire-pin');
  const pixelsBefore = await page.getByTestId(`wire-pixels-${first}`).inputValue();
  const linePath = await page.locator('[data-vector-path-id]').nth(0).getAttribute('d');

  await pickLine(page, 0);
  const place = page.getByTestId('selection-place-strip');
  await expect(place).toBeVisible();
  await place.selectOption(first);

  await expect(page.getByTestId(`wire-unplaced-${first}`)).toHaveCount(0);
  await expect(page.getByTestId('wire-unplaced-note')).toContainText('1 strip is not on the artwork yet. Drag a line onto a strip, or a strip onto a line.');
  await expect(page.locator(`[data-strip-hit="${first}"]`)).toHaveAttribute('d', linePath!);
  await expect(page.getByTestId(`wire-strip-${first}`)).toHaveAttribute('data-wire-pin', pinBefore!);
  await expect(page.getByTestId(`wire-pixels-${first}`)).toHaveValue(pixelsBefore);
});

test('one Undo takes a placed strip back off the artwork', async ({ page }) => {
  const [first] = await seedUnplacedStrips(page);
  await pickLine(page, 0);
  await page.getByTestId('selection-place-strip').selectOption(first);
  await expect(page.getByTestId(`wire-unplaced-${first}`)).toHaveCount(0);

  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByTestId(`wire-unplaced-${first}`)).toBeVisible();
  await expect(page.locator(`[data-strip-hit="${first}"]`)).toHaveAttribute('d', /^M 80 100 L 400 100$/);
});

test('dragging a Wiring row onto a line on the canvas places that strip on it', async ({ page }) => {
  const [first] = await seedUnplacedStrips(page);
  // The Trunk, a single line well away from both placeholder strips.
  const target = page.locator('[data-vector-path-id]').nth(4);
  const linePath = await target.getAttribute('d');
  // Aim a few pixels off the middle of the line: the nearest line takes the drop.
  const aim = await target.evaluate((element: SVGGeometryElement) => {
    const point = element.getPointAtLength(element.getTotalLength() / 2);
    const m = element.getScreenCTM()!;
    return { x: point.x * m.a + point.y * m.c + m.e + 6, y: point.x * m.b + point.y * m.d + m.f + 6 };
  });

  const row = await page.getByTestId(`wire-strip-${first}`).boundingBox();
  const start = { x: row!.x + 70, y: row!.y + row!.height / 2 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 12, start.y, { steps: 3 });
  await page.mouse.move(aim.x, aim.y, { steps: 12 });
  await page.mouse.up();

  await expect(page.getByTestId(`wire-unplaced-${first}`)).toHaveCount(0);
  await expect(page.locator(`[data-strip-hit="${first}"]`)).toHaveAttribute('d', linePath!);
});

test('Trace artwork puts the unplaced strips on free lines by size, and one Undo takes it back', async ({ page }) => {
  const [first, second] = await seedUnplacedStrips(page);
  await page.getByTestId('wire-trace').click();
  await expect(page.getByTestId('wire-unplaced-note')).toContainText('placed by size, which is a guess');
  for (const id of [first, second]) await expect(page.locator(`[data-strip-hit="${id}"]`)).not.toHaveAttribute('d', /^M 80 \d+ L 400 \d+$/);
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByTestId('wire-unplaced-note')).toContainText('2 strips are not on the artwork yet');
});

test('a project whose strips all came from the card is left as it is when Layout opens: nothing is guessed without the owner', async ({ page }) => {
  await seedUnplacedStrips(page, 'all');
  await expect(page.getByTestId('wire-unplaced-note')).toContainText('strips are not on the artwork yet');
  await page.waitForTimeout(800);
  await expect.poll(() => page.locator('[data-strip-hit]').evaluateAll(els => els.filter(el => /^M 80 \d+ L 400 \d+$/.test(el.getAttribute('d') || '')).length)).toBeGreaterThan(0);
});

test('strips placed by Trace artwork are marked as guesses, and the guide lets the owner confirm or move each', async ({ page }) => {
  const [first] = await seedUnplacedStrips(page, [0, 1]);
  await page.getByTestId('wire-trace').click();
  await expect(page.getByTestId('wire-unplaced-note')).toContainText('2 strips were placed by size, which is a guess');
  await page.getByTestId('wire-guide-start').click();
  await expect(page.getByTestId('wire-guide')).toContainText('Strip 1 of 2');
  await page.getByTestId('wire-guide-right').click();
  await expect(page.getByTestId('wire-guide')).toContainText('Strip 2 of 2');
  await page.getByTestId('wire-guide-right').click();
  await expect(page.getByTestId('wire-guide')).toHaveCount(0);
  await expect(page.getByTestId('wire-unplaced-note')).toHaveCount(0);
  await expect(page.getByTestId(`wire-check-${first}`)).toHaveCount(0);
});

// The strip the guide is on, read from its marked row in the Wiring list.
async function guideStripId(page: any): Promise<string> {
  const row = page.locator('.lyr-wire-row.is-guide').first();
  await expect(row).toBeVisible();
  return String(await row.getAttribute('data-testid')).replace(/^wire-strip-/, '');
}

test('Place with the lights: the first strip is marked, one click on a line places it and the guide moves on', async ({ page }) => {
  await seedUnplacedStrips(page, [0, 1, 2]);
  await page.getByTestId('wire-guide-start').click();
  const bar = page.getByTestId('wire-guide');
  await expect(bar).toContainText('Strip 1 of 3');
  await expect(page.getByTestId('wire-unplaced-note')).toHaveCount(0);
  const first = await guideStripId(page);
  await expect(page.getByTestId(`wire-strip-${first}`)).toHaveClass(/is-guide/);

  const linePath = await page.locator('[data-vector-path-id]').nth(0).getAttribute('d');
  await pickLine(page, 0);
  await expect(page.locator(`[data-strip-hit="${first}"]`)).toHaveAttribute('d', linePath!);
  await expect(bar).toContainText('Strip 2 of 3');
  expect(await guideStripId(page)).not.toBe(first);
});

test('Place with the lights: Skip then Back return to the same strip, and Done ends the guide with the note back', async ({ page }) => {
  await seedUnplacedStrips(page, [0, 1, 2]);
  await page.getByTestId('wire-guide-start').click();
  const first = await guideStripId(page);
  await expect(page.getByTestId('wire-guide-back')).toBeDisabled();
  await page.getByTestId('wire-guide-skip').click();
  await expect(page.getByTestId('wire-guide')).toContainText('Strip 2 of 3');
  expect(await guideStripId(page)).not.toBe(first);
  await page.getByTestId('wire-guide-back').click();
  await expect(page.getByTestId('wire-guide')).toContainText('Strip 1 of 3');
  expect(await guideStripId(page)).toBe(first);

  await page.getByTestId('wire-guide-done').click();
  await expect(page.getByTestId('wire-guide')).toHaveCount(0);
  await expect(page.locator('.lyr-wire-row.is-guide')).toHaveCount(0);
  await expect(page.getByTestId('wire-unplaced-note')).toContainText('3 strips are not on the artwork yet');
  await expect(page.getByText('3 strips are still to place or check.')).toBeVisible();
});

test('Place with the lights: Shift-clicking two lines waits for Place on these lines, then joins them', async ({ page }) => {
  await seedUnplacedStrips(page, [0, 1, 2]);
  await page.getByTestId('wire-guide-start').click();
  const first = await guideStripId(page);
  const lines = page.locator('[data-vector-path-id]');
  const [dA, dB] = [await lines.nth(0).getAttribute('d'), await lines.nth(1).getAttribute('d')];

  await page.keyboard.down('Shift');
  await pickLine(page, 0, true);
  await pickLine(page, 1, true);
  await page.keyboard.up('Shift');
  // Nothing is placed by itself, even after Shift is released.
  const many = page.getByTestId('wire-guide-place-many');
  await expect(many).toContainText('Place on these 2 lines');
  await expect(page.getByTestId('wire-guide')).toContainText('Strip 1 of 3');
  await expect(page.locator(`[data-strip-hit="${first}"]`)).toHaveAttribute('d', /^M 80 \d+ L 400 \d+$/);

  await many.click();
  await expect(page.locator(`[data-strip-hit="${first}"]`)).toHaveAttribute('d', `${dA} ${dB}`);
  await expect(page.getByTestId('wire-guide')).toContainText('Strip 2 of 3');
});

test('Place with the lights: placing the last strip ends the guide and the note is gone', async ({ page }) => {
  const ids = await seedUnplacedStrips(page, [0, 1, 2]);
  await page.getByTestId('wire-guide-start').click();
  for (let step = 0; step < ids.length; step += 1) {
    await expect(page.getByTestId('wire-guide')).toContainText(`Strip ${step + 1} of 3`);
    await pickLine(page, step);
  }
  await expect(page.getByTestId('wire-guide')).toHaveCount(0);
  await expect(page.getByTestId('wire-unplaced-note')).toHaveCount(0);
  await expect(page.getByText('All strips are on the artwork.')).toBeVisible();
  for (const id of ids) await expect(page.getByTestId(`wire-unplaced-${id}`)).toHaveCount(0);
});

test('Advanced divides a strip after a chosen LED, and one Undo puts it back', async ({ page }) => {
  await openArrange(page);
  const rows = page.locator('.lyr-scroll [data-testid^="layer-strip-"]');
  await expect(rows).toHaveCount(1);
  const total = Number(await rows.first().locator('[data-testid^="layer-pixels-"]').innerText());
  expect(total).toBeGreaterThan(5);
  await rows.first().locator('[data-testid^="layer-pixels-"]').dblclick();
  await page.getByTestId('sadv-divide-at').fill('5');
  await page.getByTestId('sadv-divide-here').click();
  await expect(rows).toHaveCount(2);

  // The two parts hold 5 LEDs and the rest.
  await rows.first().click();
  const counts = page.locator('[data-testid^="sadv-part-count-"]');
  await expect(counts).toHaveCount(2);
  await expect(counts.nth(0)).toHaveValue('5');
  await expect(counts.nth(1)).toHaveValue(String(total - 5));
  // Divided already: dividing again at another LED waits for a merge.
  await expect(page.getByTestId('sadv-divide-here')).toBeDisabled();
  await expect(page.getByTestId('sadv-divide-reason')).toHaveText('Merge the parts first to divide at a different LED.');

  await page.getByTitle(/Undo/).first().click();
  await expect(rows).toHaveCount(1);
});

test('dragging a Wiring row shows the whole row following the pointer', async ({ page }) => {
  await openArrange(page);
  await page.getByTestId('mode-wiring').click();
  const row = page.locator('[data-wire-row]').first();
  await expect(row).toBeVisible();
  const box = (await row.boundingBox())!;
  const start = { x: box.x + 70, y: box.y + box.height / 2 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x, start.y + 8, { steps: 3 });
  await page.mouse.move(start.x, start.y + 20, { steps: 3 });
  const ghost = page.getByTestId('row-drag-ghost');
  await expect(ghost).toBeVisible();
  const ghostBox = (await ghost.boundingBox())!;
  expect(Math.abs(ghostBox.width - box.width)).toBeLessThanOrEqual(4);
  // The grabbed spot stays under the pointer: the row did not jump.
  expect(Math.abs(ghostBox.x - box.x)).toBeLessThanOrEqual(4);
  expect(Math.abs((ghostBox.y + (start.y - box.y)) - (start.y + 20))).toBeLessThanOrEqual(4);
  await page.mouse.up();
  await expect(ghost).toHaveCount(0);
});

test('rows slide apart while a Wiring row is carried over them, the marker holds still, and the row lands in the gap', async ({ page }) => {
  await arrangeFourLayers(page);
  await page.getByTestId('mode-wiring').click();
  const rows = page.locator('[data-testid^="wire-strip-"]');
  const names = () => page.locator('[data-testid^="wire-strip-"] .lyr-name').allTextContents();
  const before = await names();
  const from = (await rows.nth(0).boundingBox())!;
  const to = (await rows.nth(1).boundingBox())!;
  await page.mouse.move(from.x + 70, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + 76, from.y + from.height / 2 + 8, { steps: 3 });
  await page.mouse.move(to.x + 76, to.y + to.height * 0.8, { steps: 8 });
  // The row passed over has slid up into the carried row's place.
  await expect.poll(() => rows.nth(1).evaluate(el => (el as HTMLElement).style.getPropertyValue('--row-shift'))).toMatch(/^-\d+px$/);
  // Holding still, the landing place does not flip.
  const marks = new Set<string>();
  for (let i = 0; i < 8; i += 1) {
    await page.waitForTimeout(40);
    marks.add(await page.evaluate(() => [...document.querySelectorAll('.lyr-row[data-drop]')].map(el => el.getAttribute('data-drop')).join(',')));
  }
  expect([...marks]).toEqual(['after']);
  await page.mouse.up();
  await expect.poll(names).toEqual([before[1], before[0], ...before.slice(2)]);
  await expect(page.locator('[data-row-carried]')).toHaveCount(0);
});

test('New GPIO adds an empty pin to Wiring, and the selected strips move onto it', async ({ page }) => {
  await arrangeFourLayers(page);
  await page.getByTestId('mode-wiring').click();
  await page.getByTestId('wire-new-gpio').click();
  const choice = page.locator('[data-testid^="wire-new-gpio-pin-"]').first();
  await expect(choice).toBeVisible();
  const pin = String(await choice.getAttribute('data-testid')).replace('wire-new-gpio-pin-', '');
  await choice.click();
  // An empty GPIO group is in the list, saying what to do with it.
  await expect(page.getByTestId(`wire-pin-${pin}`)).toBeVisible();
  await expect(page.getByTestId('wire-new-gpio-dialog')).toHaveCount(0);

  const row = page.locator('[data-testid^="wire-strip-"]').first();
  const name = await row.locator('.lyr-name').textContent();
  await row.click();
  await page.getByTestId(`wire-pin-move-selected-${pin}`).click();
  // The strip now sits under the new pin, which is a real group with a total.
  await expect(page.getByTestId(`wire-pin-total-${pin}`)).toBeVisible();
  const group = page.getByRole('group', { name: `GPIO ${pin}`, exact: true });
  await expect(group.locator('.lyr-name', { hasText: name! }).first()).toBeVisible();
});

test('a strip dragged onto an empty new GPIO moves there, and an unused new GPIO can be removed', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 560 });
  await arrangeFourLayers(page);
  await page.getByTestId('mode-wiring').click();
  const addPin = async () => {
    await page.getByTestId('wire-new-gpio').click();
    const choice = page.locator('[data-testid^="wire-new-gpio-pin-"]').first();
    const pin = String(await choice.getAttribute('data-testid')).replace('wire-new-gpio-pin-', '');
    await choice.click();
    return pin;
  };
  const first = await addPin();
  const second = await addPin();
  expect(second).not.toBe(first);
  await page.getByTestId(`wire-pin-remove-${second}`).click();
  await expect(page.getByTestId(`wire-pin-${second}`)).toHaveCount(0);

  // Advanced sits under the list. Folded, the list has the whole column, so the
  // new pin is not near the list's bottom edge, where a drag scrolls the list.
  await page.getByTestId('strip-advanced-fold').click();
  await expect(page.getByTestId('strip-advanced-body')).toHaveCount(0);
  const row = (await page.locator('[data-testid^="wire-strip-"]').first().boundingBox())!;
  const head = (await page.getByTestId(`wire-pin-${first}`).boundingBox())!;
  await page.mouse.move(row.x + 70, row.y + row.height / 2);
  await page.mouse.down();
  await page.mouse.move(row.x + 76, row.y + row.height / 2 + 8, { steps: 3 });
  await page.mouse.move(head.x + 90, head.y + head.height / 2, { steps: 10 });
  // While a row is carried, the Unused GPIOs tray opens above the footer. When it
  // covers the new pin's row (a short screen, or wider text), its chip for that
  // pin is the drop target the owner sees, and it moves the strip the same way.
  const covered = await page.evaluate(([x, y]) => Boolean(document.elementFromPoint(x, y)?.closest('[data-testid="wire-free"]')), [head.x + 90, head.y + head.height / 2]);
  if (covered) {
    const chip = (await page.getByTestId(`wire-free-pin-${first}`).boundingBox())!;
    await page.mouse.move(chip.x + chip.width / 2, chip.y + chip.height / 2, { steps: 5 });
  }
  await page.mouse.up();
  await expect(page.getByTestId(`wire-pin-total-${first}`)).toBeVisible();
});

test('Test lights: the scope follows the selection, and Up and Down walk the wire without turning it off', async ({ page }) => {
  await arrangeFourLayers(page);
  await page.getByTestId('mode-wiring').click();
  const bar = page.getByTestId('wire-testbar');
  const check = page.getByTestId('wire-check');
  await expect(bar).toBeVisible();
  await expect(page.locator('[data-testid^="wire-pin-test-"], [data-testid^="wire-pin-walk-"]')).toHaveCount(0);
  const scope = page.getByTestId('wire-test-scope');
  // The first strip starts picked; Escape on the page clears the selection.
  await page.locator('body').press('Escape');
  await expect(scope).toHaveText('whole piece');
  await expect(check).toHaveAttribute('aria-pressed', 'false');

  // Nothing selected: the whole piece. (No card here, so it only marks the artwork.)
  await check.click();
  await expect(check).toHaveAttribute('aria-pressed', 'true');
  await expect(scope).toHaveText('whole piece');

  // A GPIO selected: that pin, and every strip on it.
  const heads = page.locator('[data-wire-pin-head]');
  const pin = String(await heads.first().getAttribute('data-wire-pin-head'));
  const group = page.getByRole('group', { name: `GPIO ${pin}`, exact: true });
  const onPin = await group.locator('.lyr-wire-row').count();
  await heads.first().click();
  await expect(scope).toHaveText(`GPIO ${pin}`);
  await expect(group.locator('.lyr-wire-row.is-testing')).toHaveCount(onPin);
  await expect(check).toHaveAttribute('aria-pressed', 'true');

  // A strip selected: that strip only. Changing selection re-scopes, it does not stop.
  const rows = page.locator('.lyr-wire-row');
  const firstName = String(await rows.first().locator('.lyr-name').textContent());
  await rows.first().locator('.lyr-name').click();
  await expect(scope).toHaveText(firstName);
  await expect(page.locator('.lyr-wire-row.is-testing')).toHaveCount(1);
  await expect(rows.first()).toHaveClass(/is-testing/);

  // Down walks to the next strip along the wire.
  await rows.first().focus();
  await page.keyboard.press('ArrowDown');
  await expect(rows.nth(1)).toHaveClass(/is-testing/);
  await expect(page.locator('.lyr-wire-row.is-testing')).toHaveCount(1);
  await page.keyboard.press('ArrowUp');
  await expect(rows.first()).toHaveClass(/is-testing/);
  await expect(check).toHaveAttribute('aria-pressed', 'true');

  await check.click();
  await expect(check).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.lyr-wire-row.is-testing')).toHaveCount(0);
});

test('a GPIO row is selectable: its settings (LEDs per meter, lock total) show in Advanced, and the pin chip opens a popover in place', async ({ page }) => {
  await arrangeFourLayers(page);
  await page.getByTestId('mode-wiring').click();
  const head = page.locator('[data-wire-pin-head]').first();
  const pin = String(await head.getAttribute('data-wire-pin-head'));
  await expect(page.getByTestId('pin-advanced')).toHaveCount(0);
  await expect(head).toHaveAttribute('aria-selected', 'false');
  // The head row carries no plug button, density text, bolt, dots or padlock.
  await expect(head.locator('button')).toHaveCount(2); // the eye and the chip
  await head.locator('.lyr-wire-pinname').click();
  await expect(head).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('strip-advanced')).toHaveCount(0);
  const advanced = page.getByTestId('pin-advanced');
  await expect(advanced).toContainText(`GPIO ${pin}`);
  await expect(advanced.getByTestId('pin-density')).toBeVisible();
  const lock = advanced.getByTestId(`wire-pin-lock-${pin}`);
  await lock.click();
  await expect(lock).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId(`wire-pin-total-${pin}`)).toHaveAttribute('readonly', '');

  // Picking a strip takes the selection off the GPIO and brings the strip's own Advanced back.
  await page.locator('.lyr-wire-row').first().locator('.lyr-name').click();
  await expect(head).toHaveAttribute('aria-selected', 'false');
  await expect(page.getByTestId('pin-advanced')).toHaveCount(0);
  await expect(page.getByTestId('strip-advanced')).toBeVisible();

  // The chip opens a small popover under the row, not a modal; Escape closes it.
  await page.getByTestId(`wire-pin-change-${pin}`).click();
  const pop = page.getByTestId('wire-new-gpio-dialog');
  await expect(pop).toBeVisible();
  expect(await pop.evaluate(element => element.tagName)).toBe('DIV');
  const headBox = (await head.boundingBox())!;
  const popBox = (await pop.boundingBox())!;
  expect(popBox.y).toBeGreaterThanOrEqual(headBox.y + headBox.height - 4);
  await page.keyboard.press('Escape');
  await expect(pop).toHaveCount(0);
  await page.getByTestId(`wire-pin-change-${pin}`).click();
  await expect(pop).toBeVisible();
  await page.getByTestId('wiring-panel').locator('.lyr-scroll').click({ position: { x: 5, y: 5 } });
  await expect(pop).toHaveCount(0);
});

test('counting on the lights: in a strip\'s LED box the strip is the one shown, and Up and Down move it one LED at a time', async ({ page }) => {
  await arrangeFourLayers(page);
  await page.getByTestId('mode-wiring').click();
  const row = page.locator('[data-testid^="wire-strip-"]').first();
  const id = String(await row.getAttribute('data-testid')).replace('wire-strip-', '');
  const box = page.getByTestId(`wire-pixels-${id}`);
  const start = Number(await box.inputValue());

  await box.focus();
  // Only this strip is the one being shown.
  await expect(page.locator('.lyr-wire-row.is-testing')).toHaveCount(1);
  await expect(row).toHaveClass(/is-testing/);

  await page.keyboard.press('ArrowUp');
  await expect(box).toHaveValue(String(start + 1));
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await expect(box).toHaveValue(String(start - 1));
  // Still in the box, still the strip on show.
  await expect(box).toBeFocused();
  await expect(row).toHaveClass(/is-testing/);

  // Leaving the box ends it.
  await page.keyboard.press('Escape');
  await expect(page.locator('.lyr-wire-row.is-testing')).toHaveCount(0);
});

test('every strip shows its LED range; minus and plus only on the picked strip; with the total locked an LED moves to or from the next strip; Reverse sits by LED 1', async ({ page }) => {
  await arrangeFourLayers(page);
  await page.getByTestId('mode-wiring').click();
  const rows = page.locator('[data-testid^="wire-strip-"]');
  const idOf = async (n: number) => String(await rows.nth(n).getAttribute('data-testid')).replace('wire-strip-', '');
  const first = await idOf(0);
  const pin = await rows.nth(0).getAttribute('data-wire-pin');
  const second = await idOf(1);
  test.skip((await rows.nth(1).getAttribute('data-wire-pin')) !== pin, 'needs two strips on one pin');
  const box = (id: string) => page.getByTestId(`wire-pixels-${id}`);
  const total = page.getByTestId(`wire-pin-total-${pin}`);
  // Every row says where it sits on the wire. Minus and plus show only on the picked row.
  await expect(page.locator('[data-testid^="wire-range-"]')).toHaveCount(await rows.count());
  await expect(page.getByTestId(`wire-range-${first}`)).toHaveText(`1-${await box(first).inputValue()}`);
  await expect(page.locator('[data-testid^="wire-step-up-"]')).toHaveCount(1);
  await rows.nth(1).locator('.lyr-name').click();
  await expect(page.locator('[data-testid^="wire-step-up-"]')).toHaveCount(1);
  await expect(page.getByTestId(`wire-step-up-${second}`)).toBeVisible();
  await expect(page.getByTestId(`wire-step-up-${first}`)).toHaveCount(0);
  await rows.nth(0).locator('.lyr-name').click();
  await expect(page.getByTestId(`wire-step-up-${first}`)).toBeVisible();
  const a0 = Number(await box(first).inputValue());
  const b0 = Number(await box(second).inputValue());
  const t0 = Number(await total.inputValue());
  // Open total: plus changes only that strip.
  await page.getByTestId(`wire-step-up-${first}`).click();
  await expect(box(first)).toHaveValue(String(a0 + 1));
  await expect(box(second)).toHaveValue(String(b0));
  await expect(total).toHaveValue(String(t0 + 1));
  await expect(rows.nth(0)).toHaveClass(/is-testing/);
  // Locked total: plus takes one from the next strip; the total holds.
  // The lock lives in the GPIO's Advanced: select the GPIO, lock, then pick the strip again.
  await page.getByTestId(`wire-pin-${pin}`).click();
  await page.getByTestId(`wire-pin-lock-${pin}`).click();
  await expect(page.getByTestId(`wire-pin-lock-${pin}`)).toHaveAttribute('aria-pressed', 'true');
  await rows.nth(0).locator('.lyr-name').click();
  await page.getByTestId(`wire-step-up-${first}`).click();
  await expect(box(first)).toHaveValue(String(a0 + 2));
  await expect(box(second)).toHaveValue(String(b0 - 1));
  await expect(total).toHaveValue(String(t0 + 1));
  await page.getByTestId(`wire-step-down-${first}`).click();
  await expect(box(second)).toHaveValue(String(b0));
  // Reverse is on the artwork beside the picked strip's LED 1.
  await rows.nth(0).locator('.lyr-name').click();
  await expect(page.locator('[data-testid^="wire-reverse-"]')).toHaveCount(0);
  await expect(page.getByTestId('reverse-chip')).toBeVisible();
});

test('clicking a GPIO name moves every strip on it to another free pin, in the same order, lock and all', async ({ page }) => {
  await arrangeFourLayers(page);
  await page.getByTestId('mode-wiring').click();
  const onPin = (p: string) => page.locator(`[data-testid^="wire-strip-"][data-wire-pin="${p}"] .lyr-name`).allTextContents();
  // The GPIO with the most strips, so the order really has to survive the move.
  const pins = await page.locator('[data-testid^="wire-strip-"]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-wire-pin') || ''));
  const pin = [...new Set(pins)].sort((x, y) => pins.filter(p => p === y).length - pins.filter(p => p === x).length)[0];
  const names = await onPin(pin);
  expect(names.length).toBeGreaterThan(1);
  await page.getByTestId(`wire-pin-${pin}`).click();
  await page.getByTestId(`wire-pin-lock-${pin}`).click();
  await page.getByTestId(`wire-pin-change-${pin}`).click();
  const dialog = page.getByTestId('wire-new-gpio-dialog');
  await expect(dialog).toContainText(`Move GPIO ${pin}`);
  // The pin it is on now is marked, not offered.
  await expect(dialog.getByLabel(`GPIO ${pin}, now`)).toBeVisible();
  const target = dialog.locator('[data-testid^="wire-new-gpio-pin-"]').first();
  const to = String(await target.textContent()).trim();
  await target.click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => onPin(to)).toEqual(names);
  await expect(page.locator(`[data-testid="wire-pin-${pin}"]`)).toHaveCount(0);
  // The locked total went with it.
  await page.getByTestId(`wire-pin-${to}`).click();
  await expect(page.getByTestId(`wire-pin-lock-${to}`)).toHaveAttribute('aria-pressed', 'true');
});

test('a pin total is typed in its GPIO row and shared among its strips; strip rows show no pin number; New GPIO sits in the footer', async ({ page }) => {
  await arrangeFourLayers(page);
  await page.getByTestId('mode-wiring').click();
  const rows = page.locator('[data-testid^="wire-strip-"]');
  const pin = String(await rows.nth(0).getAttribute('data-wire-pin'));
  const onPin = page.locator(`[data-wire-pin="${pin}"][data-wire-row]`);
  const sum = async () => {
    let total = 0;
    for (const id of await onPin.evaluateAll(els => els.map(el => el.getAttribute('data-wire-row')))) {
      total += Number(await page.getByTestId(`wire-pixels-${id}`).inputValue());
    }
    return total;
  };
  // No number on any strip row; the GPIO row carries it.
  for (const text of await page.locator('.lyr-wire-row .lyr-tab').allTextContents()) expect(text.trim()).toBe('');
  await expect(page.locator('.lyr-foot [data-testid="wire-new-gpio"]')).toBeVisible();
  await expect(page.getByTestId('wire-totals')).toContainText(/\d+\s*LEDs? · \d+ pins?/);

  const total = page.getByTestId(`wire-pin-total-${pin}`);
  const before = Number(await total.inputValue());
  expect(await sum()).toBe(before);
  await total.fill(String(before + 30));
  await total.press('Enter');
  await expect(total).toHaveValue(String(before + 30));
  await expect.poll(sum).toBe(before + 30);
});
