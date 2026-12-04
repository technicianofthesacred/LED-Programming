// Journey continuity — docs/plans/2026-09-05-unified-card-journey.md, J01–J14.
//
// The card-state-matrix suite proves three things per cell, each cell its own
// fresh card. This suite proves something the matrix cannot: that ONE
// simulated card carried across clicks, a lost reply, a reload and a wiring
// probation still agrees with itself — the shared setup journey
// (src/lib/setupJourney.js via src/hooks/useSetupJourney.js) gives the same
// verdict to Card Home's ladder (`[data-testid="setup-journey"]`) and the
// working-screen chip (`[data-testid="setup-journey-chip"]`) throughout.
//
// Every test titles itself with the J id from the plan's acceptance table so a
// failure names the scenario it blocks.
import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { createCardSimulator, seedWiringDivergedProject, type CardSimulator } from './harness/cardSimulator';
import {
  cardState,
  MATRIX_CARD_ID,
  MATRIX_PROJECT_ID,
  MATRIX_BUILD_ID,
  MATRIX_FIRMWARE_VERSION,
  MATRIX_PATTERNS,
  OTHER_PROJECT_ID,
  type CardStateSpec,
} from './harness/cardStates';
import { installHttpsStudio, STUDIO_ORIGIN } from './harness/bridgeTransport';
import { testBaseURL } from './testPort.mjs';
import { CARD_LINK_DIRECT_PING_INTERVAL_MS } from '../src/lib/cardLink.js';
import { cardProjectFingerprint } from '../src/lib/cardProjectResolver.js';
import { createDefaultProject, migrateProject } from '../src/lib/projectModel.js';
import { prepareCardDeployment } from '../src/lib/cardDeployment.js';

// ---------------------------------------------------------------------------
// Shared boot/read helpers — same conventions as card-state-matrix.spec.ts,
// kept local because that file exports only its fixtures, not its helpers.
// ---------------------------------------------------------------------------

/** A browser that has met this card before but holds no project of its own —
 * the exact fixture card-state-matrix.spec.ts calls 'remembers-card'. */
async function seedKnownCard(page: Page, cardId = MATRIX_CARD_ID) {
  await page.addInitScript(({ id, firmwareVersion, buildId }) => {
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({ version: 1, id, firmwareVersion, buildId }));
    localStorage.setItem('lw_card_host', 'lightweaver.local');
    localStorage.setItem('lw_chip_card_host', 'lightweaver.local');
  }, { id: cardId, firmwareVersion: MATRIX_FIRMWARE_VERSION, buildId: MATRIX_BUILD_ID });
}

/**
 * A browser with real, unrelated work open — must never be silently replaced.
 *
 * card-state-matrix.spec.ts's own 'other-project-open' fixture writes this
 * same shape WITHOUT a `version` field and WITHOUT `portRoles`. Two separate
 * gaps that fixture never trips, both found running this suite:
 *
 * 1. `migrateProject` (src/lib/projectModel.js) requires `version ===
 *    PROJECT_VERSION` (or the legacy 1/2) to accept a saved project at all —
 *    a version-less payload is silently discarded and Studio boots the fresh
 *    default project instead. `version: 3` below fixes that.
 * 2. Even with a valid version, `adoptWiringFromCard` in lw-setup.jsx runs
 *    unconditionally on every card read (not gated behind the "adopt by
 *    default" effect's same-project-or-untouched check) and calls
 *    `applyCardParts`, which — whenever `replaceProject` exists and the card
 *    reports any strips — REPLACES THE WHOLE PROJECT, including its `id`,
 *    with `confirmDiscard: () => true` (unconditional). Its only guard is
 *    `alreadyDescribed`: whether `currentProject.portRoles` already names a
 *    strip. A project with real layout content but nothing yet in
 *    `portRoles` gets silently replaced — id and all — by the FIRST card it
 *    meets, matching neither this project nor asking first. See the
 *    acceptance ledger's risk entry. `portRoles` below describes the strip so
 *    this test exercises what it is actually named for (the resolution
 *    offer), not this separate silent-replace gap.
 */
async function seedOtherProjectOpen(page: Page) {
  await seedKnownCard(page);
  await page.addInitScript(() => {
    localStorage.setItem('lw_autosave_v3', JSON.stringify({
      version: 3,
      id: 'lwproj-open-work',
      name: 'Open work',
      portRoles: [{ pin: 21, role: 'strip', pixelCount: 60, controlKind: '' }],
      layout: { starterPending: false, strips: [{ id: 'strip-a', pixels: 60, pin: 21 }] },
    }));
  });
}

async function boot(page: Page, spec: CardStateSpec, hash: string, seed: (page: Page) => Promise<void>, card?: CardSimulator) {
  const sim = card || createCardSimulator(spec);
  await sim.install(page);
  await seed(page);
  await page.goto(hash, { waitUntil: 'domcontentloaded' });
  return sim;
}

async function linkState(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const { getSharedCardLink } = await import('/src/lib/cardLink.js');
    return String(getSharedCardLink().getState()?.state || '');
  });
}

const CONNECTED = /^connected-(direct|bridge)$/;
const CONNECT_BUDGET_MS = 15000;

/** A — settle on 'connected-*' with zero clicks, the return-visit contract. */
async function waitConnectedUnaided(page: Page, note: string) {
  await expect.poll(() => linkState(page), { timeout: CONNECT_BUDGET_MS, intervals: [250] })
    .toMatch(CONNECTED, { message: note } as never);
}

function patternTile(page: Page, patternId: string) {
  return page.locator(`.pm-cards .pmcard[data-pattern-id="${patternId}"]`);
}

async function visibleAlerts(page: Page): Promise<string[]> {
  const alerts = await page.getByRole('alert').all();
  const raised: string[] = [];
  for (const alert of alerts) {
    if (await alert.isVisible()) raised.push(((await alert.textContent()) || '').trim().slice(0, 120));
  }
  return raised;
}

function journeyLocator(page: Page) {
  return page.getByTestId('setup-journey');
}

function chipLocator(page: Page) {
  return page.getByTestId('setup-journey-chip');
}

