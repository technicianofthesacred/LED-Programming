// Drives the Illustrator-style Layers panel, Pattern panel and Layer Options
// the way a hand would. Used with layoutShot.mjs through LW_SHOT_SCRIPT; talks to no card.
const strip = (page, name) => page.locator('[data-layer-ref^="strip:"]', { hasText: name }).first();
const layer = (page, name) => page.locator('[data-layer-ref^="layer:"]', { has: page.locator('.lyr-layer-name', { hasText: new RegExp('^' + name + '$') }) }).first();
async function drag(page, from, to, where = 'middle') {
  const a = await from.boundingBox();
  const b = await to.boundingBox();
  await page.mouse.move(a.x + 130, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + 138, a.y + a.height / 2 + 8, { steps: 3 });
  const y = where === 'top' ? b.y + 3 : where === 'bottom' ? b.y + b.height - 3 : b.y + b.height / 2;
  await page.mouse.move(b.x + 130, y, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(150);
}
const tree = page => page.evaluate(() => [...document.querySelectorAll('[data-testid="layers-panel"] [data-layer-ref]')].map(row => {
  const level = Number(row.getAttribute('aria-level') || 1);
  return `${'  '.repeat(level - 1)}${row.dataset.layerRef.startsWith('layer:') ? '▸ ' : ''}${row.querySelector('.lyr-name')?.textContent?.trim()} [${row.querySelector('[data-testid^="layer-pixels-"]')?.textContent?.trim()}]`;
}));
const name = async (page, text) => { await page.locator('.lyr-name-field').fill(text); await page.keyboard.press('Enter'); };
const dialog = page => page.getByTestId('layer-options-dialog');

export default async function proof(page, { out }) {
  const steps = {};
  await page.getByTestId('mode-arrange').click();
  await strip(page, 'Crown').click();
  await strip(page, 'East leaves').click({ modifiers: ['Shift'] });
  await strip(page, 'Low leaves').click({ modifiers: ['Shift'] });
  await page.getByTestId('layer-new').click();
  await name(page, 'Left wing');
  await strip(page, 'Upper left').click();
  await page.getByTestId('layer-new').click();
  await name(page, 'Right wing');
  await drag(page, strip(page, 'Upper right'), layer(page, 'Right wing'));
  await drag(page, strip(page, 'Lower right'), layer(page, 'Right wing'));
  await layer(page, 'Left wing').click();
  await layer(page, 'Right wing').click({ modifiers: ['Shift'] });
  await page.getByTestId('layer-new').click();
  await name(page, 'Canopy');
  // Mirror from the bottom bar: select two layers and they go into a Mirror group.
  // The upper one plays the pattern, the lower one copies it.
  await layer(page, 'Left wing').click();
  await layer(page, 'Right wing').click({ modifiers: ['Shift'] });
  await page.getByTestId('layer-mirror').click();
  steps.mirror = await layer(page, 'Right wing').innerText();
  steps.mirrorGroups = await page.locator('[data-testid^="layer-fx-mirror-"]').count();
  const right = await layer(page, 'Right wing').boundingBox();
  await layer(page, 'Right wing').click();
  await page.mouse.dblclick(right.x + right.width - 46, right.y + right.height / 2);
  await dialog(page).waitFor();
  await page.screenshot({ path: out.replace('.png', '-options.png') });
  await dialog(page).getByRole('button', { name: 'Done' }).click();
  // A pattern on the top layer, another on one sublayer.
  // Patterns are dragged from the swatches onto rows.
  const dragSwatch = async (id, target, shot) => {
    const a = await page.getByTestId(`pattern-swatch-${id}`).boundingBox();
    const b = await target.boundingBox();
    await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(a.x + a.width / 2 + 9, a.y + a.height / 2 + 9, { steps: 3 });
    await page.mouse.move(b.x + 150, b.y + b.height / 2, { steps: 10 });
    if (shot) { await page.waitForTimeout(120); await page.screenshot({ path: out.replace('.png', `-${shot}.png`) }); }
    await page.mouse.up();
    await page.waitForTimeout(shot ? 140 : 700);
    if (shot) { await page.screenshot({ path: out.replace('.png', `-${shot}-landed.png`) }); await page.waitForTimeout(600); }
  };
  await dragSwatch('ocean', layer(page, 'Canopy'));
  await dragSwatch('fire', strip(page, 'West leaves'));          // a loose strip takes its own pattern
  await dragSwatch('aurora', layer(page, 'Right wing'), 'drag'); // a copy inside a Mirror group: the source takes it, both sides change
  steps.effects = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll('[data-testid^="layer-effect-"]')].slice(0, 11)
    .map(node => [node.closest('[data-layer-ref]').querySelector('.lyr-name')?.textContent, node.dataset.pattern || null])));
  steps.tree = await tree(page);
  // A strip's options: reverse it.
  const crown = await strip(page, 'Crown').boundingBox();
  await page.mouse.dblclick(crown.x + crown.width - 110, crown.y + crown.height / 2);
  await dialog(page).waitFor();
  steps.stripOptions = (await dialog(page).innerText()).split('\n').filter(Boolean).slice(0, 8);
  await page.screenshot({ path: out.replace('.png', '-strip-options.png') });
  await dialog(page).getByRole('button', { name: 'Done' }).click();
  // The Arrange total is read-only text now; the editable box is in Wiring.
  steps.total = await page.getByTestId('layer-total-leds').innerText();
  steps.after = (await tree(page)).slice(0, 6);
  await layer(page, 'Left wing').click();
  await page.locator('[data-testid="layout-preview-play"]').click().catch(() => {});
  await page.waitForTimeout(900);
  await page.screenshot({ path: out.replace('.png', '-a.png') });
  return steps;
}
