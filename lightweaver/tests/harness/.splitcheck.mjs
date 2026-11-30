const artwork = `<svg xmlns="http://www.w3.org/2000/svg" width="720mm" viewBox="0 0 720 340"><g id="a" data-name="Outer"><path d="M 40 50 H 330" fill="none" stroke="white"/><path d="M 390 50 H 680" fill="none" stroke="white"/></g><g id="b" data-name="Inner"><path d="M 90 125 H 630" fill="none" stroke="white"/></g></svg>`;
export default async function run(page) {
  await page.evaluate(() => { localStorage.clear(); sessionStorage.setItem('lw_shot_seeded', '1'); localStorage.setItem('lw_layout_side_tab', 'layers'); });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.setInputFiles('input[accept=".svg"]', { name: 'x.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(artwork) });
  await page.getByTestId('artwork-create-all-strips').click();
  await page.waitForTimeout(500);
  await page.getByTestId('mode-wiring').click();
  const read = () => page.locator('[data-testid^="wire-strip-"]').evaluateAll(nodes => nodes.map(node => node.querySelector('.lyr-name')?.textContent + ' ' + node.querySelector('input')?.value));
  const before = await read();
  const total0 = await page.getByTestId('wire-total-leds').inputValue();
  await page.locator('[data-testid^="wire-strip-"]').first().click();
  await page.getByTestId('wire-split').click();
  await page.waitForTimeout(400);
  return { before, after: await read(), total0, total1: await page.getByTestId('wire-total-leds').inputValue() };
}