// ---------------------------------------------------------------------------
// J02 — existing configured card, return visit.
//
// A browser that already knows this card (card identity only — no project of
// its own, exactly the 'remembers-card' fixture) meets a card holding a real,
// matching project. Recognize the installation, keep it recognized across a
// reload, and never show the working-screen reminder again.
// ---------------------------------------------------------------------------
test('[J02] a returning browser recognizes the installed project without re-onboarding', async ({ page }) => {
  const spec = cardState('installed-match');
  const card = await boot(page, spec, '/', seedKnownCard);
  await waitConnectedUnaided(page, 'J02 initial connect');

  // The returning browser remembers the card, not its project, and holds only
  // the untouched starter. The card is where browsers meet: with no owner work
  // to protect, Studio opens the card's project by itself, with no press.
  await expect(
    journeyLocator(page),
    'a browser holding only the starter picks up the card project unaided',
  ).toHaveAttribute('data-journey-complete', 'true', { timeout: CONNECT_BUDGET_MS });
  // Never a "draft differs" line about work the owner did not make.
  await expect(page.getByTestId('card-installed-home')).not.toContainText('differs');

  // The reconstructed card copy must still disclose that it lacks the
  // original artwork rather than silently appearing as a complete saved file.
  await page.getByTestId('topbar-projects').click();
  await expect(page.getByTestId('projects-panel')).toBeVisible();
  await expect(page.getByTestId('projects-association')).toHaveText('Card copy (partial — no artwork)');

  // Opening the card copy updates the live project immediately, while its
  // browser autosave is debounced. Reload only after that replacement is on
  // disk; the reload assertion below still proves the saved journey resumes.
  await expect.poll(() => page.evaluate(() => {
    try { return JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null')?.id; }
    catch { return null; }
  })).toBe(MATRIX_PROJECT_ID);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitConnectedUnaided(page, 'J02 after reload');
  await expect(
    journeyLocator(page),
    'a reload of a completed installation must not restart onboarding',
  ).toHaveAttribute('data-journey-complete', 'true', { timeout: CONNECT_BUDGET_MS });

  await page.goto('/#screen=pattern', { waitUntil: 'domcontentloaded' });
  await waitConnectedUnaided(page, 'J02 patterns entry');
  await expect(
    chipLocator(page),
    'the working-screen chip must not appear once setup is complete',
  ).toHaveCount(0);

  const target = MATRIX_PATTERNS.find(pattern => pattern.id !== spec.currentId) || MATRIX_PATTERNS[0];
  await patternTile(page, target.id).click();
  await card.waitForPlaying(target.id, 5000);
});

// ---------------------------------------------------------------------------
// J02 (negative) — a different card project must never silently replace real
// open work. The offer to resolve it must be visible, and the open project
// must still be exactly what it was.
// ---------------------------------------------------------------------------
test('[J02] a card holding a different project never silently replaces open work', async ({ page }) => {
  const spec = cardState('installed-different');
  await boot(page, spec, '/', seedOtherProjectOpen);
  await waitConnectedUnaided(page, 'J02 negative connect');

  const readOpenId = () => page.evaluate(() => {
    try { return JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}')?.id || ''; }
    catch { return ''; }
  });
  expect(await readOpenId(), 'Studio replaced the owner’s open work without being asked').toBe('lwproj-open-work');

  const offer = page.locator(
    '[data-testid="installed-project-open"]',
  );
  await expect(
    offer.first(),
    'a card holding a project Studio has never seen must offer a real choice, not silence',
  ).toBeVisible({ timeout: CONNECT_BUDGET_MS });

  // The explicit installed-project offer must leave the open work unchanged.
  expect(await readOpenId(), 'Studio replaced the owner’s open work without being asked').toBe('lwproj-open-work');

  expect(spec.projectId, 'fixture sanity: installed-different must actually differ').toBe(OTHER_PROJECT_ID);
});

// ---------------------------------------------------------------------------
// J02 (F8) — bare root for a returning owner. `bootstrapFirstRunSetupRoute`
// used to force `#screen=card&section=setup` on every empty hash, even for a
// browser holding a saved project that is already complete for the exact
// card it remembers — "Existing installation verified → Open patterns; do
// not rerun setup merely because Studio reopened." The section a bare hash
// resolves to is decided from the saved project (src/lib/studioRoute.js
// `bareRouteFor`) before the card is ever probed, so this asserts the hash
// itself immediately on `domcontentloaded` — then, once the connection
// settles, that the shared journey independently agrees the install is
// complete (data-journey-complete), which is what actually collapses the
// ladder inside Card Home (see [T6] in card-state-matrix.spec.ts — Card Home
// is one page whose content follows the journey, not the URL section).
// ---------------------------------------------------------------------------
async function seedReturningOwnerWithCompleteProject(page: Page, spec: CardStateSpec, projectOverride?: Record<string, any>) {
  const savedProject = projectOverride || {
    version: 3,
    id: spec.projectId,
    name: 'Matrix piece',
    layout: {
      starterPending: false,
      strips: [{ id: 'strip-1', pixels: [], pixelCount: spec.pixels, pin: spec.pin }],
      wiring: {
        verified: true,
        runs: [{ id: 'strip-1', type: 'strip', verified: true, physicalDirection: 'source-forward' }],
      },
    },
    portRoles: [{ port: 'out1', role: 'strip', pin: spec.pin, pixelCount: spec.pixels }],
    devices: {
      standaloneController: {
        led: { colorOrder: 'GRB', colorOrderConfirmed: true, confirmedColorOrder: 'GRB' },
      },
    },
  };
  const studioFingerprint = projectOverride
    ? cardProjectFingerprint(migrateProject(savedProject))
    : spec.projectFingerprint;
  await page.addInitScript(({ id, firmwareVersion, buildId, project, savedProject, studioFingerprint }) => {
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({ version: 1, id, firmwareVersion, buildId }));
    localStorage.setItem('lw_card_host', 'lightweaver.local');
    localStorage.setItem('lw_chip_card_host', 'lightweaver.local');
    localStorage.setItem('lw_autosave_v3', JSON.stringify(savedProject));
    // The exact record a real install writes (projectLifecycle.js
    // `lifecycleRecordFromState`): this card, this revision, this fingerprint.
    localStorage.setItem('lw_project_lifecycle_v1', JSON.stringify({
      version: 2,
      dirty: false,
      persistedDestination: null,
      installation: {
        cardId: id,
        projectRevision: project.projectRevision,
        projectFingerprint: project.projectFingerprint,
        studioFingerprint,
      },
    }));
  }, {
    id: MATRIX_CARD_ID,
    firmwareVersion: MATRIX_FIRMWARE_VERSION,
    buildId: MATRIX_BUILD_ID,
    project: {
      projectId: spec.projectId,
      projectRevision: spec.projectRevision,
      projectFingerprint: spec.projectFingerprint,
    },
    savedProject,
    studioFingerprint,
  });
}

