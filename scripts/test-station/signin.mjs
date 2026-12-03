#!/usr/bin/env node
// Sign the station's own test browser profile in to Studio, once.
//
//   npm run station:signin            open the profile so a person signs in
//   npm run station:signin -- --verify  check the saved sign-in still works
//
// The profile is a separate Chrome profile in ~/.lightweaver-test-station/
// chrome-profile, never your everyday Chrome. Tests that need a signed-in
// Studio open it with tests/harness/stationBrowser.ts.

import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const STATION_DIR = process.env.LW_STATION_DIR || join(homedir(), '.lightweaver-test-station');
const profile = join(STATION_DIR, 'chrome-profile');
const STUDIO = process.env.LW_STUDIO_URL || 'https://led.mandalacodes.com';
mkdirSync(profile, { recursive: true });

async function verify() {
  const { chromium } = createRequire(join(root, 'lightweaver/package.json'))('playwright');
  const context = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: true });
  try {
    const page = await context.newPage();
    await page.goto(STUDIO, { waitUntil: 'domcontentloaded' });
    const session = await page.evaluate(async () => {
      const res = await fetch('/api/account/session', { credentials: 'include' });
      return res.ok ? (await res.json()).session : null;
    });
    if (!session) return null;
    const cookies = await context.cookies(STUDIO);
    const cookie = cookies.find(c => c.name === '__Host-lightweaver_session');
    return { account: session.displayName || session.username || session.email || 'signed in', expires: cookie?.expires > 0 ? new Date(cookie.expires * 1000).toISOString() : null };
  } finally {
    await context.close();
  }
}

if (!process.argv.includes('--verify')) {
  process.stdout.write(`Opening the test profile. Sign in to Studio with Google, then quit that Chrome window (Cmd+Q).\n`);
  // A plain Chrome window, not an automated one, so Google accepts the sign-in.
  spawnSync('open', ['-n', '-W', '-a', 'Google Chrome', '--args', `--user-data-dir=${profile}`, '--no-first-run', STUDIO], { stdio: 'inherit' });
}
const result = await verify();
if (!result) {
  process.stdout.write('Not signed in. Run npm run station:signin and sign in in the window that opens.\n');
  process.exit(1);
}
writeFileSync(join(STATION_DIR, 'signed-in.json'), `${JSON.stringify(result)}\n`);
process.stdout.write(`Signed in as ${result.account}${result.expires ? `, until ${result.expires.slice(0, 10)}` : ''}.\n`);
