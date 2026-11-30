// Imports a two-layer SVG the way the Import SVG button does and shows where the layers land.
const artwork = `
  <svg xmlns="http://www.w3.org/2000/svg" width="720mm" viewBox="0 0 720 340">
    <g id="front" data-name="Front">
      <path d="M 40 50 H 210 m 65 60 h 170" fill="none" stroke="white"/>
      <path d="M 470 170 H 665" fill="none" stroke="white"/>
    </g>
    <g id="back" data-name="Back">
      <path d="M 65 260 H 610" fill="none" stroke="white"/>
    </g>
  </svg>`;
export default async function proof(page) {
  await page.evaluate(() => { localStorage.clear(); sessionStorage.setItem('lw_shot_seeded', '1'); });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.setInputFiles('input[accept=".svg"]', { name: 'two-layers.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(artwork) });
  await page.getByTestId('artwork-create-all-strips').click();
  await page.getByTestId('layout-tab-layers').click();
  await page.waitForTimeout(800);
  return page.evaluate(() => [...document.querySelectorAll('.lyr-strip')].map(row =>
    [row.querySelector('.lyr-name')?.textContent, row.querySelector('.lyr-pin')?.textContent, row.querySelector('.lyr-count')?.value]));
}
