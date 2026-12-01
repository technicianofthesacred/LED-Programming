import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';
import { testPort as port, testBaseURL } from './testPort.mjs';
import { guardLaunchOptions, guardTestIgnore } from './harness/networkGuard'; // no test reaches the physical card: see networkGuard.ts

// The phone lens, deliberately OUT of playwright.config.ts.
//
// The owner uses a phone, and a suite that only ever drove Desktop Chrome is how
// mobile-only defects shipped without a single red test — the inner-scroll-container
// overflow in Pattern Lab clipped the screen title on a phone while document
// scrollWidth stayed clean, so the standard overflow assertion never saw it.
// See todo/plans/patternlab-rebuild.md §7 Phase 1.
//
// It lives in its own config because `ci:browser-regression` runs `test:show` and
// `test:screen-recovery` WITHOUT `--project`, so every project declared in the main
// config runs implicitly. A phone profile there doubles desktop-era specs onto a
// device they were never written for. Same pattern as windowless-playwright.config.ts.
//
// Run it: npx playwright test --config tests/mobile-playwright.config.ts
//
// Converted and green on this profile: pattern-lab-isolation, -stateful, -handoff,
// -live-preview, -naming, -sleeping-phone and -tap-feedback (a locked phone and a
// tapped tile ARE the phone scenarios, so they belong on this lens above all). NOT yet converted: pattern-lab-authoring, -worker, -compatibility,
// and the rest of the suite — they assume the desktop two-pane layout and never open
// the mobile controls sheet, so their locators sit behind an inert boundary.
export default defineConfig({
  testIgnore: guardTestIgnore,
  // Absolute: configs that spread this one from another folder resolve relative paths from THEIR folder.
  globalTeardown: fileURLToPath(new URL('./harness/networkGuard.ts', import.meta.url)),
  testDir: '.',
  // Only the specs actually converted to work at both widths. Without this the
  // phone lens picks up all 57 spec files and reports ~700 tests, most of them
  // failing for a known reason (desktop-era locators behind the mobile sheet),
  // which makes a deliberate run worthless. ADD A FILE HERE as you convert it —
  // a green run should mean "the converted set genuinely works on a phone".
  testMatch: /(pattern-lab-(creative-flow|isolation|stateful|handoff|live-preview|naming|sleeping-phone|tap-feedback)|setup-phone)\.spec\.ts/,
  timeout: 60_000,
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
  expect: { timeout: 15_000 },
  use: {
    launchOptions: guardLaunchOptions,
    baseURL: testBaseURL,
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
    // Playwright runs webServer.command from the CONFIG's directory, and this
    // config lives in tests/. Without cwd, vite serves tests/ instead of the
    // app and every spec fails on a page that never mounted.
    cwd: '..',
    port,
    reuseExistingServer: !process.env.CI,
    timeout: 30000,
  },
  projects: [
    { name: 'Mobile Chrome', use: { ...devices['Pixel 5'] } },
  ],
});
