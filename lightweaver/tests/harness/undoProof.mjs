// Layers are part of the project: Undo and Redo step through them, and a reload keeps them.
const strip = (page, name) => page.locator('[data-layer-ref^="strip:"]', { hasText: name }).first();
const layers = page => page.locator('[data-layer-ref^="layer:"] .lyr-layer-name').allTextContents();
const name = async (page, text) => { await page.locator('.lyr-name-field').fill(text); await page.keyboard.press('Enter'); };
export default async function proof(page) {
  const steps = {};
  await page.getByTestId('mode-arrange').click();
  await strip(page, 'Crown').click();
  await strip(page, 'East leaves').click({ modifiers: ['Meta'] });
  await page.getByTestId('layer-new').click();
  await name(page, 'Canopy');
  await strip(page, 'Heartwood').click();
  await page.getByTestId('layer-new').click();
  await name(page, 'Trunk');
  steps.made = await layers(page);
  const undo = page.getByRole('button', { name: 'Undo' });
  await undo.click(); await page.waitForTimeout(150);
  steps.undo1 = await layers(page);
  await undo.click(); await page.waitForTimeout(150);
  steps.undo2 = await layers(page);
  for (let i = 0; i < 6; i += 1) { if (await undo.isDisabled()) break; await undo.click(); await page.waitForTimeout(100); }
  steps.undoAll = await layers(page);
  const redo = page.getByRole('button', { name: 'Redo' });
  for (let i = 0; i < 10; i += 1) { if (await redo.isDisabled()) break; await redo.click(); await page.waitForTimeout(100); }
  steps.redoAll = await layers(page);
  await page.waitForTimeout(1200);
  steps.saved = await page.evaluate(() => { const g = JSON.parse(localStorage.getItem('lw_autosave_v3')).layout.groupings; return g ? g.groupings[0].layers.map(l => `${l.name}:${l.children.length}`) : null; });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByTestId('layers-panel').waitFor();
  await page.waitForTimeout(800);
  steps.afterReload = await layers(page);
  return steps;
}
