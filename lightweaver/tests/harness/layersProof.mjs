// Drives the nested Layers panel the way a hand would. Used with layoutShot.mjs
// through LW_SHOT_SCRIPT; talks to no card.
const strip = (page, name) => page.locator('[data-layer-ref^="strip:"]', { hasText: name }).first();
const layer = (page, name) => page.locator('[data-layer-ref^="layer:"]', { hasText: name }).first();
async function drag(page, from, to, where = 'middle') {
  const a = await from.boundingBox();
  const b = await to.boundingBox();
  await page.mouse.move(a.x + 110, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + 118, a.y + a.height / 2 + 8, { steps: 3 });
  const y = where === 'top' ? b.y + 3 : where === 'bottom' ? b.y + b.height - 3 : b.y + b.height / 2;
  await page.mouse.move(b.x + 110, y, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(150);
}
const tree = page => page.evaluate(() => [...document.querySelectorAll('[data-testid="layers-panel"] [data-layer-ref]')].map(row => {
  const level = Number(row.getAttribute('aria-level') || 1);
  const name = row.querySelector('.lyr-name, .lyr-name-btn, [class*="name"]')?.textContent?.trim();
  return `${'  '.repeat(level - 1)}${row.dataset.layerRef.startsWith('layer:') ? '▸ ' : ''}${name}`;
}));
const name = async (page, text) => { await page.locator('.lyr-name-field').fill(text); await page.keyboard.press('Enter'); };

export default async function proof(page, { out }) {
  const steps = {};
  // Three strips become a layer, named in place.
  await strip(page, 'Crown').click();
  await strip(page, 'East leaves').click({ modifiers: ['Shift'] });
  await strip(page, 'Low leaves').click({ modifiers: ['Shift'] });
  await page.getByTestId('layer-new').click();
  await name(page, 'Left wing');
  // A second layer by dragging strips into it, then set to mirror the first.
  await page.keyboard.press('Escape');
  await strip(page, 'Upper left').click();
  await page.getByTestId('layer-new').click();
  await name(page, 'Right wing');
  await drag(page, strip(page, 'Upper right'), layer(page, 'Right wing'));
  await drag(page, strip(page, 'Lower right'), layer(page, 'Right wing'));
  // A parent layer around both, made from the two selected layers.
  await layer(page, 'Left wing').click();
  await layer(page, 'Right wing').click({ modifiers: ['Shift'] });
  await page.getByTestId('layer-new').click();
  await name(page, 'Canopy');
  steps.nested = await tree(page);
  const rightId = (await layer(page, 'Right wing').getAttribute('data-layer-ref')).slice(6);
  await page.getByTestId(`layer-mirror-${rightId}`).click();
  await page.getByTestId(`layer-mirror-select-${rightId}`).selectOption({ index: 1 });
  steps.mirror = await layer(page, 'Right wing').innerText();
  // Reorder inside a layer.
  await drag(page, strip(page, 'Low leaves'), strip(page, 'Crown'), 'top');
  steps.reordered = (await tree(page)).slice(0, 9);
  await page.locator('[data-testid="layout-preview-play"]').click().catch(() => {});
  await page.waitForTimeout(900);
  await page.screenshot({ path: out.replace('.png', '-a.png') });
  return steps;
}
