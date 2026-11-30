// Drives the Sections board the way a hand would, then opens Patterns.
// Used with layoutShot.mjs through LW_SHOT_SCRIPT; talks to no card.
const cell = (page, name) => page.locator('.lsb-cell-body', { hasText: new RegExp(`^${name}`) }).first();
const label = (page, name) => page.locator('.lsb-group-label', { hasText: name }).first();
async function drag(page, from, to, where = 'left') {
  const a = await from.boundingBox();
  const b = await to.boundingBox();
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + a.width / 2 + 10, a.y + a.height / 2 + 4, { steps: 3 });
  const x = where === 'left' ? b.x + 6 : where === 'right' ? b.x + b.width - 6 : b.x + b.width / 2;
  const y = where === 'top' ? b.y + 4 : b.y + b.height / 2;
  await page.mouse.move(x, y, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(150);
}
const names = page => page.evaluate(() => [...document.querySelectorAll('.lsb-group')].map(group =>
  [group.getAttribute('aria-label'), [...group.querySelectorAll('.lsb-cell-body strong')].map(node => node.textContent)]));

export default async function proof(page, { base, out }) {
  const piece = process.env.LW_PIECE || 'tree';
  if (piece === 'tree') {
    await drag(page, label(page, 'Roots'), label(page, 'Canopy'), 'top');       // a whole group moves up
    await drag(page, cell(page, 'West leaves'), cell(page, 'Crown'), 'left');   // a section moves within its group
    await cell(page, 'Crown').dblclick();
    await page.locator('.lsb-name-field').fill('Crown light');
    await page.keyboard.press('Enter');
  } else {
    await cell(page, 'Petal 01').click();
    await cell(page, 'Petal 04').click({ modifiers: ['Shift'] });
    await cell(page, 'Petal 07').click({ modifiers: ['Shift'] });
    await page.getByTestId('section-board-group').click();
    await page.locator('.lsb-name-field').fill('Corners');
    await page.keyboard.press('Enter');
    await drag(page, cell(page, 'Petal 10'), label(page, 'Corners'), 'centre'); // a section joins a group
    await drag(page, label(page, 'Corners'), page.locator('.lsb-group').first(), 'top');
  }
  await page.waitForTimeout(300);
  const layout = await names(page);
  await page.screenshot({ path: out.replace('.png', '-layout.png') });
  await page.goto(`${base}/#screen=pattern`);
  await page.getByTestId('section-target-all').waitFor({ timeout: 30000 });
  await page.waitForTimeout(1200);
  const patterns = await page.evaluate(() => [...document.querySelectorAll('.pm-section-group')].map(group =>
    [group.getAttribute('aria-label'), [...group.querySelectorAll('.pm-section-identity strong')].map(node => node.textContent)]));
  return { same: JSON.stringify(layout) === JSON.stringify(patterns), layout: layout.slice(0, 5), patterns: patterns.slice(0, 5) };
}
