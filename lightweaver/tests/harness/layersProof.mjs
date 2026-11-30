// Drives the Layers panel the way a hand would. Used with layoutShot.mjs through
// LW_SHOT_SCRIPT; talks to no card.
const row = (page, name) => page.locator('.lyr-strip', { hasText: name }).first();
async function drag(page, from, to, where = 'centre') {
  const a = await from.boundingBox();
  const b = await to.boundingBox();
  await page.mouse.move(a.x + 120, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + 128, a.y + a.height / 2 + 8, { steps: 3 });
  const y = where === 'top' ? b.y + 4 : where === 'bottom' ? b.y + b.height - 4 : b.y + b.height / 2;
  await page.mouse.move(b.x + 120, y, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(150);
}
const tree = page => page.evaluate(() => ({
  grouping: document.querySelector('.lyr-grouping[aria-pressed="true"]')?.textContent,
  folders: [...document.querySelectorAll('.lyr-folder')].map(folder => [
    folder.querySelector('.lyr-folder-name')?.textContent,
    [...folder.querySelectorAll('.lyr-rows > li')].map(node => node.matches('.lyr-divider') ? '-- mirror --' : node.querySelector('.lyr-name')?.textContent)]),
  loose: document.querySelectorAll('.lyr-loose .lyr-strip').length,
}));

export default async function proof(page, { out }) {
  const steps = [];
  // A folder from three selected strips, named in place.
  await row(page, 'Crown').click();
  await row(page, 'Tap root').click({ modifiers: ['Shift'] });
  await row(page, 'Heartwood').click({ modifiers: ['Shift'] });
  await page.getByTestId('layer-new-folder').click();
  await page.locator('.lyr-name-field').fill('Centre line');
  await page.keyboard.press('Enter');
  // Drag another strip in, then reorder inside the folder.
  await drag(page, row(page, 'Upper left'), page.locator('.lyr-folder-head').first());
  await drag(page, row(page, 'Upper left'), row(page, 'Crown'), 'top');
  steps.push(await tree(page));
  await page.locator('.lyr-mirror').first().click();
  // Slide the divider up one row: one strip above, three mirroring below.
  await drag(page, page.locator('.lyr-divider').first(), row(page, 'Crown'), 'top');
  steps.push(await tree(page));
  await page.locator('[data-testid="layout-preview-play"]').click().catch(() => {});
  await page.waitForTimeout(900);
  await page.screenshot({ path: out.replace('.png', '-a.png') });
  // A second grouping starts as a copy; change it and switch back.
  await page.getByTestId('grouping-add').click();
  await drag(page, row(page, 'Heartwood'), page.locator('[data-layer-loose]'), 'bottom');
  await page.locator('.lyr-mirror').first().click();
  steps.push(await tree(page));
  await page.waitForTimeout(600);
  await page.screenshot({ path: out.replace('.png', '-b.png') });
  await page.getByTestId('grouping-g1').click();
  steps.push(await tree(page));
  return steps;
}
