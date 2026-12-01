import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';
import { testPort as port, testBaseURL } from './tests/testPort.mjs';
import { guardLaunchOptions, guardTestIgnore } from './tests/harness/networkGuard'; // no test reaches the physical card: see networkGuard.ts
export default defineConfig({
  testIgnore: guardTestIgnore,
  // Absolute: configs that spread this one from another folder resolve relative paths from THEIR folder.
  globalTeardown: fileURLToPath(new URL('./tests/harness/networkGuard.ts', import.meta.url)),
  testDir: './tests',
  // A flake used to be a hard stop. Because the Tests workflow gates Deploy
  // site, one wobbling test on main cancelled the deploy silently — the change
  // was merged, not live, and nothing said so. It happened twice in one day on
  // three DIFFERENT tests, so waiting to fix every race before shipping is not
  // a plan.
  //
  // On CI a test now gets two retries. A genuine break fails all three attempts
  // and still stops the lane; a wobble is reported as `flaky` and the run goes
  // green, so the deploy is not held hostage by one bad sample. Locally there
  // are no retries, so a race is loud while you are the one writing it.
  //
  // `flaky` in the CI summary is not noise to scroll past. It is the register
  // of races still to fix; the two already fixed (pattern-lab geometry, the
  // top-bar import Escape) were both found this way.
  retries: process.env.CI ? 2 : 0,
  maxFailures: process.env.LW_BROWSER_FAIL_FAST === 'true' ? 1 : 0,
  reporter: process.env.LW_BROWSER_FAIL_FAST === 'true' ? 'list' : undefined,
  timeout: 60_000,
  // The canonical release suite runs hundreds of browser scenarios serially.
  // Keep assertions tolerant of transient host load while individual actions
  // retain Playwright's normal timeouts and still fail closed.
  expect: { timeout: 15_000 },
  use: {
    launchOptions: guardLaunchOptions,
    trace: process.env.LW_BROWSER_FAIL_FAST === 'true' ? 'retain-on-failure' : 'off',
    baseURL: testBaseURL,
    // Keep same-origin API fixtures authoritative even if a developer has a
    // previously installed Studio service worker in a reused browser profile.
    serviceWorkers: 'block',
  },
  webServer: {
    command: `npx vite --port ${port} --strictPort`,
    // About 60 specs written before the Wiring and Arrange panel still expect
    // Layout to open on the older inspector. This keeps that true for the test
    // server only; owners (npm run dev, production) open on Wiring or Arrange.
    // Move those specs over file by file, then delete this line (TODO.md,
    // "Layout legacy inspector").
    env: { ...(process.env as Record<string, string>), VITE_LW_LAYOUT_LEGACY_INSPECTOR: '1', VITE_LW_TEST_SERVER: '1' },
    port,
    // Safe to reuse: the port is derived from this checkout's path, so any
    // server already on it belongs to this workspace. See tests/testPort.mjs.
    reuseExistingServer: !process.env.CI,
    timeout: 30000,
  },
  // Desktop only. A phone profile deliberately does NOT live here: two scripts
  // in ci:browser-regression (`test:show`, `test:screen-recovery`) run playwright
  // WITHOUT --project, so any project added to this file is picked up
  // implicitly and runs specs never written for it. Adding Pixel 5 here failed
  // browser regression on four show-screen tests that click controls sitting behind
  // the mobile drawer. The phone lens lives in tests/mobile-playwright.config.ts
  // and is run deliberately, never implicitly.
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
  ],
});
