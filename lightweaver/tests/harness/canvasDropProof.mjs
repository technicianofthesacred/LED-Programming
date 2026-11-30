// Drops a pattern swatch straight onto the LEDs of a strip on the artwork.
export default async function proof(page, { out }) {
  const steps = {};
  await page.getByTestId('mode-arrange').click();
  const led = await page.locator('[data-testid="strip-led-strip-1-9"] circle').first().boundingBox();
  const a = await page.getByTestId('pattern-swatch-fire').boundingBox();
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + a.width / 2 - 9, a.y + a.height / 2 + 9, { steps: 3 });
  await page.mouse.move(led.x + led.width / 2, led.y + led.height / 2, { steps: 12 });
  await page.waitForTimeout(120);
  steps.halo = await page.locator('.lw-pattern-drop-halo').count();
  await page.screenshot({ path: out.replace('.png', '-hover.png') });
  await page.mouse.up();
  await page.waitForTimeout(200);
  steps.landed = await page.locator('.lw-pattern-landed').count();
  await page.screenshot({ path: out.replace('.png', '-landed.png') });
  await page.waitForTimeout(900);
  steps.effect = await page.locator('[data-layer-ref="strip:strip-1"] [data-testid^="layer-effect-"]').getAttribute('data-pattern');
  steps.playing = await page.getByTestId('layout-preview-play').textContent().catch(() => null);
  steps.toolbar = await page.locator('.la-toolbar-end button').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')));
  await page.screenshot({ path: out.replace('.png', '-after.png') });
  return steps;
}
