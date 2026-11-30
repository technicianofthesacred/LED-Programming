// Lays screenshots side by side in one picture, for comparing looks.
//   node tests/harness/composeShots.mjs <out.png> <label=file.png> [label=file.png ...]
import { chromium } from 'playwright';
import fs from 'node:fs';

const [out, ...cells] = process.argv.slice(2);
const figures = cells.map(cell => {
  const at = cell.indexOf('=');
  const label = cell.slice(0, at);
  const data = fs.readFileSync(cell.slice(at + 1)).toString('base64');
  return `<figure style="margin:0"><figcaption style="padding:6px 2px">${label}</figcaption><img src="data:image/png;base64,${data}" style="width:600px;display:block"></figure>`;
});
const html = `<body style="margin:0;background:#111;font:600 15px system-ui;color:#ddd"><div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;padding:10px;width:1220px">${figures.join('')}</div></body>`;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1240, height: 900 }, deviceScaleFactor: 2 });
await page.setContent(html);
await page.screenshot({ path: out, fullPage: true });
await browser.close();
