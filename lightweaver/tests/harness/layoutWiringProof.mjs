// Drives the board's Wiring view: a section to a free pin, then a wire reorder.
const cell = (page, name) => page.locator('.lsb-wire .lsb-cell-body', { hasText: new RegExp(`^${name}`) }).first();
async function drag(page, from, to, where = 'centre') {
  const a = await from.boundingBox();
  const b = await to.boundingBox();
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + a.width / 2 + 10, a.y + a.height / 2 + 4, { steps: 3 });
  await page.mouse.move(where === 'left' ? b.x + 6 : b.x + b.width / 2, b.y + b.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(250);
}
const rows = page => page.evaluate(() => [...document.querySelectorAll('.lsb-wire .lsb-group')].map(group =>
  [group.getAttribute('aria-label'), [...group.querySelectorAll('.lsb-cell-body strong')].map(node => node.textContent).slice(0, 6)]));
export default async function proof(page) {
  await page.getByTestId('section-board-view-wiring').click();
  const before = await rows(page);
  await drag(page, cell(page, 'Tap root'), page.getByTestId('wiring-board-free-pin-17'));
  await drag(page, cell(page, 'East root'), cell(page, 'Tap root'));          // joins GPIO 17
  await drag(page, cell(page, 'West leaves'), cell(page, 'Crown'), 'left');   // first on the GPIO 16 wire
  const after = await rows(page);
  return { before, after, error: await page.getByTestId('wiring-board-error').textContent().catch(() => '') };
}
