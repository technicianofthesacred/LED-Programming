// Drives Wiring mode: type pixel counts with Tab, reverse, move a strip to a free pin, lock.
export default async function proof(page, { out }) {
  const steps = {};
  steps.mode = await page.getByTestId('mode-wiring').getAttribute('aria-selected');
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
  // Reverse lives on the artwork beside the picked strip's LED 1.
  await page.locator('[data-testid^="wire-strip-"] .lyr-name').nth(2).click();
  await page.getByTestId('reverse-chip').click();
  // Drag the last strip onto free pin 17.
  const row = page.locator('[data-testid^="wire-strip-"]').last();
  const a = await row.boundingBox();
  await page.mouse.move(a.x + 120, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + 126, a.y + a.height / 2 - 8, { steps: 3 });
  // Unused GPIOs appear only while a strip is being dragged.
  const b = await page.getByTestId('wire-free-pin-17').boundingBox();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 });
  await page.screenshot({ path: out.replace('.png', '-dragging.png') });
  await page.mouse.up();
  await page.waitForTimeout(300);
  steps.pins = await page.locator('[data-testid^="wire-pin-"]').evaluateAll(nodes => nodes.map(node => node.innerText.replace(/\n/g, ' ')));
  // Split the first strip with the scissors.
  await page.locator('[data-testid^="wire-strip-"]').first().click();
  await page.getByTestId('wire-split').click();
  await page.waitForTimeout(300);
  steps.afterSplit = await page.locator('[data-testid^="wire-strip-"]').evaluateAll(nodes => nodes.slice(0, 3).map(node => node.querySelector('.lyr-name')?.textContent + ' ' + node.querySelector('input')?.value));
  await page.screenshot({ path: out.replace('.png', '-wiring.png') });
  await page.getByTestId('wire-lock').click();
  await page.waitForTimeout(200);
  steps.afterLock = await page.getByTestId('mode-wiring').getAttribute('aria-selected');
  await page.screenshot({ path: out.replace('.png', '-arrange.png') });
  return steps;
}
