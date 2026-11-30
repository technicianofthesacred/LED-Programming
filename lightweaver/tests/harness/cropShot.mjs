// Cuts a rectangle out of a screenshot.
//   node tests/harness/cropShot.mjs <in.png> <out.png> <x> <y> <w> <h>   (image pixels)
import { chromium } from 'playwright';
import fs from 'node:fs';

const [input, out, x, y, w, h] = process.argv.slice(2);
const data = fs.readFileSync(input).toString('base64');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: Number(w), height: Number(h) } });
await page.setContent(`<body style="margin:0;overflow:hidden"><img src="data:image/png;base64,${data}" style="position:absolute;left:-${x}px;top:-${y}px"></body>`);
await page.screenshot({ path: out });
await browser.close();
