import { chromium } from 'playwright';
import fs from 'node:fs';
const S = process.argv[2];
const img = n => 'data:image/png;base64,' + fs.readFileSync(`${S}/led-${n}.png`).toString('base64');
const cells = [['now','Now'],['chip','A. Chips'],['bead','B. Beads'],['tube','C. Light bars']];
const html = `<body style="margin:0;background:#111;font:600 15px system-ui;color:#ddd"><div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;padding:10px;width:1220px">${cells.map(([n,l])=>`<figure style="margin:0"><figcaption style="padding:6px 2px">${l}</figcaption><img src="${img(n)}" style="width:600px;display:block"></figure>`).join('')}</div></body>`;
const b = await chromium.launch(); const p = await b.newPage({ viewport: { width: 1240, height: 1140 }, deviceScaleFactor: 2 });
await p.setContent(html); await p.screenshot({ path: `${S}/led-options.png`, fullPage: true }); await b.close();