test('[J02] a bare URL for a returning owner with a complete saved project lands on Card Home overview', async ({ page }) => {
  const spec = cardState('installed-match');
  const exact = exactInstalledProjectCard(spec);
  const card = await boot(
    page, spec, '/', p => seedReturningOwnerWithCompleteProject(p, spec, exact.project), exact.card,
  );

  // Decided before the card is ever probed — a saved project already
  // installed on the exact card Studio remembers must not be routed back
  // through the setup ladder just because Studio reopened.
  await expect.poll(() => page.evaluate(() => window.location.hash), {
    message: 'a returning owner with a complete saved project must land on the overview section, not be forced into setup',
  }).toBe('#screen=card&section=overview');

  await waitConnectedUnaided(page, 'F8 returning-owner connect');
  await expect(
    journeyLocator(page),
    'a saved project already installed on the card it names must read as setup-complete without a click',
  ).toHaveAttribute('data-journey-complete', 'true', { timeout: CONNECT_BUDGET_MS });

  expect(card.unhandled, 'Studio called a card endpoint the simulator does not model').toEqual([]);
});

test('[J02] a bare URL with nothing remembered still lands on the setup ladder', async ({ page }) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect.poll(() => page.evaluate(() => window.location.hash), {
    message: 'a fresh browser must still be walked through setup on a bare hash',
  }).toBe('#screen=card&section=setup');
});

// ---------------------------------------------------------------------------
// J13 — every setup surface agrees during an active light test, and agrees
// again once the card's own probation clock ends it without anyone confirming.
// ---------------------------------------------------------------------------
test('[J13] every setup surface agrees on an active light test, and agrees again once it ends', async ({ page }) => {
  const spec = cardState('installed-match');
  const card = createCardSimulator(spec);
  card.beginWiringTest();
  await boot(page, spec, '/#screen=pattern', seedKnownCard, card);
  await waitConnectedUnaided(page, 'J13 patterns entry');

  await expect(
    chipLocator(page),
    'the working-screen chip must show the live light test',
  ).toHaveAttribute('data-journey-task', 'confirm-visible-lights', { timeout: CONNECT_BUDGET_MS });
  await expect(chipLocator(page)).toHaveAttribute('data-journey-complete', 'false');

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await waitConnectedUnaided(page, 'J13 card home');
  await expect(
    journeyLocator(page),
    'Card Home must show the same live light test the chip showed',
  ).toHaveAttribute('data-journey-task', 'confirm-visible-lights', { timeout: CONNECT_BUDGET_MS });
  await expect(journeyLocator(page)).toHaveAttribute('data-journey-complete', 'false');
  // The detected-state panel below the ladder must yield to the identity
  // row's "Testing lights" line purely from the shared journey — this page
  // no longer learns the wiring test is active from a Setup prop callback
  // (blueprint H3's retired `onWiringTestActiveChange`).
  await expect(
    page.getByTestId('card-detected-state'),
    'the detected-state panel must not repeat a live light test the identity row already states',
  ).toHaveCount(0);

  // The card's own probation clock elapses with nobody confirming or rolling
  // back — exactly what firmware does on its own.
  await card.expireWiringProbation();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitConnectedUnaided(page, 'J13 card home after expiry');
  await expect(
    journeyLocator(page),
    'Card Home must stop asking to confirm a light test that has already ended',
  ).not.toHaveAttribute('data-journey-task', 'confirm-visible-lights', { timeout: CONNECT_BUDGET_MS });

  await page.goto('/#screen=pattern', { waitUntil: 'domcontentloaded' });
  await waitConnectedUnaided(page, 'J13 patterns after expiry');
  const chipCount = await chipLocator(page).count();
  if (chipCount > 0) {
    await expect(
      chipLocator(page),
      'the chip must stop asking to confirm a light test that has already ended',
    ).not.toHaveAttribute('data-journey-task', 'confirm-visible-lights');
  }
});

