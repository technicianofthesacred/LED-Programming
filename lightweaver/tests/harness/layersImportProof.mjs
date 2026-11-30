// Imports a four-layer SVG the way the Import SVG button does and shows where the layers land.
const artwork = `
  <svg xmlns="http://www.w3.org/2000/svg" width="720mm" viewBox="0 0 720 340">
    <g id="outer" data-name="Outer ring"><path d="M 40 50 H 330" fill="none" stroke="white"/><path d="M 390 50 H 680" fill="none" stroke="white"/></g>
    <g id="branches" data-name="Branches"><path d="M 90 125 H 330" fill="none" stroke="white"/><path d="M 390 125 H 630" fill="none" stroke="white"/></g>
    <g id="trunk" data-name="Trunk"><path d="M 200 200 H 520" fill="none" stroke="white"/></g>
    <g id="roots" data-name="Roots"><path d="M 140 275 H 330" fill="none" stroke="white"/><path d="M 390 275 H 580" fill="none" stroke="white"/></g>
  </svg>`;
export default async function proof(page) {
  await page.evaluate(() => { localStorage.clear(); sessionStorage.setItem('lw_shot_seeded', '1'); localStorage.setItem('lw_layout_side_tab', 'layers'); });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.setInputFiles('input[accept=".svg"]', { name: 'four-layers.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(artwork) });
  await page.getByTestId('artwork-create-all-strips').click();
  await page.getByTestId('layout-tab-layers').click();
  await page.waitForTimeout(900);
  return page.evaluate(() => [...document.querySelectorAll('[data-testid="layers-panel"] [data-layer-ref]')].map(row =>
    `${'  '.repeat(Number(row.getAttribute('aria-level') || 1) - 1)}${row.querySelector('.lyr-name')?.textContent?.trim()} ${row.querySelector('.lyr-pin')?.textContent?.trim() || ''}`));
}
