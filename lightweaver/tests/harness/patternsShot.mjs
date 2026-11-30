// Local screenshot helper for the Patterns workspace.
//   node tests/harness/patternsShot.mjs <tree|lotus> <desktop|phone> <out.png> [baseUrl]
// Loads a fixture artwork into browser storage and captures Patterns. It never
// reaches a physical card: card-range hosts are aborted.
import { chromium } from 'playwright';
import { PATTERNS_FIXTURES } from './patternsFixtures.mjs';

const [fixture = 'tree', size = 'desktop', out = 'patterns.png', base = 'http://127.0.0.1:5199'] = process.argv.slice(2);
const viewport = size === 'phone' ? { width: 390, height: 844 } : { width: 1440, height: 900 };
const project = PATTERNS_FIXTURES[fixture]();
const browser = await chromium.launch();
const page = await browser.newPage({ viewport, deviceScaleFactor: process.env.LW_SHOT_SCALE ? Number(process.env.LW_SHOT_SCALE) : 1 });
await page.addInitScript(saved => {
  localStorage.setItem('lw_autosave_v3', JSON.stringify(saved));
}, project);
await page.route(/^https?:\/\/(?:lightweaver\.local|192\.168\.|10\.)/, route => route.abort());
const errors = [];
page.on('pageerror', error => errors.push(String(error)));
await page.goto(`${base}/#screen=pattern`, { waitUntil: 'domcontentloaded' });
await page.getByTestId('section-target-all').waitFor({ timeout: 30000 });
await page.waitForTimeout(1200);
if (process.env.LW_SHOT_SCRIPT) await (await import(process.env.LW_SHOT_SCRIPT)).default(page);
await page.screenshot({ path: out, fullPage: process.env.LW_SHOT_FULL === '1' });
const metrics = await page.evaluate(() => ({
  scrollH: document.querySelector('.screen-scroll')?.scrollHeight,
  clientH: document.querySelector('.screen-scroll')?.clientHeight,
  overflowX: document.documentElement.scrollWidth > window.innerWidth,
  sections: document.querySelectorAll('[data-testid^="section-target-"]').length,
}));
console.log(JSON.stringify({ fixture, size, out, metrics, errors }));
await browser.close();