// ---------------------------------------------------------------------------
// C3 — blueprint H8's diagnostic trail. A changed setup-journey task leaves
// one line in the connection log (src/lib/journeyTrail.js via
// src/hooks/useSetupJourney.js, appended through the shared bounded journal
// in src/lib/cardLinkJournal.js), and that line survives a reload the same
// way the journey verdict itself does — it lives in the same localStorage the
// journey's own evidence is read from, not in memory.
// ---------------------------------------------------------------------------
test('[C3] a live light test writes a diagnostic line to the connection log, and it survives a reload', async ({ page }) => {
  const spec = cardState('installed-match');
  const card = createCardSimulator(spec);
  card.beginWiringTest();
  await boot(page, spec, '/#screen=card', seedKnownCard, card);
  await waitConnectedUnaided(page, 'C3 card home');
  await expect(
    journeyLocator(page),
    'the shared journey must show the live light test before the log can have recorded it',
  ).toHaveAttribute('data-journey-task', 'confirm-visible-lights', { timeout: CONNECT_BUDGET_MS });

  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitConnectedUnaided(page, 'C3 card home after reload');
  await page.goto('/#screen=card&section=support', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Connection log', exact: true }).click();
  await expect(
    page.getByTestId('connection-log-text'),
    'the diagnostic line naming the light-test task must be in the connection log after a reload',
  ).toHaveValue(/confirm-visible-lights/, { timeout: CONNECT_BUDGET_MS });
});

// ---------------------------------------------------------------------------
// J05 — a first reconnect that has to retry, then a reply lost after the card
// genuinely applied the write. Neither may cost a click, and the lost reply
// must never turn into a duplicate command.
// ---------------------------------------------------------------------------
test('[J05] a slow reconnect settles unaided, and a lost reply after a real write is not duplicated', async ({ page }) => {
  const spec = cardState('slow-to-answer'); // installed-match + dropFirstRequests: 3
  const card = await boot(page, spec, '/#screen=pattern', seedKnownCard);
  await waitConnectedUnaided(page, 'J05 slow reconnect');
  expect(spec.dropFirstRequests, 'fixture sanity: slow-to-answer must actually drop first requests').toBeGreaterThan(0);

  const target = MATRIX_PATTERNS.find(pattern => pattern.id !== spec.currentId) || MATRIX_PATTERNS[0];
  card.respondThenDrop('/api/control', { times: 1 });

  await patternTile(page, target.id).click();
  await card.waitForPlaying(target.id, 8000);

  // Give any naive "no reply, so retry" behaviour time to actually fire before
  // counting — a fixed short wait, not a race against the assertion below.
  await page.waitForTimeout(2000);

  const controlPostsForTarget = card.requests.filter(
    entry => entry.method === 'POST' && entry.path === '/api/control'
      && (entry.body as Record<string, unknown> | null)?.patternId === target.id,
  );
  expect(
    controlPostsForTarget.length,
    `a lost reply after a real write must not duplicate the command — Studio sent it `
    + `${controlPostsForTarget.length} times. Timeline: ${JSON.stringify(card.requests.map(entry => [entry.at - card.requests[0].at, entry.method, entry.path, (entry.body as Record<string, unknown> | null)?.patternId || '']))}`,
  ).toBe(1);
});

// ---------------------------------------------------------------------------
// J08 — two rapid clicks on the same tile are one owner intent, not two
// commands, and neither raises an alert.
// ---------------------------------------------------------------------------
test('[J08] rapid clicks on the same pattern tile reach the card exactly once', async ({ page }) => {
  const spec = cardState('installed-match');
  const exact = exactInstalledProjectCard(spec);
  const card = await boot(
    page, spec, '/#screen=pattern', p => seedReturningOwnerWithCompleteProject(p, spec, exact.project),
    exact.card,
  );
  await waitConnectedUnaided(page, 'J08 double click');
  await expect(page.getByTestId('installed-project-chip')).toHaveText('On the card · Installed project');

  const target = MATRIX_PATTERNS.find(pattern => pattern.id !== spec.currentId) || MATRIX_PATTERNS[0];
  const tile = patternTile(page, target.id);
  await expect(tile).toHaveCount(1, { timeout: CONNECT_BUDGET_MS });

  await tile.click();
  // A fast card can acknowledge the first click before the second reaches Studio.
  await expect(page.getByTestId('physical-preview-status')).toHaveText('Preview sent to card');
  await tile.dispatchEvent('click');
  await card.waitForPlaying(target.id, 8000);
  // Let a stray second command land if the double click was going to send one.
  await page.waitForTimeout(1000);

  const controlPostsForTarget = card.requests.filter(
    entry => entry.method === 'POST' && entry.path === '/api/control'
      && (entry.body as Record<string, unknown> | null)?.patternId === target.id,
  );
  expect(
    controlPostsForTarget.length,
    `a double click on one tile must reach the card once, not ${controlPostsForTarget.length} times. Timeline: ${JSON.stringify(card.requests.map(entry => [entry.at - card.requests[0].at, entry.method, entry.path, (entry.body as Record<string, unknown> | null)?.patternId || '', (entry.body as Record<string, unknown> | null)?.revision ?? '']))}`,
  ).toBe(1);

  expect(await visibleAlerts(page), 'a double click on the same tile must not raise an alert').toEqual([]);
});

// ---------------------------------------------------------------------------
// J08 — a card's wiring may describe the open project only where nothing can
// be lost. A real piece that has not yet written its strip into `portRoles`
// used to be replaced wholesale — id and all — by the first card Studio met,
// with no owner gate. (Found while building the J02-negative case above; its
// fixture adds `portRoles` precisely so it does not trip this.)
// ---------------------------------------------------------------------------
test('[J08] a card holding a different project never rewrites open work that has not described its strip yet', async ({ page }) => {
  const spec = cardState('installed-different');
  await seedKnownCard(page);
  await page.addInitScript(() => {
    localStorage.setItem('lw_autosave_v3', JSON.stringify({
      version: 3,
      id: 'lwproj-open-work',
      name: 'Open work',
      // Deliberately NO portRoles: real layout content, strip not yet described.
      layout: { starterPending: false, strips: [{ id: 'strip-a', pixels: 60, pin: 21 }] },
    }));
  });
  const card = createCardSimulator(spec);
  await card.install(page);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await waitConnectedUnaided(page, 'J08 replace guard connect');

  // Let every automatic adoption pass run before reading — the defect fired
  // on the first card read, not on a click.
  await page.waitForTimeout(2500);

  const open = await page.evaluate(() => {
    try { return JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}'); }
    catch { return {}; }
  });
  expect(open?.id, 'Studio rewrote the owner’s open work from a card holding a different project').toBe('lwproj-open-work');
  expect(open?.name, 'the open project’s own name must survive a card read').toBe('Open work');
  expect(spec.projectId, 'fixture sanity: installed-different must actually differ').toBe(OTHER_PROJECT_ID);
  expect(card.unhandled).toEqual([]);
});

// ---------------------------------------------------------------------------
// J16 — a card-side blackout (F16, 2026-09-08 bench defect): card
// lw-b0fe81f61b44 held the open project, Patterns and the footer said
// "Connected" / "Card firmware 1548 ✓", Tune showed Brightness 100%, and the
// strip was dark. /api/zones held zones[0].blackout: true and
// /api/status lwOutput.brightnessByte: 0 — nothing Studio showed said so,
// because nothing read /api/zones into the shared journey. This must be
// visible on Card Home and Patterns from the same evidence, with one action
// (the existing data-testid="recover-lights" control) that clears it.
// ---------------------------------------------------------------------------
function exactInstalledProjectCard(spec: CardStateSpec) {
  // These chip scenarios need an actually installed, structurally valid
  // project. The compact legacy seed has no compilable wiring fingerprint,
  // so the footer truthfully prioritizes Save to card over the blackout fact.
  const project = createDefaultProject();
  project.id = spec.projectId;
  project.name = spec.projectName;
  project.layout.starterPending = false;
  const prepared = prepareCardDeployment({
    projectId: project.id,
    projectName: project.name,
    projectRevision: spec.projectRevision,
    strips: project.layout.strips,
    patchBoard: project.layout.patchBoard,
    wiring: project.layout.wiring,
    standaloneController: project.devices.standaloneController,
  });
  spec.projectFingerprint = prepared.config.projectFingerprint;
  spec.pin = prepared.config.led.outputs[0].pin;
  spec.pixels = prepared.config.led.pixels;
  expect(cardProjectFingerprint(migrateProject(project))).toBe(spec.projectFingerprint);
  return { project, card: createCardSimulator(spec, { initialOutputs: prepared.config.led.outputs }) };
}

test('[J16-blackout] a card-side blackout is surfaced on Card Home and Patterns, and Recover lights clears it', async ({ page }) => {
  const spec = cardState('blackout');
  const exact = exactInstalledProjectCard(spec);
  const card = await boot(
    page, spec, '/', p => seedReturningOwnerWithCompleteProject(p, spec, exact.project),
    exact.card,
  );
  await waitConnectedUnaided(page, 'J16 card home connect');

  await expect(
    journeyLocator(page),
    'a card holding exactly the project it already reports installed must read as setup-complete even while blacked out',
  ).toHaveAttribute('data-journey-complete', 'true', { timeout: CONNECT_BUDGET_MS });

  await expect(
    page.getByTestId('card-blackout-notice'),
    'Card Home must say the lights are off on the card',
  ).toBeVisible({ timeout: CONNECT_BUDGET_MS });
  await expect(
    page.getByTestId('recover-lights'),
    'Card Home must offer Recover lights as the action for the blackout it just reported',
  ).toBeVisible();
  // F32: the footer chip is on every screen and is the one place the fact
  // now lives beside the screen's own banner — Card Home keeps the banner
  // above AND must show the same thing through the chip.
  const chip = page.getByTestId('card-link-status');
  await expect(
    chip,
    'the footer chip must say the same thing Card Home\'s own banner says, from the same shared journey',
  ).toHaveText('Connected · Lights off', { timeout: CONNECT_BUDGET_MS });

  await page.goto('/#screen=pattern', { waitUntil: 'domcontentloaded' });
  await waitConnectedUnaided(page, 'J16 patterns entry');
  // F32: the floating Patterns notice is gone — the footer chip is the one
  // place this fact lives on Patterns now (the toolbar Recover lights button
  // stays, unaffected, and is covered elsewhere: tests/patterns-v3.spec.ts).
  await expect(
    page.getByTestId('card-blackout-notice'),
    'the floating Patterns notice must be gone; Card Home\'s own banner is a different screen and is untouched',
  ).toHaveCount(0);
  await expect(
    chip,
    'Patterns must say the lights are off through the same footer chip Card Home used',
  ).toHaveText('Connected · Lights off', { timeout: CONNECT_BUDGET_MS });

  await chip.click();

  await expect
    .poll(() => card.requests.some(entry => entry.path === '/api/recover-lights'), {
      message: 'Clicking the footer chip while the card is blacked out must send the exact request the card accepts to clear it',
      timeout: CONNECT_BUDGET_MS,
    })
    .toBe(true);

  await expect(
    chip,
    'once the card reports blackout false, the chip must read Connected again without a further click',
  ).toHaveText('Connected', { timeout: CONNECT_BUDGET_MS });
});

// ---------------------------------------------------------------------------
// J22 — bench 2026-09-08 (F22), the same defect as J16-blackout with one more
// twist: Adrian's open Studio project carried the SAME project id as the card
// but an unsaved wiring edit since install, so the structural fingerprint
// differed. He pressed Off on the card's own page; Patterns (footer:
// Connected) showed no "Lights are off" message and he could not find Recover
// lights. `setupJourneyBlackout` (src/lib/setupJourneyInputs.js) used to
// require an exact wiring match — matchesOpenProject / resolutionKind
// 'saved-match' — before it would even look at the card's own /api/zones
// blackout fact, so a real blackout on exactly the project Studio has open
// went unreported the moment the wiring had drifted. F18's edit-intent
// handoff already treats id-equality alone as proof the card holds the open
// project (lw-card.jsx's `cardHoldsOpenProject`); blackout must agree — the
// LEDs do not care whether Studio's copy of the wiring matches.
// ---------------------------------------------------------------------------
test('[J22-blackout-drifted] a card-side blackout is reported for the open project even with an unsaved wiring edit since install', async ({ page }) => {
  const spec = await seedWiringDivergedProject(page, 'blackout');
  const card = createCardSimulator(spec);
  await card.install(page);

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await waitConnectedUnaided(page, 'J22 card home connect');

  await expect(
    page.getByTestId('card-blackout-notice'),
    'Card Home must say the lights are off on the card even though the open project has an unsaved wiring edit since install',
  ).toBeVisible({ timeout: CONNECT_BUDGET_MS });
  await expect(
    page.getByTestId('recover-lights'),
    'Card Home must offer an ENABLED Recover lights action for the blackout it just reported, wiring drift or not',
  ).toBeEnabled();
  // F32: this fixture's wiring has drifted since install, so the footer
  // chip's OWN state is "Save to card" — that precedence is deliberate
  // (CardStatusControl.jsx: needing a save is more pressing than the
  // lights, and the chip stays one status) and unrelated to the blackout
  // fact this test is about, so it is not asserted here. Card Home's own
  // banner above already proved the blackout is reported and recoverable.

  await page.goto('/#screen=pattern', { waitUntil: 'domcontentloaded' });
  await waitConnectedUnaided(page, 'J22 patterns entry');
  // F32: the floating Patterns notice is gone. It is not replaced by the
  // footer chip in THIS fixture (see the "Save to card" note above); Card
  // Home's own banner and this screen's toolbar button (below) remain the
  // detection and recovery surfaces for a card whose wiring has drifted.
  await expect(
    page.getByTestId('card-blackout-notice'),
    'the floating Patterns notice must be gone; Card Home\'s own banner is a different screen and is untouched',
  ).toHaveCount(0);
  await expect(
    page.getByTestId('recover-lights'),
    'Patterns must offer an ENABLED Recover lights action too — recovering the lights is not a pattern write and must not wait on the install-authorization gate',
  ).toBeEnabled();

  // Recover lights from Card Home, where the action carries no install/write
  // authorization gate (lw-card.jsx's recoverCardBlackout calls
  // recoverCardLightsVerified directly). Patterns' own toolbar button is
  // asserted visible and ENABLED above but is not clicked here —
  // [J22b-patterns-recover] below is the dedicated coverage for clicking it
  // on Patterns.
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await waitConnectedUnaided(page, 'J22 back to card home to recover');
  const recoverButton = page.getByTestId('recover-lights');
  await expect(recoverButton).toBeEnabled({ timeout: CONNECT_BUDGET_MS });
  await recoverButton.click();

  await expect
    .poll(() => card.requests.some(entry => entry.path === '/api/recover-lights'), {
      message: 'Recover lights must send the exact request the card accepts to clear a blackout',
      timeout: CONNECT_BUDGET_MS,
    })
    .toBe(true);

  await expect(
    page.getByTestId('card-blackout-notice'),
    'once the card reports blackout false, the message must go away without a further click',
  ).toHaveCount(0, { timeout: CONNECT_BUDGET_MS });
});

// ---------------------------------------------------------------------------
// J22b — bench 2026-09-08 (F22b), the return half of J22-blackout-drifted.
// J22 above proved the button is ENABLED on Patterns for a drifted-wiring
// blackout but recovered through Card Home, because repairLed
// (lw-pattern.jsx) routed the click through `currentPatternCardAccess()` →
// `hasCurrentProjectAuthorization()` → `ensureCardEditAuthorization`
// (src/lib/cardEditAuthorization.js), the exact-fingerprint pattern-WRITE
// gate — which refuses the instant Studio's wiring has drifted since
// install, the same fingerprint mismatch this test seeds. Recovering the
// lights sends a fixed warm-white frame and asserts nothing about which
// project is installed; it is not a pattern write and must not need one.
// Card Home's identical button (recoverCardBlackout) never went through that
// gate at all. This test proves Patterns' own button now does what Card
// Home's always did, for a card holding the open project
// (installedProjectIdFromCardStatus(cardLink?.readiness) === projectId, the
// same fact F18/F22 use) — including that no pattern-edit-authorization
// alert (data-testid="pattern-gate-notice") appears along the way.
// ---------------------------------------------------------------------------
test('[J22b-patterns-recover] Recover lights on Patterns clears a drifted-wiring blackout for the open project, no authorization alert', async ({ page }) => {
  const spec = await seedWiringDivergedProject(page, 'blackout');
  const card = createCardSimulator(spec);
  await card.install(page);

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await waitConnectedUnaided(page, 'J22b card home connect');

  await page.goto('/#screen=pattern', { waitUntil: 'domcontentloaded' });
  await waitConnectedUnaided(page, 'J22b patterns entry');
  // F32: the floating Patterns notice is gone. This fixture's wiring has
  // drifted since install, so the footer chip's own state is "Save to card"
  // (CardStatusControl.jsx's deliberate precedence — see [J22-blackout-drifted]),
  // unrelated to the blackout this test is about; the toolbar Recover lights
  // button below remains the detection+recovery surface here.
  await expect(
    page.getByTestId('card-blackout-notice'),
    'the floating Patterns notice must be gone',
  ).toHaveCount(0);

  const patternsRecoverButton = page.getByTestId('recover-lights');
  await expect(patternsRecoverButton).toBeEnabled({ timeout: CONNECT_BUDGET_MS });
  await patternsRecoverButton.click();

  await expect
    .poll(() => card.requests.some(entry => entry.path === '/api/recover-lights'), {
      message: 'Recover lights on Patterns must send the exact request the card accepts to clear a blackout, wiring drift or not',
      timeout: CONNECT_BUDGET_MS,
    })
    .toBe(true);

  await expect(
    page.getByTestId('pattern-gate-notice'),
    'recovering the lights is not a pattern write and must not raise the pattern-edit-authorization refusal ("That tap was not sent to the card.")',
  ).toHaveCount(0);
});

// ---------------------------------------------------------------------------
// J30 — bench 2026-09-08 (F30), the second-walk defect on top of J16/F16:
// with Studio already Connected and "Installed project matches", the walker
// pressed the Off button on the CARD'S OWN PAGE (no Studio request at all —
// GET /api/zones then showed blackout: true). Card Home kept showing "Card
// ready" / Open Patterns for 18s; Patterns showed no blackout notice.
// Recover lights still cleared it once found — only DETECTION was dead.
//
// Root cause: useSetupJourney (src/hooks/useSetupJourney.js) reads
// /api/zones once per (card, boot, project) and caches the answer until
// something marks it stale — and the only thing that ever did was a
// Studio-initiated hardware operation finishing
// (STUDIO_HARDWARE_OPERATION_EVENT, cardJourneyEvidence.js). An out-of-band
// press on the card's own page fires no such event, so the cached "blackout
// false" from before the press lived forever.
//
// The fix reuses the status poll Studio already runs every keepalive tick
// (cardLink.js) for a fact it was already carrying for free:
// `readiness.lwOutput.requestedBrightnessByte` / `brightnessByte` both drop
// to 0 the instant ANY blackout engages, from any source
// (LightweaverStorage.cpp runtimeStatusJson; composeOutputBrightness). A
// change in either byte between polls now stales the cached blackout fact
// (useSetupJourney.js), so the very next poll's freshness check re-reads
// /api/zones instead of trusting the stale snapshot.
// ---------------------------------------------------------------------------
test('[J30-blackout-out-of-band] a blackout switched on the card\'s own page reaches Studio within one status poll', async ({ page }) => {
  const spec = cardState('installed-match');
  const exact = exactInstalledProjectCard(spec);
  const card = await boot(page, spec, '/', p => seedReturningOwnerWithCompleteProject(p, spec, exact.project), exact.card);
  await waitConnectedUnaided(page, 'J30 card home connect');

  await expect(
    journeyLocator(page),
    'a card holding exactly the project it already reports installed must read as setup-complete',
  ).toHaveAttribute('data-journey-complete', 'true', { timeout: CONNECT_BUDGET_MS });
  await expect(
    page.getByTestId('card-blackout-notice'),
    'sanity: the card has not been blacked out yet, so Card Home must not report one',
  ).toHaveCount(0);
  const chip = page.getByTestId('card-link-status');
  await expect(
    chip,
    'sanity: the footer chip must not say lights-off before the card ever went dark',
  ).toHaveText('Connected', { timeout: CONNECT_BUDGET_MS });

  // The card's OWN page flips its global blackout. No Studio request is
  // involved — nothing in this line touches cardLink or the shared journey.
  card.outOfBandBlackout(true);

  await expect(
    page.getByTestId('card-blackout-notice'),
    'an out-of-band blackout must reach Card Home within one status poll, not stay cached from before it happened',
  ).toBeVisible({ timeout: 20000 });
  await expect(
    page.getByTestId('recover-lights'),
    'Card Home must offer Recover lights the moment it reports the blackout',
  ).toBeVisible();
  await expect(
    chip,
    'the footer chip must catch the same out-of-band blackout Card Home\'s banner just caught',
  ).toContainText('Lights off', { timeout: 20000 });

  await page.goto('/#screen=pattern', { waitUntil: 'domcontentloaded' });
  await waitConnectedUnaided(page, 'J30 patterns entry');
  // F32: the floating Patterns notice is gone — the footer chip is where
  // Patterns shows this now.
  await expect(
    page.getByTestId('card-blackout-notice'),
    'the floating Patterns notice must be gone',
  ).toHaveCount(0);
  await expect(
    chip,
    'Patterns must read the same already-fresh evidence Card Home caught, not re-cache a stale answer of its own',
  ).toHaveText('Connected · Lights off', { timeout: CONNECT_BUDGET_MS });

  // Clear it out of band too — the same detection must work in both
  // directions, per the fix (a change in either byte, either direction).
  card.outOfBandBlackout(false);

  await expect(
    chip,
    'clearing the blackout out of band must also reach Studio within one status poll',
  ).toHaveText('Connected', { timeout: 20000 });
});

// ---------------------------------------------------------------------------
// J33 — F33, live-site defect (Adrian, Studio build 1767+, card
// lw-b0fe81f61b44 firmware 1548, https://led.mandalacodes.com, Chrome): the
// identity row read CONNECTION Connected / INSTALLED Installed project
// matches — a genuine direct link, not a bridge — and pressing Card Home's
// Recover lights on the blackout banner answered "The card did not answer
// before the preview request timed out." A walker the night before saw the
// same button say "The card bridge transport is open, but card identity is
// not verified." and send no recovery request at all, while Patterns'
// Recover lights cleared an identical blackout fine both times.
//
// Root cause: `recoverCardBlackout` (lw-card.jsx) was the one hardware-
// reaching call in this file that never adopted the W1-6 fix (b6a9bfa9) —
// `verifyHardware`, `recoverLights` and `clearTemporarySetup` all build their
// {host, transport} options from the shared `cardConnectionOptions()`
// helper, but the blackout banner's button built its own object and never
// included `transport`. `recoverCardLights` (cardLiveControl.js) only trusts
// an explicit `transport`; without one it falls back to guessing "bridge"
// from `window.location.protocol` alone, which is always true on https —
// so this button always tried the card-page bridge, even holding a direct
// link with no bridge tab ever open to answer it.
//
// This lane serves the real app at the real production origin (same
// technique as card-state-matrix.spec.ts's Tier 2 / journey-direct-preview's
// J17) so `window.location.protocol` is genuinely 'https:', lets the card
// simulator answer the DIRECT http routes it always installs, and installs
// no fake card-page bridge at all — a request that falls back to the bridge
// path has nothing that will ever answer it, so only a request that
// genuinely goes direct can pass.
// ---------------------------------------------------------------------------
async function linkTransport(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const { getSharedCardLink } = await import('/src/lib/cardLink.js');
    const state = getSharedCardLink().getState() || {};
    return `${state.state || ''}/${state.transport || ''}`;
  });
}

