// Drives Wiring mode: type pixel counts with Tab, reverse, move a strip to a free pin, lock.
export default async function proof(page, { out }) {
  const steps = {};
  steps.mode = await page.getByTestId('mode-wiring').getAttribute('aria-pressed');
  const fields = page.locator('[data-testid^="wire-pixels-"]');
  await fields.nth(0).click();
  await page.keyboard.type('21');
  await page.keyboard.press('Tab');
  await page.keyboard.type('18');
  await page.keyboard.press('Tab');
  steps.focused = await page.evaluate(() => document.activeElement?.dataset?.testid);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(250);
  steps.counts = await fields.evaluateAll(nodes => nodes.slice(0, 4).map(node => node.value));
  await page.locator('[data-testid^="wire-reverse-"]').nth(2).click();
  // Drag the last strip onto free pin 17.
  const row = page.locator('[data-testid^="wire-strip-"]').last();
  const a = await row.boundingBox();
  const b = await page.getByTestId('wire-free-pin-17').boundingBox();
  await page.mouse.move(a.x + 120, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + 126, a.y + a.height / 2 - 8, { steps: 3 });
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(300);
  steps.pins = await page.locator('[data-testid^="wire-pin-"]').evaluateAll(nodes => nodes.map(node => node.innerText.replace(/\n/g, ' ')));
  await page.screenshot({ path: out.replace('.png', '-wiring.png') });
  await page.getByTestId('wire-lock').click();
  await page.waitForTimeout(200);
  steps.afterLock = await page.getByTestId('mode-arrange').getAttribute('aria-pressed');
  await page.screenshot({ path: out.replace('.png', '-arrange.png') });
  return steps;
}
