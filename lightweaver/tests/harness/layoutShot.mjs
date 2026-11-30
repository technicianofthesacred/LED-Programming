// Local screenshot helper for the Layout workspace.
//   node tests/harness/layoutShot.mjs <tree|lotus> <desktop|phone> <out.png> [baseUrl] [screen]
// Loads a fixture artwork into browser storage and captures Layout (or another
// screen). It never reaches a physical card: card-range hosts are aborted.
import { chromium } from 'playwright';
import { PATTERNS_FIXTURES } from './patternsFixtures.mjs';

const [fixture = 'tree', size = 'desktop', out = 'layout.png', base = 'http://127.0.0.1:7341', screen = 'layout'] = process.argv.slice(2);
const viewport = size === 'phone' ? { width: 390, height: 844 } : { width: 1440, height: 900 };
const project = PATTERNS_FIXTURES[fixture]();
const browser = await chromium.launch();
const page = await browser.newPage({ viewport, deviceScaleFactor: process.env.LW_SHOT_SCALE ? Number(process.env.LW_SHOT_SCALE) : 1 });
await page.addInitScript(saved => {
  try {
    // Seed once per tab, so a script that navigates between screens keeps its edits.
    if (window.top !== window || sessionStorage.getItem('lw_shot_seeded')) return;
    localStorage.setItem('lw_autosave_v3', JSON.stringify(saved));
    localStorage.setItem('lw_layout_side_tab', 'layers');
    sessionStorage.setItem('lw_shot_seeded', '1');
  } catch { /* sandboxed preview frames have no storage */ }
}, project);
await page.route(/^https?:\/\/(?:lightweaver\.local|192\.168\.|10\.)/, route => route.abort());
const errors = [];
page.on('pageerror', error => errors.push(String(error)));
await page.goto(`${base}/#screen=${screen}`, { waitUntil: 'domcontentloaded' });
await page.locator(screen === 'layout' ? '.la' : '[data-testid="section-target-all"]').first().waitFor({ timeout: 30000 });
await page.waitForTimeout(1200);
let extra;
if (process.env.LW_SHOT_SCRIPT) extra = await (await import(process.env.LW_SHOT_SCRIPT)).default(page, { base, out });
await page.screenshot({ path: out, fullPage: process.env.LW_SHOT_FULL === '1' });
const metrics = await page.evaluate(() => ({
  overflowX: document.documentElement.scrollWidth > window.innerWidth,
  sideScrollH: document.querySelector('.la .side .la-mode-content')?.scrollHeight,
  sideClientH: document.querySelector('.la .side .la-mode-content')?.clientHeight,
}));
console.log(JSON.stringify({ fixture, size, out, metrics, errors, extra }));
await browser.close();