test('[J33-card-home-recover-https] Card Home Recover lights reaches a direct link over https instead of timing out on a bridge tab that was never opened', async ({ page }) => {
  const crashes: string[] = [];
  page.on('pageerror', error => crashes.push(String(error.message)));

  const spec = cardState('installed-match');
  const card = createCardSimulator(spec);
  await card.install(page);
  await installHttpsStudio(page, testBaseURL);
  await seedReturningOwnerWithCompleteProject(page, spec);

  await page.goto(`${STUDIO_ORIGIN}/`, { waitUntil: 'domcontentloaded' });
  expect(page.url().startsWith(STUDIO_ORIGIN), 'the page did not actually land on the https origin').toBe(true);

  await waitConnectedUnaided(page, 'J33 card home connect over https');
  expect(
    await linkTransport(page),
    'this test only proves something if the link it holds is genuinely direct, not a bridge',
  ).toBe('connected-direct/direct');

  await expect(
    page.getByTestId('card-blackout-notice'),
    'sanity: no blackout has been raised yet',
  ).toHaveCount(0);

  // The card's OWN page flips its global blackout, out of band — same as
  // J30, and the same fact both Card Home and Patterns read off the shared
  // journey's /api/zones poll.
  card.outOfBandBlackout(true);

  // F36: found flaky while proving J33b green — this shares the exact same
  // race (see the comment on J33b's equivalent wait below): the shared
  // journey only learns of an out-of-band blackout once cardLink.js's direct
  // keepalive tick (CARD_LINK_DIRECT_PING_INTERVAL_MS, 20s cadence from
  // connect) refreshes cardLink.readiness.lwOutput and useSetupJourney's F30
  // effect notices the brightness bytes moved. A 20000ms wait races that
  // cadence with zero margin for the round trip after it lands.
  await expect(
    page.getByTestId('card-blackout-notice'),
    'Card Home must report the blackout over https the same way it does on http',
  ).toBeVisible({ timeout: CARD_LINK_DIRECT_PING_INTERVAL_MS + 15000 });

  const recoverButton = page.getByTestId('recover-lights');
  await expect(recoverButton).toBeVisible();
  await recoverButton.click();

  await expect
    .poll(() => card.requests.some(entry => entry.method === 'POST' && entry.path === '/api/recover-lights'), {
      message: 'Recover lights must reach the card through the direct link this page holds, not time out waiting on a bridge tab that was never opened',
      timeout: CONNECT_BUDGET_MS,
    })
    .toBe(true);

  await expect(
    page.getByTestId('card-blackout-notice'),
    'once the card reports blackout false, the message must go away without a further click',
  ).toHaveCount(0, { timeout: CONNECT_BUDGET_MS });

  expect(crashes, 'the screen crashed').toEqual([]);
});

