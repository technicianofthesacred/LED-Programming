// Colours on the artwork: by layer in Arrange, alternating along the wire in Wiring.
const strip = (page, name) => page.locator('[data-layer-ref^="strip:"]', { hasText: name }).first();
const name = async (page, text) => { await page.locator('.lyr-name-field').fill(text); await page.keyboard.press('Enter'); };
export default async function proof(page, { out }) {
  await page.screenshot({ path: out.replace('.png', '-wiring.png') });
  await page.getByTestId('mode-arrange').click();
  const make = async (label, names) => {
    await strip(page, names[0]).click();
    for (const n of names.slice(1)) await strip(page, n).click({ modifiers: ['Meta'] });
    await page.getByTestId('layer-new').click();
    await name(page, label);
  };
  await make('Canopy', ['Crown', 'East leaves', 'Low leaves', 'West leaves']);
  await make('Branches', ['Upper left', 'Upper right', 'Lower right', 'Lower left']);
  await make('Trunk', ['Heartwood', 'Bark east', 'Base', 'Bark west']);
  await page.locator('.lyr-tree').click({ position: { x: 150, y: 2 } }).catch(() => {});
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  await page.screenshot({ path: out.replace('.png', '-arrange.png') });
  return { toolbar: await page.locator('.la-workspace-toolbar button, .la-workspace-toolbar a').evaluateAll(nodes => nodes.map(n => (n.getAttribute('aria-label') || n.textContent || '').trim())) };
}
