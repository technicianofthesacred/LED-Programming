export default async function run(page) {
  const total = () => page.getByTestId('wire-total-leds').inputValue();
  const rows = () => page.locator('[data-testid^="wire-strip-"]').evaluateAll(nodes => nodes.slice(0, 5).map(node => node.querySelector('.lyr-name')?.textContent + ' ' + node.querySelector('input')?.value));
  const out = { t0: await total(), r0: await rows() };
  await page.locator('[data-testid^="wire-strip-"]').first().click();
  await page.getByTestId('wire-split').click();
  await page.waitForTimeout(400);
  out.t1 = await total(); out.r1 = await rows();
  const f = page.locator('[data-testid^="wire-pixels-"]').first();
  await f.click(); await page.keyboard.type('12'); await page.keyboard.press('Enter'); await page.waitForTimeout(300);
  out.t2 = await total(); out.r2 = await rows();
  out.alert = await page.locator('[role="alert"]').allTextContents();
  return out;
}