// ---------------------------------------------------------------------------
// J33b — the F33 agent's own latent-defect note: F33 fixed Card Home's
// Recover lights (recoverCardBlackout, lw-card.jsx) by routing it through a
// shared `cardConnectionOptionsFor(cardLink, cardHost)` builder instead of a
// hand-rolled `{ host }` that never forwarded `transport`. Patterns' own
// Recover lights (`repairLed`, this file) had the identical gap and was never
// touched by F33 — it built `{ host: cardHost, timeoutMs: 3200, restartCard:
// true }` with no transport at all, so on https `recoveryUsesBridge`
// (cardLiveControl.js) fell back to `isMixedContentBlocked()` — always true
// on https — and guessed the card-page bridge even while holding a genuine
// direct link with no bridge tab ever open. Same defect class as J33, same
// origin technique, this time entering through Patterns instead of Card Home.
//
// The fix moved `cardConnectionOptionsFor` out of lw-card.jsx entirely into
// `src/lib/cardConnection.js`, so both screens import the identical function
// instead of each carrying (or, as here, failing to carry) its own copy.
// ---------------------------------------------------------------------------
test('[J33b-patterns-recover-https] Patterns toolbar Recover lights reaches a direct link over https instead of timing out on a bridge tab that was never opened', async ({ page }) => {
  const crashes: string[] = [];
  page.on('pageerror', error => crashes.push(String(error.message)));

  const spec = cardState('installed-match');
  const card = createCardSimulator(spec);
  await card.install(page);
  await installHttpsStudio(page, testBaseURL);
  await seedReturningOwnerWithCompleteProject(page, spec);

  await page.goto(`${STUDIO_ORIGIN}/#screen=pattern`, { waitUntil: 'domcontentloaded' });
  expect(page.url().startsWith(STUDIO_ORIGIN), 'the page did not actually land on the https origin').toBe(true);

  await waitConnectedUnaided(page, 'J33b patterns connect over https');
  expect(
    await linkTransport(page),
    'this test only proves something if the link it holds is genuinely direct, not a bridge',
  ).toBe('connected-direct/direct');

  // On this lane the footer chip carries the lifecycle verdict (F32 gives
  // needs-save precedence over the blackout), so the toolbar button is the
  // signal: F22b styles it primary only while the card reports blackout.
  const recoverButton = page.getByTestId('recover-lights');
  await expect(recoverButton, 'sanity: no blackout has been raised yet').not.toHaveClass(/primary/);

  // The card's OWN page flips its global blackout, out of band — same
  // technique as J30 and J33, and the same fact Patterns reads off the
  // shared journey's /api/zones poll.
  card.outOfBandBlackout(true);

  // Patterns mounts with `refresh: true` (useSetupJourney), so — unlike Card
  // Home's `refresh: false` SetupScreen, which does its own richer read —
  // it has no other trigger to notice a card-side-only blackout: the shared
  // evidence only goes stale when useSetupJourney's own F30 effect sees
  // cardLink.readiness.lwOutput's brightness bytes change, and that readiness
  // only updates on cardLink.js's direct keepalive tick
  // (CARD_LINK_DIRECT_PING_INTERVAL_MS, 20s from connect, not reset by this
  // out-of-band flip). A 20000ms wait races that exact cadence with zero
  // margin for the round trip after it lands; this test found that the hard
  // way (see the TODO.md resume entry this test replaces). Wait a full cycle
  // plus a real margin instead of the interval itself.
  await expect(recoverButton, 'Patterns must report the blackout over https the same way it does on http')
    .toHaveClass(/primary/, { timeout: CARD_LINK_DIRECT_PING_INTERVAL_MS + 15000 });
  await expect(recoverButton).toBeVisible();
  await expect(recoverButton).toBeEnabled({ timeout: CONNECT_BUDGET_MS });
  await recoverButton.click();

  await expect
    .poll(() => card.requests.some(entry => entry.method === 'POST' && entry.path === '/api/recover-lights'), {
      message: 'Recover lights on Patterns must reach the card through the direct link this page holds, not time out waiting on a bridge tab that was never opened',
      timeout: CONNECT_BUDGET_MS,
    })
    .toBe(true);

  await expect(recoverButton, 'once the card reports blackout false, the button must stand down without a further click')
    .not.toHaveClass(/primary/, { timeout: CONNECT_BUDGET_MS });

  // The seeded project's stub wiring is now repaired on load, so Patterns
  // renders its previews in opaque sandboxed frames. The test's own init
  // scripts throw there (no storage, no service worker); that is not Studio.
  expect(crashes.filter(text => !/sandboxed and lacks the 'allow-same-origin'/.test(text)), 'the screen crashed').toEqual([]);
});
