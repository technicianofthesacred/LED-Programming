import { test, expect } from './studioTest';
import { REAL_PATTERNS } from '../src/v3/v3-data.js';
import { createDefaultProject } from '../src/lib/projectModel.js';
import { buildCardRuntimePackageFromProject } from '../src/lib/cardRuntimeProject.js';
import { prepareCardStoragePayload } from '../src/lib/cardStoragePayload.js';
import { CARD_PATTERN_BANK } from '../src/lib/cardPatternBank.js';
import { createDefaultKaleidoscope } from '../src/lib/kaleidoscope.js';
import { compileWiring } from '../src/lib/wiringCompiler.js';
import { cardProjectFingerprint } from '../src/lib/cardProjectResolver.js';
import { MIN_TAP } from './harness/tapSize';
import { projectAction } from './harness/projectActions';
import { openStudioPlace } from './harness/rooms';

// These specs assert on the EXACT mockup PatternScreen that now ships
// (src/v3/lw-pattern.jsx). The DOM is the mockup's own: .pm wrapper, .pmcard
// browse cards, .pm-targetcard, .chips/.chip, and the testids
// that the live component exposes (look-save-preset,
// section-target-*, look-color-picker, look-*-slider/-readout, and visible
// preview state exposed by the compact preview toolbar).

async function setRangeValue(locator, value: string) {
  await locator.evaluate((node: HTMLInputElement, nextValue) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(node, nextValue);
    node.dispatchEvent(new Event('input', { bubbles: true }));
    node.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
}

// A card reports the zone ids it was actually flashed with, which come from the
// COMPILED wiring (`default-outer-circle`), never Studio's patch ids
// (`patch-default-outer-circle`). Derive them from the compiler so the fixture
// cannot drift into modelling a card that could not exist: a zone list in the
// wrong namespace makes every targeted preview silently fall back to the whole
// strip, which is a pass that proves nothing.
const DEFAULT_CARD_ZONES = (({ layout }) => compileWiring({
  wiring: layout.wiring,
  strips: layout.strips,
  groups: layout.layerGroups,
}).zones.map(zone => ({ id: zone.id, ranges: zone.ranges })))(createDefaultProject());

async function mockDefaultCardZones(page) {
  await page.route('**/api/zones', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ zones: DEFAULT_CARD_ZONES }),
  }));
}

const patternAuthorizationFixtures = new WeakMap<object, any>();

function registerPatternAuthorizationFixture(page, {
  project,
  cardId,
  firmwareVersion = '1.0.0',
  buildId,
  bootId = `${cardId}-boot`,
}) {
  const fixture = {
    project,
    projectFingerprint: cardProjectFingerprint(project),
    cardId,
    firmwareVersion,
    buildId,
    bootId,
  };
  patternAuthorizationFixtures.set(page, fixture);
  return fixture;
}

async function issueRegisteredPatternAuthorization(page, intent = '') {
  const fixture = patternAuthorizationFixtures.get(page);
  if (!fixture) return;
  const issued = await page.evaluate(async authorization => {
    const { issueCardEditAuthorization } = await import('/src/lib/cardEditAuthorization.js');
    return issueCardEditAuthorization(authorization);
  }, {
    intent,
    cardId: fixture.cardId,
    firmwareVersion: fixture.firmwareVersion,
    buildId: fixture.buildId,
    bootId: fixture.bootId,
    installedProjectId: fixture.project.id,
    installedProjectFingerprint: fixture.projectFingerprint,
    studioProjectId: fixture.project.id,
    studioProjectFingerprint: fixture.projectFingerprint,
    projectGeneration: 0,
  });
  expect(issued).toBe(true);
  await page.evaluate(() => { window.location.hash = '#screen=layout'; });
  await expect(page).toHaveURL(/#screen=layout/);
  await page.evaluate(() => { window.location.hash = '#screen=pattern'; });
  await expect(page.locator('.pm')).toBeVisible();
}

// A bridge scenario must own the shared link as a bridge. The removed local
// card preference no longer overrides an already verified direct connection.
async function useReadyBridgeTransport(page) {
  await expect.poll(() => page.evaluate(async () => {
    const { getCardLinkState } = await import('/src/lib/cardLink.js');
    return getCardLinkState().readiness?.commandReady;
  })).toBe(true);
  await page.evaluate(async () => {
    const { getSharedCardLink } = await import('/src/lib/cardLink.js');
    const link = getSharedCardLink();
    const current = link.getState();
    link.dispatch({
      type: 'card-verified', via: 'bridge', host: current.host,
      card: current.card, expectedCard: current.expectedCard,
      readiness: current.readiness, bridgeLifecycle: current.bridgeLifecycle,
    });
  });
  await expect.poll(() => page.evaluate(async () => (
    (await import('/src/lib/cardLink.js')).getCardLinkState().transport
  ))).toBe('bridge');
}

async function gotoFreshPatterns(page) {
  await mockDefaultCardZones(page);
  await page.goto('/#screen=patterns', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });
  await issueRegisteredPatternAuthorization(page);
}

async function pairReadyPatternCard(page, cardId: string, firmwareVersion = '1.0.0', suppliedBuildId = '', suppliedProject = null) {
  const buildId = suppliedBuildId || `${cardId}-build`;
  const project = suppliedProject || createDefaultProject();
  const fixture = registerPatternAuthorizationFixture(page, {
    project, cardId, firmwareVersion, buildId,
  });
  await page.addInitScript(({ id, version, build, savedProject }) => {
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({
      version: 1, id, firmwareVersion: version, buildId: build,
    }));
    localStorage.setItem('lw_autosave_v3', JSON.stringify(savedProject));
  }, { id: cardId, version: firmwareVersion, build: buildId, savedProject: project });
  await page.route('**/api/status', route => route.fulfill({ json: {
    app: 'Lightweaver', provisioningContractVersion: 1,
    cardId, firmwareVersion, buildId, bootId: `${cardId}-boot`,
    runtimePhase: 'ready', knownGoodProject: true,
    commandReady: true, outputReady: true, playbackReady: true,
    projectId: project.id, piece: { id: project.id }, projectRevision: 0, projectFingerprint: fixture.projectFingerprint,
  } }));
  await page.route('**/api/firmware-info', route => route.fulfill({ json: {
    app: 'Lightweaver', cardId, firmwareVersion, buildId, bootId: `${cardId}-boot`,
    projectId: project.id, projectRevision: 0, projectFingerprint: fixture.projectFingerprint,
  } }));
  return buildId;
}

async function gotoSavedProjectPatterns(page, project) {
  await page.route('**/api/zones', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      zones: (project.layout?.patchBoard?.patches || []).map(patch => ({ id: patch.id })),
    }),
  }));
  await page.addInitScript((savedProject) => {
    if (!localStorage.getItem('lw_autosave_v3')) {
      localStorage.setItem('lw_autosave_v3', JSON.stringify(savedProject));
    }
  }, project);
  await page.goto('/#screen=patterns', { waitUntil: 'domcontentloaded' });
  await issueRegisteredPatternAuthorization(page);
}

async function gotoPairedReadinessPatterns(page, {
  cardId,
  runtimePhase,
  knownGoodProject,
  commandReady,
  outputReady = true,
  // Omitted entirely by firmware that predates the command/playback split, so
  // the fixture must be able to leave the field out rather than send null.
  playbackReady = undefined,
  authorize: authorizeOverride = null,
}) {
  const buildId = `${cardId}-build`;
  const project = createDefaultProject();
  const authorize = authorizeOverride ?? (runtimePhase === 'ready' && knownGoodProject === true && commandReady === true && outputReady === true);
  const fixture = authorize
    ? registerPatternAuthorizationFixture(page, { project, cardId, buildId })
    : null;
  const controlRequests: Record<string, unknown>[] = [];
  await mockDefaultCardZones(page);
  await page.addInitScript(({ id, firmwareBuild, savedProject }) => {
    localStorage.clear();
    localStorage.setItem('lw_chip_card_host', 'lightweaver.local');
    localStorage.setItem('lw_autosave_v3', JSON.stringify(savedProject));
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({
      version: 1,
      id,
      firmwareVersion: '1.0.0',
      buildId: firmwareBuild,
    }));
    (window as any).__blankWorkflowOpenCalls = [];
    window.open = ((url?: string | URL, name?: string) => {
      (window as any).__blankWorkflowOpenCalls.push({ url: String(url || ''), name: String(name || '') });
      return { closed: false, focus() {}, postMessage() {} } as any;
    }) as typeof window.open;
  }, { id: cardId, firmwareBuild: buildId, savedProject: project });
  await page.route('**/api/firmware-info', route => route.fulfill({ json: {
    app: 'Lightweaver', cardId, firmwareVersion: '1.0.0', buildId,
    ...(fixture ? {
      projectId: project.id, projectRevision: 0, projectFingerprint: fixture.projectFingerprint,
    } : {}),
  } }));
  await page.route('**/api/status', route => route.fulfill({ json: {
    app: 'Lightweaver', ok: true, provisioningContractVersion: 1,
    cardId, firmwareVersion: '1.0.0', buildId, bootId: `${cardId}-boot`,
    runtimePhase, knownGoodProject, commandReady, outputReady,
    ...(playbackReady === undefined ? {} : { playbackReady }),
    ...(fixture ? {
      projectId: project.id,
      projectRevision: 0,
      piece: { id: project.id },
      projectFingerprint: fixture.projectFingerprint,
    } : {}),
    ...(runtimePhase === 'factory' ? { mode: 'factory-flash', source: 'defaults' } : {}),
  } }));
  await page.route('**/api/control', async route => {
    const request = JSON.parse(route.request().postData() || '{}');
    controlRequests.push(request);
    await route.fulfill({ json: {
      ok: true, cardId, patternId: request.patternId, revision: request.revision,
    } });
  });
  await page.goto('/#screen=patterns', { waitUntil: 'domcontentloaded' });
  if (authorize) await issueRegisteredPatternAuthorization(page);
  return { controlRequests };
}

function createPiecePreviewProject(id = 'piece-preview-fixture') {
  const project = createDefaultProject();
  project.id = id;
  project.name = 'Piece preview fixture';
  project.layout.layers = [
    { id: 'art-only-layer', name: 'Artwork only — no LEDs', visible: true },
  ];
  project.layout.patchBoard.patches[0].playback.patternId = 'fire';
  project.layout.patchBoard.patches[1].playback.patternId = 'ocean';
  return project;
}

test('compact preview follows open artwork paths and named sections', async ({ page }, testInfo) => {
  const project = createPiecePreviewProject('open-path-overview');
  const [crest, branch] = project.layout.strips;
  crest.name = 'Crest';
  crest.closed = false;
  crest.pathData = 'M 45 105 C 110 15, 190 15, 260 110';
  crest.pixels = crest.pixels.map((pixel, index, pixels) => {
    const progress = index / Math.max(1, pixels.length - 1);
    return { ...pixel, x: 45 + progress * 215, y: 105 - Math.sin(progress * Math.PI) * 82 };
  });
  branch.name = 'Branch';
  branch.closed = false;
  branch.pathData = 'M 250 130 L 365 240';
  branch.pixels = branch.pixels.map((pixel, index, pixels) => {
    const progress = index / Math.max(1, pixels.length - 1);
    return { ...pixel, x: 250 + progress * 115, y: 130 + progress * 110 };
  });
  project.layout.patchBoard.patches[0].name = 'Crest';
  project.layout.patchBoard.patches[1].name = 'Branch';
  await gotoSavedProjectPatterns(page, project);
  await expect(page.getByTestId('section-target-patch-default-outer-circle')).toContainText('Crest');
  await expect(page.getByTestId('section-target-patch-default-inner-circle')).toContainText('Branch');
  await expect(page.getByTestId('pattern-piece-preview')).toHaveAttribute('data-preview-mode', 'piece');
  await page.locator('.pm-target').evaluate(element => element.scrollIntoView({ block: 'start' }));
  await page.screenshot({ path: testInfo.outputPath('open-path-compact-preview.png') });
});

function compileProjectWiring(project) {
  return compileWiring({
    wiring: project.layout.wiring,
    strips: project.layout.strips,
    groups: project.layout.layerGroups,
  });
}

async function mockVerifiedInstallCard(page, project, cardId = 'lw-pattern-install', options: any = {}) {
  const fixture = registerPatternAuthorizationFixture(page, {
    project,
    cardId,
    buildId: 'pattern-install-build',
  });
  let installedConfig = buildCardRuntimePackageFromProject({
    projectId: project.id,
    projectName: project.name,
    projectRevision: 0,
    projectFingerprint: fixture.projectFingerprint,
    strips: project.layout.strips,
    patchBoard: project.layout.patchBoard,
    compiledWiring: compileProjectWiring(project),
    standaloneController: project.devices.standaloneController,
  }).config;
  await page.route('**/api/firmware-info', async route => {
    if (options.verificationGate && options.posted?.()) await options.verificationGate();
    await route.fulfill({ json: {
      app: 'Lightweaver',
      cardId,
      firmwareVersion: '1.0.0',
      buildId: 'pattern-install-build',
      projectId: project.id,
      projectRevision: installedConfig.projectRevision,
      projectFingerprint: installedConfig.projectFingerprint,
      outputs: installedConfig.led.outputs,
      ...(options.capabilities ? { capabilities: options.capabilities } : {}),
    } });
  });
  await page.route('**/api/status', route => route.fulfill({
    json: {
      app: 'Lightweaver', ok: true, provisioningContractVersion: 1,
      cardId, firmwareVersion: '1.0.0', buildId: 'pattern-install-build',
      bootId: `${cardId}-boot`, runtimePhase: 'ready', knownGoodProject: true,
      commandReady: true, outputReady: true,
      projectId: project.id, piece: { id: project.id },
      projectRevision: installedConfig.projectRevision,
      projectFingerprint: installedConfig.projectFingerprint,
      led: { pixels: installedConfig.led.pixels },
      ...(options.capabilities ? { capabilities: options.capabilities } : {}),
    },
  }));
  await page.route('**/api/wiring/status', route => route.fulfill({
    json: {
      app: 'Lightweaver', ok: true, state: 'known-good', hasCandidate: false,
      cardId, firmwareVersion: '1.0.0', buildId: 'pattern-install-build',
      outputs: installedConfig.led.outputs,
    },
  }));
  await page.route('**/api/config', async route => {
    if (route.request().method() === 'GET') {
      if (options.verificationGate && options.posted?.()) await options.verificationGate();
      await route.fulfill({ json: installedConfig });
      return;
    }
    const requestedConfig = JSON.parse(route.request().postData() || '{}');
    options.onConfigRequest?.(structuredClone(requestedConfig));
    if (options.configGate) await options.configGate();
    if (options.failConfig) {
      await route.fulfill({ status: 503, json: { ok: false } });
      return;
    }
    if (options.stagedConfig) {
      await route.fulfill({ json: { ok: true, state: 'staged', activationId: 'candidate-pattern-staged' } });
      return;
    }
    installedConfig = requestedConfig;
    await route.fulfill({ json: { ok: true, requiresReboot: false } });
  });
  await page.route('**/api/control', async route => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (options.rejectWarmFadeControl && body.patternId === 'warm-fade') {
      await route.fulfill({ status: 422, json: { ok: false, error: 'pattern unavailable' } });
      return;
    }
    await route.fulfill({ json: { ok: true, cardId, patternId: body.patternId, revision: body.revision } });
  });
  await page.addInitScript((id) => {
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({
      version: 1, id, firmwareVersion: '1.0.0', buildId: 'pattern-install-build',
    }));
  }, cardId);
}

test('Shift colors applies one exact-authorized correction then requires project revalidation', async ({ page }) => {
  const project = createDefaultProject();
  project.devices.standaloneController.led.colorOrder = 'RGB';
  project.devices.standaloneController.led.colorOrderConfirmed = true;
  project.devices.standaloneController.led.confirmedColorOrder = 'RGB';
  const cardId = 'lw-pattern-color-shift';
  const fixture = registerPatternAuthorizationFixture(page, {
    project, cardId, buildId: 'pattern-color-shift-build', bootId: 'pattern-color-shift-boot',
  });
  const controlRequests: Record<string, unknown>[] = [];
  const recoveryRequests: Record<string, unknown>[] = [];

  await page.addInitScript((id) => {
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({ version: 1, id }));
  }, cardId);
  await page.route('**/api/firmware-info', route => route.fulfill({ json: {
    app: 'Lightweaver', cardId, firmwareVersion: '1.0.0', buildId: 'pattern-color-shift-build',
    projectId: project.id, projectRevision: 0, projectFingerprint: fixture.projectFingerprint,
  } }));
  await page.route('**/api/status', route => route.fulfill({ json: {
    app: 'Lightweaver', ok: true, provisioningContractVersion: 1,
    cardId, firmwareVersion: '1.0.0', buildId: 'pattern-color-shift-build', bootId: 'pattern-color-shift-boot',
    runtimePhase: 'ready', knownGoodProject: true, commandReady: true, outputReady: true,
    piece: { id: project.id }, projectFingerprint: fixture.projectFingerprint,
  } }));
  await page.route('**/api/control', async route => {
    const body = JSON.parse(route.request().postData() || '{}');
    controlRequests.push(body);
    await route.fulfill({ json: { ok: true, cardId, colorOrder: body.colorOrder || 'RGB' } });
  });
  await page.route('**/api/recover-lights', async route => {
    recoveryRequests.push(JSON.parse(route.request().postData() || '{}'));
    await route.fulfill({ json: {
      ok: true,
      accepted: true,
      diagnostics: { frameSubmitted: true, nonBlackPixels: 1, brightnessByte: 89 },
    } });
  });
  await gotoSavedProjectPatterns(page, project);

  const trigger = page.getByRole('button', { name: 'Shift colors' });
  await trigger.click();

  const popover = page.getByRole('dialog', { name: 'Shift colors' });
  await expect.poll(() => recoveryRequests.some(request => request.patternId === 'test-red')).toBe(true);
  // Two answers determine the order: a strip that shows green for logical red
  // and red for logical green is wired GRB.
  await popover.getByRole('button', { name: 'Green', exact: true }).click();
  await popover.getByRole('button', { name: 'Red', exact: true }).click();
  await expect.poll(() => controlRequests.some(request => request.colorOrder === 'GRB')).toBe(true);
  await expect(popover).toHaveCount(0);
  await expect(page.getByRole('alert')).toContainText('verify that this exact Studio project is still installed');
  // The order is confirmed, because the owner answered both questions and the
  // strip proved it. The project install is what needs revalidating, not the
  // colors — under the old cycle-through-six flow the applied order was never
  // actually tested, which is why this used to expire the confirmation.
  await expect.poll(() => page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}');
    return saved.devices?.standaloneController?.led;
  })).toMatchObject({ colorOrder: 'GRB', colorOrderConfirmed: true, confirmedColorOrder: 'GRB' });
});

test('a failed quick color shift keeps the last card-confirmed order', async ({ page }) => {
  const project = createDefaultProject();
  project.devices.standaloneController.led.colorOrder = 'RGB';
  project.devices.standaloneController.led.colorOrderConfirmed = true;
  project.devices.standaloneController.led.confirmedColorOrder = 'RGB';
  const cardId = 'lw-pattern-color-shift-failure';
  const fixture = registerPatternAuthorizationFixture(page, {
    project, cardId, buildId: 'pattern-color-shift-failure-build', bootId: 'pattern-color-shift-failure-boot',
  });

  await page.addInitScript((id) => {
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({ version: 1, id }));
  }, cardId);
  await page.route('**/api/firmware-info', route => route.fulfill({ json: {
    app: 'Lightweaver', cardId, firmwareVersion: '1.0.0', buildId: 'pattern-color-shift-failure-build',
    projectId: project.id, projectRevision: 0, projectFingerprint: fixture.projectFingerprint,
  } }));
  await page.route('**/api/status', route => route.fulfill({ json: {
    app: 'Lightweaver', ok: true, provisioningContractVersion: 1,
    cardId, firmwareVersion: '1.0.0', buildId: 'pattern-color-shift-failure-build', bootId: 'pattern-color-shift-failure-boot',
    runtimePhase: 'ready', knownGoodProject: true, commandReady: true, outputReady: true,
    piece: { id: project.id }, projectFingerprint: fixture.projectFingerprint,
  } }));
  await page.route('**/api/control', route => route.fulfill({ status: 503, json: { ok: false } }));
  await gotoSavedProjectPatterns(page, project);

  await page.getByRole('button', { name: 'Shift colors' }).click();
  const popover = page.getByRole('dialog', { name: 'Shift colors' });
  await expect(popover.getByRole('alert')).toBeVisible();
  await expect(popover.getByTestId('strip-color-order')).toHaveText('RGB');
  await expect.poll(() => page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}');
    return saved.devices?.standaloneController?.led;
  })).toMatchObject({
    colorOrder: 'RGB',
    colorOrderConfirmed: true,
    confirmedColorOrder: 'RGB',
  });
});

test('fresh whole-piece preview and design target stay synchronized without committing the audition', async ({ page }) => {
  await gotoFreshPatterns(page);

  const targetSelect = page.getByLabel('Preview target');
  const outerTarget = page.getByTestId('section-target-patch-default-outer-circle');
  const stage = page.getByTestId('pattern-piece-preview');
  const previewHeading = page.getByTestId('pattern-preview-meta');
  await expect.poll(() => page.evaluate(() => localStorage.getItem('lw_autosave_v3'))).not.toBeNull();
  const savedBefore = await page.evaluate(() => {
    const project = JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}');
    return JSON.stringify(project.layout?.patchBoard || null);
  });

  await expect(targetSelect).toHaveValue('piece');
  await expect(page.getByTestId('section-target-all')).toHaveClass(/\bon\b/);
  await expect(previewHeading).toContainText('Lava Lamp');
  await expect(stage).toHaveAttribute('data-preview-patterns', 'lava,lava');
  await expect(page.getByTestId('stack-new')).toBeVisible();

  await outerTarget.click();
  await expect(outerTarget).toHaveClass(/\bon\b/);
  await expect(targetSelect).toHaveValue('piece');
  await page.locator('.pm-cards .pmcard[data-pattern-id="plasma"]').click();
  await expect(previewHeading).toContainText('Plasma');
  await expect(stage).toHaveAttribute('data-preview-patterns', 'plasma,lava');
  await expect(page.getByTestId('stack-new')).toBeVisible();

  await targetSelect.selectOption('patch-default-outer-circle');
  await expect(stage).toHaveAttribute('data-preview-mode', 'strip');
  await expect(stage).toHaveAttribute('data-preview-patterns', 'plasma');
  await targetSelect.selectOption('piece');
  await expect(outerTarget).toHaveClass(/\bon\b/);
  await expect(stage).toHaveAttribute('data-preview-patterns', 'plasma,lava');
  await page.waitForTimeout(650);
  const savedAfter = await page.evaluate(() => {
    const project = JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}');
    return JSON.stringify(project.layout?.patchBoard || null);
  });
  expect(savedAfter).toBe(savedBefore);
});

test('mapped preview defaults to every LED-backed target and crops an explicit focus', async ({ page }) => {
  const project = createPiecePreviewProject();
  await gotoSavedProjectPatterns(page, project);

  const targetSelect = page.getByLabel('Preview target');
  await expect(targetSelect.locator('option')).toHaveText(['Whole piece', 'Outer circle', 'Inner circle']);
  await expect(targetSelect.locator('option', { hasText: 'Artwork only — no LEDs' })).toHaveCount(0);
  await expect(targetSelect).toHaveValue('piece');

  const stage = page.getByTestId('pattern-piece-preview');
  await expect(stage).toHaveAttribute('data-preview-mode', 'piece');
  await expect(stage).toHaveAttribute('data-preview-led-count', '44');
  await expect(stage).toHaveAttribute('data-preview-patterns', 'fire,ocean');
  await targetSelect.selectOption('patch-default-outer-circle');
  await expect(stage).toHaveAttribute('data-preview-mode', 'strip');
  await expect(stage).toHaveAttribute('data-preview-target', 'patch-default-outer-circle');
  await expect(stage).toHaveAttribute('data-preview-led-count', '27');
  await expect(stage).not.toHaveAttribute('data-preview-view-box', project.layout.viewBox);
});

test('Layout section handoff selects the edit target while previewing the whole piece', async ({ page }) => {
  const project = createPiecePreviewProject('piece-preview-layout-handoff');
  await gotoSavedProjectPatterns(page, project);
  const generation = await page.evaluate(() => (
    JSON.parse(localStorage.getItem('lw_project_lifecycle_v1') || '{}').generation ?? 0
  ));
  await page.evaluate(projectId => {
    localStorage.setItem(`lw_pattern_piece_preview_v2:${projectId}`, JSON.stringify({
      mode: 'strip', lastTargetId: 'patch-default-outer-circle',
    }));
  }, project.id);

  const targetId = 'patch-default-inner-circle';
  const returnStrip = project.layout.strips[1].id;
  await page.goto(`/#screen=pattern&target=${encodeURIComponent(targetId)}&project=${encodeURIComponent(project.id)}&generation=${generation}&returnStrip=${encodeURIComponent(returnStrip)}`, { waitUntil: 'domcontentloaded' });

  await expect(page.getByTestId(`section-target-${targetId}`)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('return-to-layout-section')).toBeVisible();
  await expect(page.getByLabel('Preview target')).toHaveValue('piece');
  const stage = page.getByTestId('pattern-piece-preview');
  await expect(stage).toHaveAttribute('data-preview-mode', 'piece');
  await expect(stage).toHaveAttribute('data-preview-targets', 'patch-default-outer-circle,patch-default-inner-circle');
  await expect(stage).toHaveAttribute('data-preview-led-count', '44');
  await expect(stage).toHaveAttribute('data-preview-patterns', 'fire,ocean');
});

test('preview toolbar is one compact desktop row and the redundant card panel is absent', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const project = createPiecePreviewProject('piece-preview-desktop-controls');
  await gotoSavedProjectPatterns(page, project);

  const controls = page.getByLabel('Pattern preview controls');
  const metadata = page.getByTestId('pattern-preview-meta');
  const previous = page.getByRole('button', { name: 'Previous LED target' });
  const target = page.getByLabel('Preview target');
  const next = page.getByRole('button', { name: 'Next LED target' });
  const toggle = page.getByRole('button', { name: 'On my piece' });
  const boxes = await Promise.all([
    controls.boundingBox(), metadata.boundingBox(), previous.boundingBox(), target.boundingBox(), next.boundingBox(), toggle.boundingBox(),
  ]);
  const [controlsBox, metadataBox, previousBox, targetBox, nextBox, toggleBox] = boxes;
  expect(controlsBox && metadataBox && previousBox && targetBox && nextBox && toggleBox).toBeTruthy();
  const rowY = metadataBox!.y;
  for (const box of [previousBox!, targetBox!, nextBox!, toggleBox!]) {
    expect(Math.abs(box.y - rowY)).toBeLessThanOrEqual(1);
    expect(box.height).toBeGreaterThanOrEqual(MIN_TAP);
  }
  expect(controlsBox!.height).toBeLessThanOrEqual(44);
  // The redundant "Card" panel must stay gone from the Patterns screen itself
  // (the rail's Card destination is not this panel, so the check scopes to
  // the screen body).
  await expect(page.locator('.screen').getByText('Card', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Card local page host' })).toHaveCount(0);
});

test('phone preview toolbar uses no more than two compact rows', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const project = createPiecePreviewProject('piece-preview-phone-controls');
  await gotoSavedProjectPatterns(page, project);

  const toolbar = page.getByLabel('Pattern preview controls');
  const items = [
    page.getByTestId('pattern-preview-meta'),
    page.getByRole('button', { name: 'Previous LED target' }),
    page.getByLabel('Preview target'),
    page.getByRole('button', { name: 'Next LED target' }),
    page.getByRole('button', { name: 'On my piece' }),
  ];
  const boxes = await Promise.all(items.map(item => item.boundingBox()));
  expect(boxes.every(Boolean)).toBe(true);
  const rows = new Set(boxes.map(box => Math.round(box!.y)));
  expect(rows.size).toBeLessThanOrEqual(2);
  const toolbarBox = await toolbar.boundingBox();
  expect(toolbarBox).toBeTruthy();
  expect(toolbarBox!.height).toBeLessThanOrEqual(92);
  for (const box of boxes) {
    expect(box!.x).toBeGreaterThanOrEqual(toolbarBox!.x - 1);
    expect(box!.x + box!.width).toBeLessThanOrEqual(toolbarBox!.x + toolbarBox!.width + 1);
  }
});

test('preview dropdown and chevrons move through LED targets without wrapping', async ({ page }) => {
  const project = createPiecePreviewProject();
  const savedBefore = JSON.stringify(project.layout.patchBoard);
  await gotoSavedProjectPatterns(page, project);

  const previous = page.getByRole('button', { name: 'Previous LED target' });
  const next = page.getByRole('button', { name: 'Next LED target' });
  const targetSelect = page.getByLabel('Preview target');
  await expect(previous).toBeDisabled();
  await expect(next).toBeDisabled();

  await targetSelect.selectOption('patch-default-outer-circle');
  await expect(next).toBeEnabled();
  await next.click();
  await expect(targetSelect).toHaveValue('patch-default-inner-circle');
  await expect(previous).toBeEnabled();
  await expect(next).toBeDisabled();

  await targetSelect.selectOption('patch-default-outer-circle');
  await expect(previous).toBeDisabled();
  await targetSelect.selectOption('piece');
  await expect(page.getByTestId('pattern-piece-preview')).toHaveAttribute('data-preview-mode', 'piece');
  await expect(previous).toBeDisabled();
  await expect(next).toBeDisabled();
  await page.waitForTimeout(650);
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}'));
  expect(JSON.stringify(saved.layout.patchBoard)).toBe(savedBefore);
});

test('On my piece returns to the last strip and restores preview state per project', async ({ page, browser }) => {
  const project = createPiecePreviewProject('piece-preview-restore');
  await gotoSavedProjectPatterns(page, project);

  const targetSelect = page.getByLabel('Preview target');
  const toggle = page.getByRole('button', { name: 'On my piece' });
  await targetSelect.selectOption('patch-default-inner-circle');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(targetSelect).toHaveValue('piece');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(targetSelect).toHaveValue('patch-default-inner-circle');

  await toggle.click();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('button', { name: 'On my piece' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByLabel('Preview target')).toHaveValue('piece');
  await expect(page.getByTestId('section-target-all')).toHaveClass(/\bon\b/);
  await page.getByRole('button', { name: 'On my piece' }).click();
  await expect(page.getByLabel('Preview target')).toHaveValue('patch-default-inner-circle');
  await expect(page.getByTestId('section-target-all')).toHaveClass(/\bon\b/);

  const anotherProject = createPiecePreviewProject('piece-preview-other');
  const otherContext = await browser.newContext();
  const otherPage = await otherContext.newPage();
  await otherPage.addInitScript(({ savedProject, previousProjectId }) => {
    localStorage.setItem('lw_autosave_v3', JSON.stringify(savedProject));
    localStorage.setItem(`lw_pattern_piece_preview_v2:${previousProjectId}`, JSON.stringify({
      mode: 'strip',
      lastTargetId: 'patch-default-inner-circle',
    }));
    localStorage.setItem(`lw_pattern_piece_preview_v1:${savedProject.id}`, JSON.stringify({
      mode: 'strip', lastTargetId: 'patch-default-inner-circle',
    }));
  }, { savedProject: anotherProject, previousProjectId: project.id });
  await otherPage.goto(new URL('/#screen=patterns', page.url()).toString(), { waitUntil: 'domcontentloaded' });
  await expect(otherPage.getByRole('button', { name: 'On my piece' })).toHaveAttribute('aria-pressed', 'true');
  await expect(otherPage.getByLabel('Preview target')).toHaveValue('piece');
  await otherContext.close();
});

test('deleted remembered target falls back to the first LED-backed target', async ({ page }) => {
  const project = createPiecePreviewProject('piece-preview-deleted');
  await page.addInitScript(({ savedProject, key }) => {
    localStorage.setItem('lw_autosave_v3', JSON.stringify(savedProject));
    localStorage.setItem(key, JSON.stringify({ mode: 'strip', lastTargetId: 'deleted-target' }));
  }, {
    savedProject: project,
    key: `lw_pattern_piece_preview_v2:${project.id}`,
  });
  await page.goto('/#screen=patterns', { waitUntil: 'domcontentloaded' });

  await expect(page.getByLabel('Preview target')).toHaveValue('patch-default-outer-circle');
  await expect(page.getByTestId('pattern-piece-preview')).toHaveAttribute('data-preview-target', 'patch-default-outer-circle');
});

test('whole-piece preview composites saved assignments plus the unsaved selected draft without saving it', async ({ page }) => {
  const project = createPiecePreviewProject('piece-preview-draft');
  const savedBefore = JSON.stringify(project.layout.patchBoard);
  await gotoSavedProjectPatterns(page, project);

  await page.getByTestId('section-target-patch-default-inner-circle').click();
  await page.locator('.pm-cards .pmcard[data-pattern-id="plasma"]').click();

  const stage = page.getByTestId('pattern-piece-preview');
  await expect(stage).toHaveAttribute('data-preview-mode', 'piece');
  await expect(stage).toHaveAttribute('data-preview-patterns', 'fire,plasma');
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}'));
  expect(JSON.stringify(saved.layout.patchBoard)).toBe(savedBefore);
});

test('leaving whole-piece preview recalls the strip without changing the edit target', async ({ page }) => {
  const project = createPiecePreviewProject('piece-preview-all-toggle');
  await gotoSavedProjectPatterns(page, project);

  const innerTarget = page.getByTestId('section-target-patch-default-inner-circle');
  const allTarget = page.getByTestId('section-target-all');
  const toggle = page.getByRole('button', { name: 'On my piece' });
  const stage = page.getByTestId('pattern-piece-preview');
  await innerTarget.click();
  await allTarget.click();
  await expect(stage).toHaveAttribute('data-preview-mode', 'piece');
  await expect(allTarget).toHaveClass(/\bon\b/);

  await toggle.click();
  await expect(stage).toHaveAttribute('data-preview-target', 'patch-default-inner-circle');
  await expect(allTarget).toHaveClass(/\bon\b/);
  await expect(innerTarget).not.toHaveClass(/\bon\b/);

  await innerTarget.click();
  await expect(innerTarget).toHaveClass(/\bon\b/);

  await page.locator('.pm-cards .pmcard[data-pattern-id="plasma"]').click();
  await setRangeValue(page.getByTestId('look-brightness-slider'), '0.42');
  await toggle.click();
  await expect(page.getByTestId('pattern-piece-preview')).toHaveAttribute('data-preview-patterns', 'fire,plasma');
});

test('verified Install persists the auditioned section assignment in Studio', async ({ page }) => {
  const project = createPiecePreviewProject('piece-preview-install');
  const configRequests: any[] = [];
  await mockVerifiedInstallCard(page, project, 'lw-pattern-install', {
    onConfigRequest: config => configRequests.push(config),
  });
  await gotoSavedProjectPatterns(page, project);

  await page.getByTestId('section-target-patch-default-inner-circle').click();
  await page.locator('.pm-cards .pmcard[data-pattern-id="plasma"]').click();
  await setRangeValue(page.getByTestId('look-brightness-slider'), '0.42');
  await page.getByTitle('Install the current look on the card').click();

  await expect.poll(() => page.evaluate(() => Boolean(JSON.parse(localStorage.getItem('lw_project_lifecycle_v1') || '{}').installation))).toBe(true);
  await expect(page.getByTestId('workspace-notice')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}');
    return saved.layout?.patchBoard?.patches?.[1]?.playback?.patternId;
  })).toBe('plasma');
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}'));
  expect(saved.layout.patchBoard.patches[0].playback.patternId).toBe('fire');
  expect(saved.layout.patchBoard.patches[1].playback).toMatchObject({ patternId: 'plasma', brightness: 0.42 });
  expect(saved.devices.standaloneController.playlist[0].patternId).toBe('plasma');
  expect(configRequests).toHaveLength(1);
  expect(cardProjectFingerprint(saved)).toBe(configRequests[0].projectFingerprint);
  await projectAction(page, 'Save project');
  await page.getByRole('button', { name: 'Save in browser' }).click();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect.poll(() => page.evaluate(async () => (
    (await import('/src/lib/cardLink.js')).getCardLinkState().readiness?.cardId
  ))).toBe('lw-pattern-install');
  await expect(page.getByTestId('project-lifecycle-label')).toHaveText('Installed on card');
  await expect(page.getByTestId('card-link-status')).toHaveAttribute('data-needs-save', 'false');
});

test('project breadcrumb does not claim installation on a connected card holding another project', async ({ page }, testInfo) => {
  const project = createPiecePreviewProject('breadcrumb-project-identity');
  const configRequests: unknown[] = [];
  await mockVerifiedInstallCard(page, project, 'lw-breadcrumb-project', {
    onConfigRequest: config => configRequests.push(config),
  });
  await gotoSavedProjectPatterns(page, project);
  await page.getByTestId('section-target-patch-default-inner-circle').click();
  await page.locator('.pm-cards .pmcard[data-pattern-id="plasma"]').click();
  await page.getByTitle('Install the current look on the card').click();
  const badge = page.getByTestId('project-lifecycle-label');
  await expect(badge).toHaveText('Installed on card');

  await expect.poll(() => page.evaluate(async () => (await import('/src/lib/cardLink.js')).getCardLinkState().state)).toBe('connected-direct');
  await page.route('**/api/status', route => route.abort());
  const matching = await page.evaluate(async () => {
    const { CARD_LINK_PING_MISS_LIMIT, getSharedCardLink } = await import('/src/lib/cardLink.js');
    const link = getSharedCardLink();
    const current = link.getState();
    // Simulate a sustained outage after the post-save hold without waiting
    // for real keepalive timers. One lost ping intentionally keeps the link.
    const at = Math.max(Date.now(), (current.checkHoldUntil || 0) + 1);
    for (let missed = 0; missed < CARD_LINK_PING_MISS_LIMIT; missed += 1) {
      link.dispatch({ type: 'direct-ping-missed', host: current.host, at });
    }
    return { host: current.host, card: current.card, expectedCard: current.expectedCard, readiness: current.readiness };
  });
  await expect.poll(() => page.evaluate(async () => (await import('/src/lib/cardLink.js')).getCardLinkState().state)).toBe('reconnecting');
  await expect(badge).toHaveText('Installed on card'); // Keep the saved installation history while offline.

  // A different physical card answering this exact host is positive contrary
  // evidence, unlike the missed ping above. The link deliberately discards
  // live card authority and marks wrong-card, so the header must not keep its
  // positive installation claim merely because connected becomes false.
  await page.evaluate(snapshot => import('/src/lib/cardLink.js').then(({ getSharedCardLink }) => {
    getSharedCardLink().dispatch({
      type: 'card-verified', via: 'direct', host: snapshot.host,
      card: { ...snapshot.card, id: 'lw-112233445566' }, expectedCard: snapshot.card,
      readiness: { ...snapshot.readiness, cardId: 'lw-112233445566' },
    });
  }), matching);
  await expect.poll(() => page.evaluate(async () => (await import('/src/lib/cardLink.js')).getCardLinkState().reason)).toBe('wrong-card');
  await expect(badge).toHaveText('Not verified on this card');

  await page.route('**/api/status', route => route.fulfill({ json: matching.readiness }));
  await page.evaluate(snapshot => {
    const event = { type: 'card-verified', via: 'direct', ...snapshot };
    // Two agreeing status envelopes are the card link's fresh direct proof.
    return import('/src/lib/cardLink.js').then(({ getSharedCardLink }) => {
      getSharedCardLink().dispatch(event);
      getSharedCardLink().dispatch(event);
    });
  }, matching);
  await expect(badge).toHaveText('Installed on card');

  const different = { ...matching.readiness, projectId: 'another-installed-project',
    piece: { id: 'another-installed-project' }, projectFingerprint: 'f'.repeat(64) };
  await page.route('**/api/status', route => route.fulfill({ json: different }));
  await page.evaluate(({ snapshot, readiness }) => import('/src/lib/cardLink.js').then(({ getSharedCardLink }) => {
    const event = { type: 'card-verified', via: 'direct', host: snapshot.host,
      card: snapshot.card, expectedCard: snapshot.expectedCard, readiness };
    getSharedCardLink().dispatch(event);
    getSharedCardLink().dispatch(event);
  }), { snapshot: matching, readiness: different });
  await expect.poll(() => page.evaluate(async () => {
    const { getCardLinkState } = await import('/src/lib/cardLink.js');
    const link = getCardLinkState();
    return { state: link.state, projectId: link.readiness?.projectId };
  })).toEqual({ state: 'connected-direct', projectId: different.projectId });
  await expect(badge).toHaveText('Not verified on this card');
  await expect(page.getByTestId('project-name-edit')).toHaveText(project.name);
  await page.evaluate(({ snapshot, readiness }) => import('/src/lib/cardLink.js').then(({ getSharedCardLink }) => {
    const event = { type: 'card-verified', via: 'bridge', host: snapshot.host,
      card: snapshot.card, expectedCard: snapshot.expectedCard, readiness,
      bridgeLifecycle: 'breadcrumb-bridge-check' };
    getSharedCardLink().dispatch(event);
    getSharedCardLink().dispatch(event);
  }), { snapshot: matching, readiness: different });
  await expect.poll(() => page.evaluate(async () => (await import('/src/lib/cardLink.js')).getCardLinkState().state)).toBe('connected-bridge');
  await expect(badge).toHaveText('Not verified on this card');
  await page.evaluate(() => { window.location.hash = '#screen=card&section=install'; });
  await expect(page.getByRole('heading', { name: /Update Lightweaver|Install Lightweaver/ })).toBeVisible();
  await expect(page.getByTestId('project-lifecycle-label')).toHaveText('Not verified on this card');
  expect(configRequests).toHaveLength(1);
  await page.screenshot({ path: testInfo.outputPath('different-card-project-software.png'), fullPage: true });
});

test('GPIO pattern workflow keeps same and different section choices through Keep, reload, and Install payload', async ({ page }, testInfo) => {
  const project = createPiecePreviewProject('two-gpio-pattern-workflow');
  project.layout.wiring.outputs = [
    { id: 'out1', name: 'Outer output', pin: 16, runIds: ['run-default-outer-circle'] },
    { id: 'out2', name: 'Inner output', pin: 17, runIds: ['run-default-inner-circle'] },
  ];
  const configRequests: any[] = [];
  await mockVerifiedInstallCard(page, project, 'lw-two-gpio-pattern-workflow', {
    onConfigRequest: config => configRequests.push(config),
  });
  await gotoSavedProjectPatterns(page, project);

  await expect(page.getByTestId('section-gpio-patch-default-outer-circle')).toHaveText('GPIO 16');
  await expect(page.getByTestId('section-gpio-patch-default-inner-circle')).toHaveText('GPIO 17');
  await page.screenshot({ path: testInfo.outputPath('gpio-patterns-desktop.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 2)).toBe(true);
  await page.locator('.pm-target').evaluate(element => element.scrollIntoView({ block: 'start' }));
  await page.screenshot({ path: testInfo.outputPath('gpio-patterns-phone-overview.png') });
  await page.getByTestId('section-target-all').click();
  await expect(page.getByTestId('section-target-all')).toHaveClass(/\bon\b/);
  await expect(page.getByTestId('section-target-patch-default-outer-circle')).not.toHaveClass(/\bon\b/);
  await page.waitForTimeout(150); // Let the section chip's 120 ms border transition finish before capture.
  await page.screenshot({ path: testInfo.outputPath('gpio-patterns-phone-target.png') });
  await expect(page.getByTestId('pattern-bank-scope')).toContainText('All sections');
  await expect(page.getByTestId('pattern-bank-scope')).toContainText('same pattern');
  await page.locator('.pm-cards .pmcard[data-pattern-id="fire"]').click();
  await page.screenshot({ path: testInfo.outputPath('gpio-patterns-phone-bank.png') });
  await expect(page.locator('.pm-cards .pmcard[data-pattern-id="fire"] .pmcard-nm')).toHaveText('Fire');
  expect(await page.locator('.pm-cards .pmcard[data-pattern-id="fire"] .pmcard-nm').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await expect(page.getByTestId('section-pattern-patch-default-outer-circle')).toHaveText('Fire');
  await expect(page.getByTestId('section-pattern-patch-default-inner-circle')).toHaveText('Fire');

  await page.getByTestId('section-target-patch-default-inner-circle').click();
  await expect(page.getByTestId('section-target-patch-default-inner-circle')).toHaveClass(/\bon\b/);
  await expect(page.getByTestId('pattern-bank-scope')).toContainText('Inner circle · GPIO 17');
  await expect(page.getByTestId('pattern-bank-scope')).toContainText('only this section');
  await page.locator('.pm-cards .pmcard[data-pattern-id="ocean"]').click();
  await expect(page.getByTestId('section-pattern-patch-default-outer-circle')).toHaveText('Fire');
  await expect(page.getByTestId('section-pattern-patch-default-inner-circle')).toHaveText('Ocean');
  await page.getByTestId('stack-new').click();
  await page.getByTestId('look-name').fill('Two GPIO look');
  await page.getByTestId('look-save-preset').click();
  await expect.poll(() => page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}');
    return saved.devices?.standaloneController?.looks?.some(look => look.label === 'Two GPIO look');
  })).toBe(true);
  await page.getByRole('tab', { name: /Project stacks/ }).click();
  const stackCard = page.getByTestId('project-stack-card').filter({ hasText: 'Two GPIO look' });
  await expect(page.getByTestId('stack-save-bar')).toContainText('Outer circle');
  await expect(page.getByTestId('stack-save-bar')).toContainText('Fire');
  await expect(page.getByTestId('stack-save-bar')).toContainText('Inner circle');
  await expect(page.getByTestId('stack-save-bar')).toContainText('Ocean');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('section-pattern-patch-default-outer-circle')).toHaveText('Fire');
  await expect(page.getByTestId('section-pattern-patch-default-inner-circle')).toHaveText('Ocean');
  await issueRegisteredPatternAuthorization(page);

  await page.getByTestId('section-target-patch-default-inner-circle').click();
  await page.locator('.pm-cards .pmcard[data-pattern-id="plasma"]').click();
  await page.getByTitle('Install the current look on the card').click();
  await expect.poll(() => configRequests.length).toBe(1);
  const installed = configRequests[0];
  expect(installed.led.outputs.map(output => [output.pin, output.pixels])).toEqual([[16, 27], [17, 17]]);
  expect(installed.zones.map(zone => zone.patternId)).toEqual(['fire', 'plasma']);
  const startup = installed.looks.find(look => look.id === installed.startupPatternId);
  expect(startup.mode).toBe('combo');
  expect(startup.zones.map(zone => zone.patternId)).toEqual(['fire', 'plasma']);
  await page.setViewportSize({ width: 320, height: 700 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 2)).toBe(true);
  await page.evaluate(() => { document.documentElement.dataset.theme = 'daylight'; });
  await expect.poll(() => page.locator('.pm-section-item').first().evaluate(element => getComputedStyle(element).color)).not.toBe('rgb(255, 255, 255)');
});

// Symmetry sides: a piece with sides chooses, per look, whether the sides mirror
// each other or play their own. The fixture puts the model in the project
// directly (layout.symmetry, pattern.sidesMirrored).
function createSymmetryProject(id = 'symmetry-sides', sidesMirrored = true) {
  const project: any = createPiecePreviewProject(id);
  project.layout.symmetry = {
    fold: 2,
    orientation: 'mirror',
    sides: [
      { id: 'side-1', label: 'Left side', stripIds: ['default-outer-circle'] },
      { id: 'side-2', label: 'Right side', stripIds: ['default-inner-circle'] },
    ],
  };
  project.pattern = { ...(project.pattern || {}), sidesMirrored };
  return project;
}

const sectionRows = (page: any) => page.locator('[data-testid^="section-target-"]');

test('the sides choice appears only when the piece has symmetry', async ({ page }) => {
  const project = createPiecePreviewProject('no-symmetry-no-sides');
  await gotoSavedProjectPatterns(page, project);
  await expect(page.getByTestId('pattern-section-list')).toBeVisible();
  await expect(page.getByTestId('pattern-sides')).toHaveCount(0);
  await expect(page.getByTestId('sides-hint')).toHaveCount(0);
});

test('switching the sides choice changes the section chips and the hint', async ({ page }) => {
  await gotoSavedProjectPatterns(page, createSymmetryProject('symmetry-switch', true));
  const control = page.getByTestId('pattern-sides');
  await expect(control).toBeVisible();
  await expect(page.getByText('In this look, the sides')).toBeVisible();
  await expect(control.getByRole('button', { name: 'Mirror each other' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('sides-hint')).toHaveText('Pick a pattern for Left side. The other side plays it as a mirror image.');
  // Mirrored: one chip for both sides (plus the whole-piece row).
  await expect(sectionRows(page).filter({ hasText: 'Both sides, mirrored' })).toHaveCount(1);
  await expect(sectionRows(page).filter({ hasText: 'Right side' })).toHaveCount(0);
  await expect(sectionRows(page).filter({ hasText: 'Both sides, mirrored' })).toContainText(/2 strips · \d+ LEDs/);

  await control.getByRole('button', { name: 'Play their own' }).click();
  await expect(control.getByRole('button', { name: 'Play their own' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('sides-hint')).toHaveText('Each side gets its own pattern.');
  await expect(sectionRows(page).filter({ hasText: 'Left side' })).toHaveCount(1);
  await expect(sectionRows(page).filter({ hasText: 'Right side' })).toHaveCount(1);
  await expect(sectionRows(page).filter({ hasText: 'Both sides, mirrored' })).toHaveCount(0);
  // Sides never claim the GPIO-spanning copy, and the v1 mirror note is gone.
  await expect(page.getByTestId('section-spans-gpios')).toHaveCount(0);
  await expect(page.getByTestId('section-mirror-note')).toHaveCount(0);
});

test('a saved look keeps how it plays its sides and reopening restores it', async ({ page }) => {
  await gotoSavedProjectPatterns(page, createSymmetryProject('symmetry-save', true));
  const control = page.getByTestId('pattern-sides');
  const savedSides = () => page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}');
    return Object.fromEntries((saved.devices?.standaloneController?.looks || []).map((look: any) => [look.label, look.sidesMirrored]));
  });

  await control.getByRole('button', { name: 'Play their own' }).click();
  await page.locator('.pm-cards .pmcard[data-pattern-id="aurora"]').click();
  await page.getByTestId('stack-new').click();
  await page.getByTestId('look-name').fill('Sides own look');
  await page.getByTestId('look-save-preset').click();
  await expect(page.getByTestId('look-save-status')).toContainText('Saved in project');

  await page.getByTestId('stack-new').click();
  await control.getByRole('button', { name: 'Mirror each other' }).click();
  await page.getByTestId('look-name').fill('Sides mirrored look');
  await page.getByTestId('look-save-preset').click();
  await expect(page.getByTestId('look-save-status')).toContainText('Saved in project');

  await expect.poll(savedSides).toEqual({ 'Sides own look': false, 'Sides mirrored look': true });

  // Reopening each look restores its own choice.
  await page.getByRole('tab', { name: /Project stacks/ }).click();
  await page.getByTestId('project-stack-card').filter({ hasText: 'Sides own look' }).getByRole('button', { name: /Edit Sides own look/ }).click();
  await expect(control.getByRole('button', { name: 'Play their own' })).toHaveAttribute('aria-pressed', 'true');
  await expect(sectionRows(page).filter({ hasText: 'Right side' })).toHaveCount(1);
  await page.getByTestId('project-stack-card').filter({ hasText: 'Sides mirrored look' }).getByRole('button', { name: /Edit Sides mirrored look/ }).click();
  await expect(control.getByRole('button', { name: 'Mirror each other' })).toHaveAttribute('aria-pressed', 'true');
  await expect(sectionRows(page).filter({ hasText: 'Both sides, mirrored' })).toHaveCount(1);
});

test('an ordinary section shows no mirror note', async ({ page }) => {
  const project = createPiecePreviewProject('no-mirror-note');
  await gotoSavedProjectPatterns(page, project);
  await page.getByTestId('section-target-patch-default-outer-circle').click();
  await expect(page.getByTestId('section-mirror-note')).toHaveCount(0);
});

test('a section spanning two GPIOs exposes one pattern scope and opens its strip in Layout', async ({ page }) => {
  const project = createPiecePreviewProject('spanning-gpio-section');
  const outer = project.layout.wiring.runs.find(run => run.source?.stripId === 'default-outer-circle')!;
  const inner = project.layout.wiring.runs.find(run => run.source?.stripId === 'default-inner-circle')!;
  project.layout.wiring.runs = [
    { ...outer, id: 'outer-first', source: { ...outer.source, from: 0, to: 12 } },
    { ...outer, id: 'outer-second', source: { ...outer.source, from: 13, to: 26 } },
    inner,
  ];
  project.layout.wiring.outputs = [
    { id: 'out1', name: 'First output', pin: 16, runIds: ['outer-first'] },
    { id: 'out2', name: 'Second output', pin: 17, runIds: ['outer-second', inner.id] },
  ];
  await gotoSavedProjectPatterns(page, project);

  await expect(page.getByTestId('section-gpio-patch-default-outer-circle')).toHaveText('GPIO 16 · GPIO 17');
  await page.getByTestId('section-target-patch-default-outer-circle').click();
  await expect(page.getByTestId('section-spans-gpios')).toContainText("these GPIOs share this section's pattern");
  await page.getByTestId('open-spanning-section-in-layout').click();
  await expect(page).toHaveURL(/#screen=layout&mode=draw/);
  const selectedRuns = page.locator('.la-strip-row').filter({ hasText: 'Outer circle' });
  await expect(selectedRuns).toHaveCount(1);
  await expect(selectedRuns.first()).toHaveClass(/\bsel\b/);
  await expect(page.getByTestId('gpio-group-17').locator('.la-gpio-linked')).toContainText('Continues Outer circle');
});

test('rapid duplicate Install clicks start only one card write', async ({ page }) => {
  const project = createPiecePreviewProject('piece-preview-single-install');
  const configRequests: any[] = [];
  let releaseConfig: (() => void) | null = null;
  const configGate = new Promise<void>(resolve => { releaseConfig = resolve; });
  await mockVerifiedInstallCard(page, project, 'lw-pattern-single-install', {
    onConfigRequest: config => configRequests.push(config),
    configGate: () => configGate,
  });
  await gotoSavedProjectPatterns(page, project);

  const install = page.getByTitle('Install the current look on the card');
  await expect(install).toBeEnabled();
  await Promise.all([
    install.dispatchEvent('click'),
    install.dispatchEvent('click'),
  ]);
  await expect.poll(() => configRequests.length).toBeGreaterThan(0);
  await page.waitForTimeout(200);
  expect(configRequests).toHaveLength(1);
  releaseConfig?.();
});

test('a saved edit of the installed project can be installed on the same card', async ({ page }) => {
  const project = createPiecePreviewProject('piece-preview-edited-install');
  const cardId = 'lw-pattern-edited-install';
  const fingerprint = cardProjectFingerprint(project);
  const configRequests: any[] = [];
  // Catch any unmocked card request before it can reach a physical device.
  await page.route(/^http:\/\/(?:lightweaver\.local|192\.168\.\d+\.\d+)\//, route => route.abort());
  await mockVerifiedInstallCard(page, project, cardId, {
    onConfigRequest: config => configRequests.push(config),
  });
  await page.addInitScript(({ id, projectFingerprint }) => {
    if (localStorage.getItem('lw_project_lifecycle_v1')) return;
    localStorage.setItem('lw_project_lifecycle_v1', JSON.stringify({
      version: 2, dirty: false, persistedDestination: 'browser',
      installation: {
        cardId: id, projectRevision: 0, projectFingerprint,
        studioFingerprint: projectFingerprint,
      },
    }));
  }, { id: cardId, projectFingerprint: fingerprint });
  await gotoSavedProjectPatterns(page, project);
  await expect(page.getByTitle('Install the current look on the card')).toBeEnabled();

  await page.locator('.pm-cards .pmcard[data-pattern-id="aurora"]').click();
  await setRangeValue(page.getByTestId('look-brightness-slider'), '0.3');
  await page.getByTestId('stack-new').click();
  await page.getByTestId('look-name').fill('Aurora — steady 30%');
  await expect(page.getByTestId('look-save-preset')).toHaveText('Save look in project');
  await page.getByTestId('look-save-preset').click();
  await expect(page.getByTestId('look-save-status')).toContainText('Saved in project');
  await expect.poll(() => page.evaluate(() => {
    const project = JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}');
    return project.devices?.standaloneController?.looks?.some(look => look.label === 'Aurora — steady 30%');
  })).toBe(true);
  await expect.poll(() => page.evaluate(async () => {
    const project = JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}');
    const { cardProjectFingerprint } = await import('/src/lib/cardProjectResolver.js');
    return cardProjectFingerprint(project);
  })).not.toBe(fingerprint);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect.poll(() => page.evaluate(async () => (
    (await import('/src/lib/cardLink.js')).getCardLinkState().readiness?.cardId
  ))).toBe(cardId);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('lw_project_lifecycle_v1') || '{}').installation)).toBeNull();
  await expect(page.getByTitle('Install the current look on the card')).toBeEnabled();
  await page.getByTitle('Install the current look on the card').click();

  await expect.poll(() => configRequests.length).toBe(1);
  expect(configRequests[0].piece.id).toBe(project.id);
});

test('Patterns opens and starts the wiring light test for a changed same-GPIO section layout', async ({ page }) => {
  const project = createPiecePreviewProject('piece-preview-section-split');
  project.layout.wiring.outputs = [{
    id: 'one-output', name: 'One output', pin: 18,
    runIds: project.layout.wiring.runs.filter(run => run.type === 'strip').map(run => run.id),
  }];
  const targetOutput = compileProjectWiring(project).outputs[0];
  const configRequests: any[] = [];
  await page.route(/^http:\/\/(?:lightweaver\.local|192\.168\.\d+\.\d+)\//, route => route.abort());
  await mockVerifiedInstallCard(page, project, 'lw-pattern-section-split', {
    onConfigRequest: config => configRequests.push(config),
  });
  await page.route('**/api/wiring/status', route => route.fulfill({ json: {
    app: 'Lightweaver', ok: true, state: 'known-good', hasCandidate: false,
    cardId: 'lw-pattern-section-split', firmwareVersion: '1.0.0', buildId: 'pattern-install-build',
    outputs: [{
      id: targetOutput.id, pin: 18, pixels: targetOutput.pixels,
      segments: [{ id: 'one-output-full', count: targetOutput.pixels, direction: 'forward' }],
    }],
  } }));
  await gotoSavedProjectPatterns(page, project);
  await issueRegisteredPatternAuthorization(page);

  await page.getByTitle('Install the current look on the card').click();

  await expect(page).toHaveURL(/#screen=card&section=setup&task=install-project&next=patterns/);
  await expect(page.getByRole('heading', { name: 'Check and install on this card' })).toBeVisible();
  await expect.poll(() => configRequests.length).toBe(1);
});

test('Patterns routes an unexpected staged reply to the existing candidate without retrying config', async ({ page }) => {
  const project = createPiecePreviewProject('piece-preview-staged-reply');
  const configRequests: any[] = [];
  await page.route(/^http:\/\/(?:lightweaver\.local|192\.168\.\d+\.\d+)\//, route => route.abort());
  await mockVerifiedInstallCard(page, project, 'lw-pattern-staged-reply', {
    onConfigRequest: config => configRequests.push(config), stagedConfig: true,
  });
  await page.route('**/api/wiring/status', route => route.fulfill({ json: {
    app: 'Lightweaver', ok: true, state: 'known-good', hasCandidate: false,
    cardId: 'lw-pattern-staged-reply', buildId: 'pattern-install-build',
    outputs: compileProjectWiring(project).outputs,
  } }));
  await gotoSavedProjectPatterns(page, project);
  await issueRegisteredPatternAuthorization(page);

  await page.getByTitle('Install the current look on the card').click();

  await expect(page).toHaveURL(/#screen=card&section=setup&task=install-project&next=patterns&resume=candidate/);
  await expect(page.getByRole('heading', { name: 'Check and install on this card' })).toBeVisible();
  await page.waitForTimeout(750);
  expect(configRequests).toHaveLength(1);
});

test('a saved mix sharing a built-in pattern ID remains a distinct playlist entry', async ({ page }) => {
  const project = createPiecePreviewProject('piece-preview-mix-pattern-id-collision');
  project.devices.standaloneController.looks = [{
    id: 'aurora', label: 'Aurora saved mix',
    defaultLook: { patternId: 'aurora', brightness: 0.3 },
  }];
  project.devices.standaloneController.playlist = [];
  const duplicateKeyWarnings: string[] = [];
  page.on('console', message => {
    if (message.type() === 'error' && message.text().includes('same key')) duplicateKeyWarnings.push(message.text());
  });
  await gotoSavedProjectPatterns(page, project);

  await expect(page.locator('.pm-cards .pmcard[data-pattern-id="aurora"]')).toHaveCount(1);
  await page.getByRole('tab', { name: /Project stacks/ }).click();
  const savedMix = page.getByTestId('project-stack-card').filter({ hasText: 'Aurora saved mix' });
  await expect(savedMix).toBeVisible();
  await savedMix.getByRole('button', { name: /Edit Aurora saved mix/ }).click();
  await page.getByTestId('stack-save-add').click();
  await expect.poll(() => page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}');
    return saved.devices?.standaloneController?.playlist?.find(item => item.lookId === 'aurora')?.type;
  })).toBe('combo');
  expect(duplicateKeyWarnings).toHaveLength(0);
});

test('updating an imported mix with orphaned section IDs exports its new all-section brightness', async ({ page }) => {
  const project = createPiecePreviewProject('piece-preview-orphaned-mix');
  const oldMix = {
    id: 'combo-aurora', label: 'Aurora — steady 30%',
    defaultLook: { patternId: 'aurora', brightness: 1 },
    sectionLooks: { 'old-section-one': { patternId: 'aurora', brightness: 1 } },
  };
  const otherMix = {
    id: 'three-colors', label: 'Three colors',
    defaultLook: { patternId: 'fire', brightness: 0.7 },
    sectionLooks: { 'old-section-two': { patternId: 'ocean', brightness: 0.6 } },
  };
  project.devices.standaloneController.looks = [oldMix, otherMix];
  project.devices.standaloneController.playlist = [
    { id: 'combo-combo-aurora', type: 'combo', lookId: oldMix.id, label: oldMix.label, enabled: true },
    { id: 'combo-three-colors', type: 'combo', lookId: otherMix.id, label: otherMix.label, enabled: true },
  ];
  await gotoSavedProjectPatterns(page, project);

  const blockers = page.getByTestId('pattern-install-blockers');
  const oldFix = blockers.getByRole('button', { name: `Update sections for ${oldMix.label}`, exact: true });
  const otherFix = blockers.getByRole('button', { name: `Update sections for ${otherMix.label}`, exact: true });
  await expect(oldFix).toBeVisible();
  await expect(otherFix).toBeVisible();
  await page.getByRole('tab', { name: /Project stacks/ }).click();
  await page.getByTestId('project-stack-card').filter({ hasText: oldMix.label }).getByRole('button', { name: /^Edit / }).click();
  await setRangeValue(page.getByTestId('look-brightness-slider'), '0.57');
  await expect(page.getByTestId('look-brightness-readout')).toContainText('57');
  await otherFix.click();
  await expect(otherFix).toHaveCount(0);
  await expect(oldFix).toBeVisible();
  const install = page.getByTestId('pattern-install-on-card');
  await expect(install).toBeDisabled();
  await expect(install).toHaveAttribute('aria-describedby', 'pattern-install-blockers');
  await expect(page.getByTestId('look-name')).toHaveValue(oldMix.label);
  await expect(page.getByTestId('look-brightness-readout')).toContainText('57');
  await expect.poll(() => page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}');
    const looks = saved.devices?.standaloneController?.looks || [];
    const repaired = looks.find(look => look.id === 'three-colors');
    const stillStale = looks.find(look => look.id === 'combo-aurora');
    return {
      repairedBrightness: repaired?.defaultLook?.brightness,
      repairedVersion: repaired?.sectionSnapshotVersion,
      repairedHasRemovedSection: Object.hasOwn(repaired?.sectionLooks || {}, 'old-section-two'),
      otherHasRemovedSection: Object.hasOwn(stillStale?.sectionLooks || {}, 'old-section-one'),
    };
  })).toEqual({
    repairedBrightness: 0.7,
    repairedVersion: 1,
    repairedHasRemovedSection: false,
    otherHasRemovedSection: true,
  });
  await page.getByTestId('stack-review').getByRole('button', { name: `Update sections for ${oldMix.label}` }).click();
  await expect(install).not.toHaveAttribute('aria-describedby', 'pattern-install-blockers');
  await expect(page.getByTestId('section-target-all')).toHaveClass(/\bon\b/);
  await setRangeValue(page.getByTestId('look-brightness-slider'), '0.3');
  await expect(page.getByTestId('look-brightness-readout')).toContainText('30');
  await page.getByTestId('look-save-preset').click();
  await expect.poll(() => page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}');
    return saved.devices?.standaloneController?.looks?.find(look => look.id === 'combo-aurora')?.defaultLook?.brightness;
  })).toBe(0.3);

  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}'));
  expect(saved.devices.standaloneController.looks.find(look => look.id === 'three-colors')?.defaultLook?.brightness).toBe(0.7);
  expect(saved.devices.standaloneController.looks).toHaveLength(2);
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: /Card tools/ }).click();
  await page.getByRole('menuitem', { name: /Download setup/ }).click();
  const download = await downloadPromise;
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  const config = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const exportedMix = config.looks.find(look => look.id === 'combo-combo-aurora');
  expect(exportedMix?.zones).toHaveLength(2);
  expect(exportedMix.zones.every(zone => zone.brightness === 0.3)).toBe(true);
  expect(config.looks.some(look => look.id === 'combo-three-colors')).toBe(true);
});

test('an edit made during verification remains a draft above the installed snapshot', async ({ page }) => {
  const project = createPiecePreviewProject('piece-preview-install-newer-draft');
  let posted = false;
  let releaseVerification: (() => void) | null = null;
  const verificationGate = new Promise<void>(resolve => { releaseVerification = resolve; });
  await mockVerifiedInstallCard(page, project, 'lw-pattern-newer-draft', {
    onConfigRequest: () => { posted = true; },
    posted: () => posted,
    verificationGate: () => verificationGate,
  });
  await gotoSavedProjectPatterns(page, project);

  const innerTarget = page.getByTestId('section-target-patch-default-inner-circle');
  const install = page.getByTitle('Install the current look on the card');
  await innerTarget.click();
  await page.locator('.pm-cards .pmcard[data-pattern-id="plasma"]').click();
  await install.click();
  await expect.poll(() => posted).toBe(true);
  await expect(install).toBeDisabled();

  await page.locator('.pm-cards .pmcard[data-pattern-id="ripple"]').click();
  await expect(page.getByTestId('pattern-preview-meta')).toContainText('Ripple');
  releaseVerification?.();
  await expect(install).toBeDisabled();
  await expect(page.getByRole('alert')).toContainText('verify that this exact Studio project is still installed');
  // ...and it is still there once everything in flight has landed. The install
  // started before the authorization was lost and finishes about a second
  // later, after a deployment verification, an evidence read and a preview
  // push; it used to end with "clear the status", which wiped this warning
  // roughly 12ms after it appeared. The owner was then told nothing at all and
  // would send lights believing the card still held their project. A finished
  // save may report its own success; it may not erase someone else's warning.
  // Matched by text, not by role: the element's role flips between alert and
  // status as other state settles, which is not what this is about.
  await page.waitForTimeout(1200);
  await expect(page.getByText(/verify that this exact Studio project is still installed/))
    .toBeVisible();
  await page.waitForTimeout(300);

  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('lw_project_lifecycle_v1') || '{}').dirty)).toBe(true);
  await expect(page.getByTestId('workspace-notice')).toHaveCount(0);
  await expect(page.getByTestId('pattern-preview-meta')).toContainText('Ripple');
  await expect(innerTarget).toHaveClass(/\bon\b/);
  await expect.poll(() => page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}');
    return saved.layout?.patchBoard?.patches?.[1]?.playback?.patternId;
  })).toBe('plasma');
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}'));
  expect(saved.devices.standaloneController.playlist[0].patternId).toBe('plasma');
});

test('a rejected Install preserves canonical Studio state and the current draft', async ({ page }) => {
  const project = createPiecePreviewProject('piece-preview-rejected-install');
  const canonicalBefore = JSON.stringify(project.layout.patchBoard);
  await mockVerifiedInstallCard(page, project, 'lw-pattern-rejected-install', { failConfig: true });
  await gotoSavedProjectPatterns(page, project);

  await page.getByTestId('section-target-patch-default-inner-circle').click();
  await page.locator('.pm-cards .pmcard[data-pattern-id="plasma"]').click();
  await page.getByTitle('Install the current look on the card').click();

  await expect(page.getByTitle('Install the current look on the card')).toHaveText(/Retry card save/);
  await expect(page.getByTestId('pattern-preview-meta')).toContainText('Plasma');
  await page.waitForTimeout(650);
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}'));
  expect(JSON.stringify(saved.layout.patchBoard)).toBe(canonicalBefore);
  expect(saved.devices.standaloneController.playlist).toHaveLength(0);
});

test('v3 patterns mounts the mockup shell with a chip-ready catalog', async ({ page }) => {
  await gotoFreshPatterns(page);

  // The mockup shell and the browse grid render.
  await expect(page.locator('.pm')).toBeVisible();
  await expect(page.locator('.pm-stripfinder')).toHaveCount(0);
  await expect(page.getByText('Strip finder', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Try next order' })).toHaveCount(0);
  await expect(page.locator('.pm-section-list')).toBeVisible();

  // The catalog starts with one exact 24-card batch.
  await expect(page.locator('.pm-cards .pmcard')).toHaveCount(24);
  // U2-build item 3: the header's own "N shown of M chip-ready" count could
  // read as MORE shown than exist the moment a saved look or custom pattern
  // was on the bank (filtered.length counted across mixes + custom patterns
  // + real patterns, divided against real patterns alone). It was dropped;
  // the correctly-scoped count lives in `pt-count`, next to the category
  // chips, and is asserted there instead.
  await expect(page.locator('.pt-count')).toContainText(`of ${REAL_PATTERNS.length} shown`);
});

test('Warm Fade plays and saves at the chosen speed directly in Patterns', async ({ page }) => {
  await gotoFreshPatterns(page);
  await page.getByTestId('section-target-all').click();
  await page.getByRole('button', { name: 'Warm', exact: true }).click();
  const tile = page.locator('.pm-cards .pmcard[data-pattern-id="warm-fade"]');
  await expect(tile).toContainText('Warm Fade');
  await tile.click();
  await expect(tile).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('section-pattern-all')).toHaveText('Warm Fade');
  const preview = page.getByTestId('pattern-piece-preview');
  await expect(preview).toHaveAttribute('data-preview-patterns', 'warm-fade,warm-fade');
  await expect(preview.locator('canvas')).toBeVisible();

  await setRangeValue(page.getByTestId('look-speed-slider'), '868');
  await expect(page.getByTestId('look-speed-readout')).toHaveText('1.75×');
  await page.getByTestId('stack-new').click();
  await page.getByTestId('look-name').fill('Gallery Warm Fade');
  await page.getByTestId('look-save-preset').click();
  await expect(page.getByTestId('look-save-status')).toContainText('Saved in project');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('tab', { name: /Project stacks/ }).click();
  const stack = page.getByTestId('project-stack-card').filter({ hasText: 'Gallery Warm Fade' });
  await stack.getByRole('button', { name: 'Edit Gallery Warm Fade' }).click();
  await expect(page.getByTestId('look-speed-readout')).toHaveText('1.75×');
  await expect(preview).toHaveAttribute('data-preview-patterns', 'warm-fade,warm-fade');
});

for (const [label, capabilities] of [
  ['keeps native section playback', { warmFade: 1 }],
  ['asks for a card update', undefined],
] as const) {
  test('Warm Fade install ' + label, async ({ page }) => {
    const project = createPiecePreviewProject('warm-fade-install');
    const cardWrites: any[] = [];
    await mockVerifiedInstallCard(page, project, 'lw-warm-fade', {
      capabilities,
      rejectWarmFadeControl: !capabilities,
      onConfigRequest: config => cardWrites.push(config),
    });
    await gotoSavedProjectPatterns(page, project);
    await page.route('**/api/zones', route => route.fulfill({
      json: { zones: compileProjectWiring(project).zones },
    }));
    await page.getByTestId('section-target-patch-default-inner-circle').click();
    await page.locator('.pm-cards .pmcard[data-pattern-id="warm-fade"]').click();
    await setRangeValue(page.getByTestId('look-speed-slider'), '868');
    await page.getByTitle('Install the current look on the card').click();

    if (capabilities) {
      await expect.poll(() => cardWrites.at(-1)?.zones?.find(zone => zone.id === 'default-inner-circle'))
        .toEqual(expect.objectContaining({ patternId: 'warm-fade', speed: 1.75 }));
    } else {
      await expect(page.getByTestId('pattern-install-on-card')).toHaveText('Retry card save');
      await expect(page.getByTestId('pattern-card-status')).toContainText('Update this card to play Warm Fade.');
      expect(cardWrites).toEqual([]);
    }
  });
}

test('Advanced exposes a gentle bounded breathing envelope', async ({ page }) => {
  await gotoFreshPatterns(page);
  await page.getByTestId('section-target-all').click();

  await expect(page.getByTestId('breathe-summary')).toHaveText('Breathe off');
  await page.locator('.pmx-advanced summary').click();
  await page.getByLabel('Breathe', { exact: true }).check();

  await expect(page.getByTestId('breathe-lower-slider')).toHaveValue('85');
  await expect(page.getByTestId('breathe-upper-slider')).toHaveValue('100');
  await expect(page.getByTestId('breathe-cycle-slider')).toHaveValue('9');

  await setRangeValue(page.getByTestId('breathe-lower-slider'), '78');
  await setRangeValue(page.getByTestId('breathe-upper-slider'), '96');
  await setRangeValue(page.getByTestId('breathe-cycle-slider'), '14');

  await expect(page.getByTestId('breathe-summary')).toHaveText('Breathe · 78–96% · 14s');
  await expect(page.getByTestId('breathe-lower-slider')).toHaveAttribute('max', '96');
  await expect(page.getByTestId('breathe-upper-slider')).toHaveAttribute('min', '78');

  await setRangeValue(page.getByTestId('breathe-lower-slider'), '92');
  await setRangeValue(page.getByTestId('breathe-upper-slider'), '92');
  await expect(page.getByTestId('breathe-summary')).toHaveText('Breathe · 92% steady');

  const sectionTarget = page.locator('[data-testid^="section-target-"]:not([data-testid="section-target-all"])').first();
  await sectionTarget.click();
  await page.getByLabel('Breathe', { exact: true }).check();
  await setRangeValue(page.getByTestId('breathe-lower-slider'), '76');
  await setRangeValue(page.getByTestId('breathe-upper-slider'), '94');
  await setRangeValue(page.getByTestId('breathe-cycle-slider'), '12');
  await page.getByTestId('section-target-all').click();
  await expect(page.getByTestId('breathe-summary')).toHaveText('Breathe · 92% steady');
  await sectionTarget.click();
  await expect(page.getByTestId('breathe-summary')).toHaveText('Breathe · 76–94% · 12s');

  await page.getByTestId('stack-new').click();
  await page.getByTestId('look-save-preset').click();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('lw_autosave_v3') || '')).toContain('"breatheLowerPct":92');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('.pmx-advanced summary').click();
  await page.getByTestId('section-target-all').click();
  await expect(page.getByTestId('breathe-summary')).toHaveText('Breathe · 92% steady');
  await page.getByTestId('look-reset').click();
  await expect(page.getByTestId('breathe-summary')).toHaveText('Breathe off');
  await expect(page.getByTestId('breathe-lower-slider')).toHaveCount(0);
});

test('Patterns reports a blocked card-page popup with a recovery action', async ({ page }) => {
  await pairReadyPatternCard(page, 'lw-card-page-popup');
  await page.addInitScript(() => {
    window.open = () => null;
  });
  await gotoFreshPatterns(page);

  await page.getByRole('button', { name: 'Open card page' }).click();

  const alert = page.getByRole('alert').filter({ hasText: 'browser blocked the card window' });
  await expect(alert).toBeVisible();
  await expect(alert).toContainText('Allow popups for Studio, then try again.');
});

test('a duplicate encoder press is resolved before Patterns renders', async ({ page }) => {
  const project = createDefaultProject();
  project.devices.standaloneController.controls.encoder.press = 6;

  await page.addInitScript((savedProject) => {
    localStorage.setItem('lw_autosave_v3', JSON.stringify(savedProject));
  }, project);
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await openStudioPlace(page, 'Patterns');

  await expect(page.locator('.pm')).toBeVisible();
  await expect(page.getByTestId('hardware-configuration-warning')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Save project to card', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Card tools' })).toBeEnabled();
});

test('a genuine GPIO conflict still points back to wiring', async ({ page }) => {
  const project = createDefaultProject();
  project.devices.standaloneController.controls.encoder.a = 5;

  await page.addInitScript((savedProject) => {
    localStorage.setItem('lw_autosave_v3', JSON.stringify(savedProject));
  }, project);
  await page.goto('/#screen=patterns', { waitUntil: 'domcontentloaded' });

  const warning = page.getByTestId('hardware-configuration-warning');
  await expect(warning).toContainText('GPIO 5');
  await expect(warning.getByRole('button', { name: 'Fix automatically' })).toHaveCount(0);
  await warning.getByRole('button', { name: 'Fix wiring' }).click();
  await expect(page).toHaveURL(/#screen=layout&mode=draw$/);
});

test('first load reads warm (Lava Lamp) on a fresh, untitled project', async ({ page }) => {
  await gotoFreshPatterns(page);

  // The factory default look is aurora (green); on a fresh untitled project with
  // no saved looks the screen prefers the warm default for the INITIAL preview,
  // matching the mockup's Lava Lamp opening. Saved state is not mutated.
  await expect(page.getByTestId('pattern-preview-meta')).toContainText('Lava Lamp');
  await expect(page.locator('.pm-cards .pmcard[data-pattern-id="lava"]')).toHaveClass(/\bon\b/);
  await expect(page.getByTestId('pattern-preview-meta')).not.toContainText('Aurora');
});

test('card-to-Studio return hydrates the selected pattern and preserves bridge correlation', async ({ page }) => {
  const project = createDefaultProject();
  project.id = 'authorized-card-return-project';
  const projectFingerprint = cardProjectFingerprint(project);
  const cardId = 'lw-authorized-card-return';
  const firmwareVersion = '1.0.0';
  const buildId = 'authorized-card-return-build';
  const bootId = 'authorized-card-return-boot';
  const controlRequests: Record<string, unknown>[] = [];
  await page.addInitScript(({ savedProject, id, firmwareBuild }) => {
    localStorage.setItem('lw_autosave_v3', JSON.stringify(savedProject));
    localStorage.setItem('lw_chip_card_host', '192.168.18.70');
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({
      version: 1,
      id,
      firmwareVersion: '1.0.0',
      buildId: firmwareBuild,
    }));
  }, { savedProject: project, id: cardId, firmwareBuild: buildId });
  await page.route('**/api/zones', route => route.fulfill({ json: { zones: [
    { id: 'patch-default-outer-circle' },
    { id: 'patch-default-inner-circle' },
  ] } }));
  await page.route('**/api/status', route => route.fulfill({ json: {
    app: 'Lightweaver', provisioningContractVersion: 1,
    cardId, firmwareVersion, buildId, bootId,
    runtimePhase: 'ready', knownGoodProject: true,
    commandReady: true, outputReady: true,
    piece: { id: project.id }, projectFingerprint,
  } }));
  await page.route('**/api/firmware-info', route => route.fulfill({ json: {
    app: 'Lightweaver', cardId, firmwareVersion, buildId, bootId,
    projectId: project.id, projectRevision: 0, projectFingerprint,
  } }));
  await page.route('**/api/control', async route => {
    controlRequests.push(JSON.parse(route.request().postData() || '{}'));
    await route.fulfill({ json: { ok: true } });
  });
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.evaluate(async authorization => {
    const { issueCardEditAuthorization } = await import('/src/lib/cardEditAuthorization.js');
    if (!issueCardEditAuthorization(authorization)) throw new Error('test authorization was rejected');
    window.history.replaceState(null, '', `${window.location.pathname}?cardBridge=1&cardHost=192.168.18.70&editPattern=fire${window.location.hash}`);
    window.location.hash = '#screen=pattern';
  }, {
    intent: 'pattern:fire',
    cardId,
    firmwareVersion,
    buildId,
    bootId,
    installedProjectId: project.id,
    installedProjectFingerprint: projectFingerprint,
    studioProjectId: project.id,
    studioProjectFingerprint: projectFingerprint,
    projectGeneration: 0,
  });

  await expect(page.getByTestId('pattern-preview-meta')).toContainText('Fire');
  await expect(page.locator('.pm-cards .pmcard[data-pattern-id="fire"]')).toHaveClass(/\bon\b/);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('lw_chip_card_host'))).toBe('192.168.18.70');
  await expect.poll(() => new URL(page.url()).searchParams.get('editPattern')).toBeNull();
  const returned = new URL(page.url());
  expect(returned.searchParams.get('cardBridge')).toBe('1');
  expect(returned.searchParams.get('cardHost')).toBe('192.168.18.70');
  expect(new URLSearchParams(returned.hash.slice(1)).get('screen')).toBe('pattern');

  await page.locator('.pm-cards .pmcard[data-pattern-id="ocean"]').click();
  await expect.poll(() => controlRequests.some(request => request.patternId === 'ocean')).toBe(true);
});

test('direct Patterns navigation cannot consume a card edit intent without exact project authorization', async ({ page }) => {
  const controlRequests: Record<string, unknown>[] = [];
  const configRequests: Record<string, unknown>[] = [];
  await mockDefaultCardZones(page);
  await pairReadyPatternCard(page, 'lw-direct-pattern-bypass');
  const differentStudioProject = createDefaultProject();
  differentStudioProject.id = 'lw-direct-pattern-bypass-other-project';
  differentStudioProject.name = 'Different Studio project';
  await page.addInitScript(project => {
    localStorage.setItem('lw_autosave_v3', JSON.stringify(project));
  }, differentStudioProject);
  await page.addInitScript(() => {
    localStorage.setItem('lw_chip_card_host', 'lightweaver.local');
    (window as any).__cardEditBypassOpenCalls = [];
    window.open = ((url?: string | URL, name?: string) => {
      (window as any).__cardEditBypassOpenCalls.push({ url: String(url || ''), name: String(name || '') });
      return null;
    }) as typeof window.open;
  });
  await page.route('**/api/control', async route => {
    controlRequests.push(JSON.parse(route.request().postData() || '{}'));
    await route.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/config', async route => {
    configRequests.push(JSON.parse(route.request().postData() || '{}'));
    await route.fulfill({ json: { ok: true } });
  });

  await page.goto('/?editPattern=ocean#screen=patterns', { waitUntil: 'domcontentloaded' });

  // Refusing a card edit keeps browsing available without consuming the intent
  // or silently selecting its pattern. Only the card command is gated.
  await expect(page.locator('.pm')).toBeVisible();
  await expect(page.locator('.rail-item[aria-label="Looks"]')).toHaveAttribute('aria-current', 'page');
  await expect.poll(() => new URLSearchParams(new URL(page.url()).hash.slice(1)).get('screen')).toBe('pattern');
  await expect(page.getByTestId('pattern-gate-notice')).toContainText('That tap was not sent to the card.');
  await expect(page.getByRole('button', { name: 'Verify project in Card status', exact: true })).toBeVisible();
  await expect(page.locator('.pm-cards .pmcard[data-pattern-id="ocean"]')).not.toHaveClass(/\bon\b/);
  await expect(page.getByTestId('pattern-preview-meta')).not.toContainText('Ocean');
  expect(new URL(page.url()).searchParams.get('editPattern')).toBe('ocean');
  await page.waitForTimeout(350);
  expect(controlRequests).toHaveLength(0);
  expect(configRequests).toHaveLength(0);
  expect(await page.evaluate(() => (window as any).__cardEditBypassOpenCalls)).toHaveLength(0);
});

test('search filters the browse grid', async ({ page }) => {
  await gotoFreshPatterns(page);

  await page.getByPlaceholder('Search chip patterns').fill('ocean');

  await expect(page.locator('.pm-cards .pmcard[data-pattern-id="ocean"]')).toBeVisible();
  const shown = await page.locator('.pm-cards .pmcard').count();
  expect(shown).toBeGreaterThan(0);
  expect(shown).toBeLessThan(REAL_PATTERNS.length);
  // Every visible card label matches the query.
  for (const name of await page.locator('.pm-cards .pmcard .pmcard-nm').allTextContents()) {
    expect(name.toLowerCase()).toContain('ocean');
  }
});

test('clicking a card updates the preview', async ({ page }) => {
  const { controlRequests } = await gotoPairedReadinessPatterns(page, {
    cardId: 'lw-click-test',
    runtimePhase: 'ready',
    knownGoodProject: true,
    commandReady: true,
    playbackReady: true,
  });

  await page.locator('.pm-cards .pmcard[data-pattern-id="ocean"]').click();

  // Selected card is marked, and the preview/labels reflect Ocean.
  await expect(page.locator('.pm-cards .pmcard[data-pattern-id="ocean"]')).toHaveClass(/\bon\b/);
  await expect(page.getByTestId('pattern-preview-meta')).toContainText('Ocean');
  await expect(page.locator('.pm-preview-pane')).toContainText('Ocean');
  // Live preview pushes the selected pattern to the card.
  await expect.poll(() => controlRequests.some(r => r.patternId === 'ocean')).toBe(true);
});

test('an exact paired factory-blank card keeps Ocean local and routes into safe LED setup', async ({ page }) => {
  const { controlRequests } = await gotoPairedReadinessPatterns(page, {
    cardId: 'lw-factory-blank-patterns',
    runtimePhase: 'factory',
    knownGoodProject: false,
    commandReady: false,
  });
  await expect(page.getByTestId('card-link-status')).toContainText('Needs project');

  await page.locator('.pm-cards .pmcard[data-pattern-id="ocean"]').click();

  await expect(page.locator('.pm-cards .pmcard[data-pattern-id="ocean"]')).toHaveClass(/\bon\b/);
  await expect(page.getByTestId('pattern-preview-meta')).toContainText('Ocean');
  await page.waitForTimeout(350);
  expect(controlRequests).toHaveLength(0);
  expect(await page.evaluate(() => (window as any).__blankWorkflowOpenCalls)).toHaveLength(0);

  const setup = page.getByRole('button', { name: 'Set up LED strips and install on card' });
  await expect(setup).toBeVisible();
  await setup.click();
  await expect(page).toHaveURL(/#screen=layout(?:&mode=draw)?$/);
});

test('an exact paired ready card still applies Ocean immediately', async ({ page }) => {
  const { controlRequests } = await gotoPairedReadinessPatterns(page, {
    cardId: 'lw-ready-patterns',
    runtimePhase: 'ready',
    knownGoodProject: true,
    commandReady: true,
    playbackReady: true,
  });
  await expect(page.getByTestId('card-link-status')).toContainText('Connected');

  await page.locator('.pm-cards .pmcard[data-pattern-id="ocean"]').click();

  await expect(page.getByTestId('pattern-preview-meta')).toContainText('Ocean');
  await expect.poll(() => controlRequests.some(request => request.patternId === 'ocean')).toBe(true);
  await expect(page.getByTestId('physical-preview-status')).toHaveText('Preview sent to card');
});

test('a paired installed card that is not ready enters recovery verification, never blank setup', async ({ page }) => {
  const { controlRequests } = await gotoPairedReadinessPatterns(page, {
    cardId: 'lw-recovery-patterns',
    runtimePhase: 'recovering',
    knownGoodProject: true,
    commandReady: false,
  });

  await page.locator('.pm-cards .pmcard[data-pattern-id="ocean"]').click();

  await expect(page.getByTestId('pattern-preview-meta')).toContainText('Ocean');
  await page.waitForTimeout(350);
  expect(controlRequests).toHaveLength(0);
  await expect(page.getByRole('button', { name: 'Set up LED strips and install on card' })).toHaveCount(0);
  const recovery = page.getByRole('button', { name: 'Recover and verify card' });
  await expect(recovery).toBeVisible();
  await recovery.click();
  await expect(page).toHaveURL(/#screen=card&section=overview$/);
});

test('blank and checking Pattern tools cannot acquire a card page or mutate hardware', async ({ page }) => {
  const hardwareRequests: string[] = [];
  await page.route('**/api/config', route => {
    hardwareRequests.push('config');
    return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/recover-lights', route => {
    hardwareRequests.push('recover');
    return route.fulfill({ json: { ok: true } });
  });
  await gotoPairedReadinessPatterns(page, {
    cardId: 'lw-blank-tools', runtimePhase: 'factory',
    knownGoodProject: false, commandReady: false,
  });

  await expect(page.getByRole('button', { name: 'Save project to card', exact: true })).toBeDisabled();

  await page.getByRole('button', { name: 'Open card page' }).click();
  // U2-build item 5: "Repair LED" is gone from Card tools — Recover lights
  // (toolbar) is the one remaining control for this job. It renders
  // whenever a card is paired (this fixture persists a card identity) but
  // disables rather than vanishing while the card cannot act, so the no-leak
  // guarantee this test is about is that the disabled control does nothing.
  await expect(page.getByTestId('recover-lights')).toBeDisabled();
  await page.getByRole('button', { name: 'Card tools' }).click();
  await page.getByRole('menuitem', { name: 'Send split preview' }).click();

  expect(await page.evaluate(() => (window as any).__blankWorkflowOpenCalls)).toHaveLength(0);
  expect(hardwareRequests).toHaveLength(0);
  await expect(page.getByRole('button', { name: 'Shift colors' })).toBeDisabled();
});

test('checking evidence keeps a pattern tap local with no late card-page acquisition', async ({ page }) => {
  await page.addInitScript(() => {
    (window as any).__checkingOpenCalls = [];
    window.open = ((url?: string | URL) => {
      (window as any).__checkingOpenCalls.push(String(url || ''));
      return { closed: false, focus() {}, postMessage() {} } as any;
    }) as typeof window.open;
  });
  await gotoFreshPatterns(page);
  await expect(page.getByRole('button', { name: 'Save project to card', exact: true })).toBeDisabled();
  await page.locator('.pm-cards .pmcard[data-pattern-id="ocean"]').click();
  await page.waitForTimeout(250);
  expect(await page.evaluate(() => (window as any).__checkingOpenCalls)).toHaveLength(0);
  await expect(page.getByTestId('pattern-preview-meta')).toContainText('Ocean');
  // With no card known to Studio there is nothing to recover: the tap stays a
  // Studio preview and raises no refusal (Adrian, 2026-11-30). A known card
  // that is not ready still gets the refusal and its recovery action.
  await expect(page.getByTestId('pattern-gate-notice')).toHaveCount(0);
  await expect(page.getByTestId('physical-preview-status')).toContainText('Previewing in Studio');
});

test('Studio preview changes immediately while runtime application waits for the paired-card acknowledgement', async ({ page }) => {
  let releaseControl: (() => void) | null = null;
  await pairReadyPatternCard(page, 'lw-preview-test');
  await page.route('**/api/control', async route => {
    const request = JSON.parse(route.request().postData() || '{}');
    await new Promise<void>(resolve => { releaseControl = resolve; });
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        cardId: 'lw-preview-test',
        patternId: request.patternId,
        revision: request.revision,
      }),
    });
  });
  await gotoFreshPatterns(page);
  const cardReadout = page.getByTestId('physical-preview-status');
  // U2-build item 1: the Design target card now reads the same shared
  // send-status vocabulary as the bank's own status line and Playlist
  // (cardActionStatusLabel), instead of its own "Selected in Studio /
  // Sending to card / On the card now".
  await expect(cardReadout).toContainText('Previewing in Studio');
  await expect(page.getByRole('button', { name: /Use local card/i })).toHaveCount(0);
  await page.locator('.pm-cards .pmcard[data-pattern-id="ocean"]').click();
  // The shared link polls status in the background. A fresh report for the
  // same exact ready card must not cancel the click's short send timer.
  await page.evaluate(async () => {
    const cardLink = await import('/src/lib/cardLink.js');
    const current = cardLink.getCardLinkState();
    cardLink.reportCardStatusEnvelope({
      host: current.host,
      status: { ...current.readiness },
      transport: current.transport,
    });
  });
  await expect(page.getByTestId('pattern-preview-meta')).toContainText('Ocean');
  await expect(page.getByTestId('physical-preview-status')).toHaveText('Sending to Lightweaver');
  await expect(cardReadout).toContainText('Sending to Lightweaver');
  await expect.poll(() => Boolean(releaseControl)).toBe(true);
  releaseControl?.();
  await expect(page.getByTestId('physical-preview-status')).toHaveText('Preview sent to card');
  await expect(cardReadout).toContainText('Preview sent to card');
});

test('an old card keeps the Studio selection and offers a card software update', async ({ page }) => {
  await pairReadyPatternCard(page, 'lw-preview-test', '0.9.0');
  await page.route('**/api/control', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, patternId: 'ocean' }),
  }));
  await gotoFreshPatterns(page);

  await page.locator('.pm-cards .pmcard[data-pattern-id="ocean"]').click();
  await expect(page.getByTestId('pattern-preview-meta')).toContainText('Ocean');
  const alert = page.getByRole('alert').filter({ hasText: 'This card is running old software and cannot report which preview command it applied.' });
  await expect(alert).toBeVisible();
  await expect(alert.getByRole('button', { name: 'Update card' })).toBeVisible();
  await expect(alert.getByRole('button', { name: 'Reconnect' })).toHaveCount(0);
});

test('an invalid preview response stays bounded and does not render the card response', async ({ page }) => {
  await pairReadyPatternCard(page, 'lw-preview-test');
  await page.route('**/api/control', route => route.fulfill({
    status: 200,
    contentType: 'text/plain',
    body: 'PRIVATE-CARD-RESPONSE <script>owned</script>',
  }));
  await gotoFreshPatterns(page);
  await page.locator('.pm-cards .pmcard[data-pattern-id="ocean"]').click();
  const alert = page.getByRole('alert').filter({ hasText: /preview command/i });
  await expect(alert).toBeVisible();
  await expect(alert).not.toContainText('PRIVATE-CARD-RESPONSE');
  await expect(alert).toContainText(/could not be verified|did not answer in time/i);
  // U2-build item 1: shared send-status vocabulary (see the test above).
  await expect(page.getByTestId('physical-preview-status')).toContainText('Previewing in Studio');
});

test('missing runtime state proof recovers the card before asking for visible confirmation', async ({ page }) => {
  let recoveryCount = 0;
  await pairReadyPatternCard(page, 'lw-output-test');
  await page.route('**/api/control', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, cardId: 'lw-output-test' }),
  }));
  await page.route('**/api/wiring/status', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, state: 'known-good', currentOutputs: [] }),
  }));
  await page.route('**/api/recover-lights', route => {
    recoveryCount += 1;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        accepted: true,
        diagnostics: { nonBlackPixels: 44, brightnessByte: 180 },
      }),
    });
  });
  await page.route('**/api/reboot', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true }),
  }));
  await gotoFreshPatterns(page);

  await page.locator('.pm-cards .pmcard[data-pattern-id="ocean"]').click();
  const alert = page.getByRole('alert').filter({ hasText: 'The preview reached the card, but its runtime did not report which pattern or revision it applied.' });
  await expect(alert.getByRole('button', { name: 'Recover lights' })).toBeVisible();
  await alert.getByRole('button', { name: 'Recover lights' }).click();

  await expect(alert).toHaveCount(0);
  await expect.poll(() => recoveryCount).toBe(2);
  await expect(page.getByText('Recovery frame sent. Do you see warm white on the real LEDs?')).toBeVisible();
  await expect(page.getByRole('alert').getByRole('button', { name: 'Recover lights' })).toHaveCount(0);
});

test('production bridge transport does not replay queued selections across bridge verification', async ({ page }) => {
  const controlRequests: Record<string, unknown>[] = [];
  const installedProject = createDefaultProject();
  installedProject.activePatternId = 'plasma';
  installedProject.pattern.activePatternId = 'plasma';
  await pairReadyPatternCard(page, 'lw-bridge-test', '1.0.0', 'bridge-test-build', installedProject);
  const bridgeFixture = patternAuthorizationFixtures.get(page)!;
  await page.route('**/api/control', async route => {
    controlRequests.push(JSON.parse(route.request().postData() || '{}'));
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });
  await page.addInitScript(({ projectId, projectFingerprint }) => {
    (window as any).__bridgeOpenCalls = [];
    (window as any).__bridgeMessages = [];
    const originalOpen = window.open.bind(window);
    window.open = ((url?: string | URL, name?: string) => {
      (window as any).__bridgeOpenCalls.push({ url: String(url || ''), name });
      const popup = originalOpen('about:blank', name);
      (window as any).__bridgePopup = popup;
      if (popup) {
        Object.defineProperty(popup, 'postMessage', {
          configurable: true,
          value(message: any, targetOrigin: string) {
            (window as any).__bridgeMessages.push({ message, targetOrigin });
            queueMicrotask(() => {
              window.dispatchEvent(new MessageEvent('message', {
                origin: targetOrigin,
                source: popup,
                data: {
                  app: 'LightweaverCardBridge',
                  id: message.id,
                  ok: true,
                  version: 1,
                  response: message.type === 'firmware-info'
                    ? { app: 'Lightweaver', cardId: 'lw-bridge-test', firmwareVersion: '1.0.0', buildId: 'bridge-test-build', projectId, projectRevision: 0, projectFingerprint }
                    : message.type === 'status'
                      ? {
                          app: 'Lightweaver', provisioningContractVersion: 1,
                          cardId: 'lw-bridge-test', firmwareVersion: '1.0.0', buildId: 'bridge-test-build',
                          bootId: 'lw-bridge-test-boot', runtimePhase: 'ready', knownGoodProject: true,
                          commandReady: true, outputReady: true, playbackReady: true,
                          projectId, piece: { id: projectId }, projectRevision: 0, projectFingerprint,
                        }
                      : { ok: true, cardId: 'lw-bridge-test', patternId: message.payload?.patternId, revision: message.payload?.revision },
                },
              }));
            });
          },
        });
      }
      return popup;
    }) as typeof window.open;
  }, { projectId: bridgeFixture.project.id, projectFingerprint: bridgeFixture.projectFingerprint });
  await mockDefaultCardZones(page);
  await page.goto('/#screen=patterns', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => {
    localStorage.clear();
    localStorage.setItem('lw_local_chip_default', '1');
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({
      version: 1, id: 'lw-bridge-test', firmwareVersion: '1.0.0', buildId: 'bridge-test-build',
    }));
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await issueRegisteredPatternAuthorization(page);
  await expect(page.getByRole('button', { name: 'Save project to card', exact: true })).toBeEnabled();
  await expect(page.getByTestId('card-link-status')).toContainText('Connected');

  await page.evaluate(async () => {
    const { acquireCardBridgeFromGesture } = await import('/src/lib/cardBridge.js');
    (window as any).__bridgeAttempt = acquireCardBridgeFromGesture('lightweaver.local');
  });
  await page.evaluate(() => {
    const popup = (window as any).__bridgePopup;
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'http://lightweaver.local',
      source: popup,
      data: {
        app: 'LightweaverCardBridge',
        type: 'ready',
        host: 'lightweaver.local',
        version: 1,
      },
    }));
  });
  await expect.poll(() => page.evaluate(() => (
    (window as any).__bridgeMessages.map((entry: any) => entry.message.type)
  ))).toContain('status');
  await expect(page.getByTestId('card-link-status')).toContainText('Connected');
  expect(await page.evaluate(() => (window as any).__bridgeOpenCalls)).toHaveLength(1);

  await page.evaluate(() => {
    (document.querySelector('.pm-cards .pmcard[data-pattern-id="ocean"]') as HTMLElement).click();
    (document.querySelector('.pm-cards .pmcard[data-pattern-id="plasma"]') as HTMLElement).click();
  });
  await expect(page.getByTestId('pattern-preview-meta')).toContainText('Plasma');

  await expect(page.getByRole('alert')).toContainText('This card is not ready for pattern commands.');
  expect(controlRequests).toHaveLength(0);
  const bridgeMessages = await page.evaluate(() => (window as any).__bridgeMessages);
  expect(bridgeMessages.filter((entry: any) => entry.message.type === 'control')).toHaveLength(0);
  expect(bridgeMessages.filter((entry: any) => entry.message.type === 'status').every((entry: any) => entry.targetOrigin === 'http://lightweaver.local')).toBe(true);
});

test('a Ready pattern tap is never replayed when card readiness is lost before the bridge resolves', async ({ page }) => {
  await pairReadyPatternCard(page, 'lw-identity-race', '1.0.0', 'identity-race-build');
  await page.addInitScript(() => {
    (window as any).__identityBridgeMessages = [];
    (window as any).__heldFirmwareInfo = null;
    (window as any).__identityAuthorityLost = false;
    const originalOpen = window.open.bind(window);
    window.open = ((url?: string | URL, name?: string) => {
      const popup = originalOpen('about:blank', name);
      (window as any).__identityBridgePopup = popup;
      if (popup) {
        Object.defineProperty(popup, 'postMessage', {
          configurable: true,
          value(message: any, targetOrigin: string) {
            (window as any).__identityBridgeMessages.push({ message, targetOrigin });
            if (message.type === 'firmware-info') {
              (window as any).__heldFirmwareInfo = { message, targetOrigin };
              return;
            }
            const response = message.type === 'status'
              ? ((window as any).__identityAuthorityLost ? {
                  app: 'Lightweaver', provisioningContractVersion: 1,
                  cardId: 'lw-identity-race', firmwareVersion: '1.0.0', buildId: 'identity-race-build',
                  bootId: 'identity-race-boot-2', runtimePhase: 'recovering', knownGoodProject: true,
                  commandReady: false, outputReady: false,
                } : {
                  app: 'Lightweaver', provisioningContractVersion: 1,
                  cardId: 'lw-identity-race', firmwareVersion: '1.0.0', buildId: 'identity-race-build',
                  bootId: 'identity-race-boot', runtimePhase: 'ready', knownGoodProject: true,
                  commandReady: true, outputReady: true,
                })
              : { ok: true, cardId: 'lw-identity-race', patternId: message.payload?.patternId, revision: message.payload?.revision };
            queueMicrotask(() => window.dispatchEvent(new MessageEvent('message', {
              origin: targetOrigin,
              source: popup,
              data: { app: 'LightweaverCardBridge', id: message.id, ok: true, version: 1, response },
            })));
          },
        });
      }
      return popup;
    }) as typeof window.open;
  });
  await mockDefaultCardZones(page);
  await page.goto('/#screen=patterns', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => {
    localStorage.clear();
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({
      version: 1, id: 'lw-identity-race', firmwareVersion: '1.0.0', buildId: 'identity-race-build',
    }));
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await issueRegisteredPatternAuthorization(page);
  await useReadyBridgeTransport(page);

  await page.locator('.pm-cards .pmcard[data-pattern-id="fire"]').click();
  await page.evaluate(() => {
    const popup = (window as any).__identityBridgePopup;
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'http://lightweaver.local',
      source: popup,
      data: { app: 'LightweaverCardBridge', type: 'ready', host: 'lightweaver.local', version: 1 },
    }));
  });
  await expect.poll(() => page.evaluate(() => Boolean((window as any).__heldFirmwareInfo))).toBe(true);

  await page.route('**/api/status', route => route.fulfill({ json: {
    app: 'Lightweaver', provisioningContractVersion: 1,
    cardId: 'lw-identity-race', firmwareVersion: '1.0.0', buildId: 'identity-race-build',
    bootId: 'identity-race-boot-2', runtimePhase: 'recovering', knownGoodProject: true,
    commandReady: false, outputReady: false,
  } }));

  await page.evaluate(async () => {
    (window as any).__identityAuthorityLost = true;
    const { getSharedCardLink } = await import('/src/lib/cardLink.js');
    getSharedCardLink().dispatch({
      type: 'bridge-ping-ok', host: 'lightweaver.local',
      bridgeLifecycle: getSharedCardLink().getState().bridgeLifecycle,
      card: {
        id: 'lw-identity-race', firmwareVersion: '1.0.0', buildId: 'identity-race-build',
      },
      expectedCard: {
        id: 'lw-identity-race', firmwareVersion: '1.0.0', buildId: 'identity-race-build',
      },
      readiness: {
        app: 'Lightweaver', provisioningContractVersion: 1,
        cardId: 'lw-identity-race', firmwareVersion: '1.0.0', buildId: 'identity-race-build',
        bootId: 'identity-race-boot-2', runtimePhase: 'recovering', knownGoodProject: true,
        commandReady: false, outputReady: false,
      },
    });
  });
  await expect(page.getByRole('button', { name: 'Save project to card', exact: true })).toBeDisabled();
  await page.evaluate(() => {
    const popup = (window as any).__identityBridgePopup;
    const held = (window as any).__heldFirmwareInfo;
    window.dispatchEvent(new MessageEvent('message', {
      origin: held.targetOrigin,
      source: popup,
      data: {
        app: 'LightweaverCardBridge', id: held.message.id, ok: true, version: 1,
        response: { cardId: 'lw-identity-race', firmwareVersion: '1.0.0', buildId: 'identity-race-build' },
      },
    }));
  });

  await page.waitForTimeout(250);
  expect(await page.evaluate(() => (
    (window as any).__identityBridgeMessages
      .filter((entry: any) => entry.message.type === 'control')
      .map((entry: any) => entry.message.payload.patternId)
  ))).toEqual([]);
  await expect(page.getByTestId('pattern-preview-meta')).toContainText('Fire');
});

test('an always-on pattern tap sends once after bridge readiness without replaying through the bridge', async ({ page }) => {
  const controlRequests: Record<string, unknown>[] = [];
  await pairReadyPatternCard(page, 'lw-disable-preview');
  await page.route('**/api/control', async route => {
    controlRequests.push(JSON.parse(route.request().postData() || '{}'));
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });
  await page.addInitScript(() => {
    (window as any).__bridgeMessages = [];
    const bridge = {
      closed: false,
      postMessage(message: unknown, targetOrigin: string) {
        (window as any).__bridgeMessages.push({ message, targetOrigin });
      },
    };
    window.open = (() => bridge as any) as typeof window.open;
  });
  await page.goto('/#screen=patterns', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => {
    localStorage.clear();
    localStorage.setItem('lw_local_chip_default', '1');
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await issueRegisteredPatternAuthorization(page);
  await expect(page.getByRole('button', { name: 'Save project to card', exact: true })).toBeEnabled();

  await page.locator('.pm-cards .pmcard[data-pattern-id="ocean"]').click();
  await page.evaluate(() => {
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'http://lightweaver.local',
      data: { app: 'LightweaverCardBridge', type: 'ready', host: 'lightweaver.local', version: 1 },
    }));
  });

  await expect.poll(() => controlRequests.length).toBe(1);
  expect(controlRequests[0].patternId).toBe('ocean');
  expect((await page.evaluate(() => (window as any).__bridgeMessages)).filter((entry: any) => entry.message.type === 'control')).toHaveLength(0);
});

test('leaving Patterns invalidates a pending bridge selection', async ({ page }) => {
  const controlRequests: Record<string, unknown>[] = [];
  await pairReadyPatternCard(page, 'lw-leave-preview');
  await page.route('**/api/control', async route => {
    controlRequests.push(JSON.parse(route.request().postData() || '{}'));
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });
  await page.addInitScript(() => {
    (window as any).__bridgeMessages = [];
    const bridge = {
      closed: false,
      postMessage(message: unknown, targetOrigin: string) {
        (window as any).__bridgeMessages.push({ message, targetOrigin });
      },
    };
    window.open = (() => bridge as any) as typeof window.open;
  });
  await page.goto('/#screen=patterns', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => {
    localStorage.clear();
    localStorage.setItem('lw_local_chip_default', '1');
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await issueRegisteredPatternAuthorization(page);
  await expect(page.getByRole('button', { name: 'Save project to card', exact: true })).toBeEnabled();
  await useReadyBridgeTransport(page);

  await page.locator('.pm-cards .pmcard[data-pattern-id="ocean"]').click();
  await page.evaluate(() => { window.location.hash = '#screen=layout'; });
  await expect(page.locator('.pm')).toHaveCount(0);
  await page.evaluate(() => {
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'http://lightweaver.local',
      data: { app: 'LightweaverCardBridge', type: 'ready', host: 'lightweaver.local', version: 1 },
    }));
  });

  await page.waitForTimeout(200);
  expect(controlRequests).toHaveLength(0);
  expect((await page.evaluate(() => (window as any).__bridgeMessages)).filter((entry: any) => entry.message.type === 'control')).toHaveLength(0);
});

test('blocked automatic card window gives one concrete recovery action', async ({ page }) => {
  await pairReadyPatternCard(page, 'lw-popup-test');
  await page.addInitScript(() => {
    window.open = (() => null) as typeof window.open;
  });
  await page.goto('/#screen=patterns', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => {
    localStorage.clear();
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await issueRegisteredPatternAuthorization(page);
  await useReadyBridgeTransport(page);

  await page.locator('.pm-cards .pmcard[data-pattern-id="ocean"]').click();

  await expect(page.getByRole('alert')).toContainText(
    'Allow the Lightweaver card window, then try the pattern again.',
  );
});

test('an older card bridge points to the single Flash recovery action', async ({ page }) => {
  await pairReadyPatternCard(page, 'lw-older-bridge-test');
  const fixture = patternAuthorizationFixtures.get(page)!;
  await page.addInitScript(({ projectId, projectFingerprint }) => {
    (window as any).__olderBridgeMessages = [];
    const originalOpen = window.open.bind(window);
    window.open = ((_url?: string | URL, name?: string) => {
      const popup = originalOpen('about:blank', name);
      (window as any).__olderBridgePopup = popup;
      if (popup) Object.defineProperty(popup, 'postMessage', {
        configurable: true,
        value(message: any, targetOrigin: string) {
          (window as any).__olderBridgeMessages.push(message);
          // This card answers identity/status but predates versioned bridge
          // features. Silence would instead model an unreachable card.
          queueMicrotask(() => window.dispatchEvent(new MessageEvent('message', {
            origin: targetOrigin, source: popup,
            data: { app: 'LightweaverCardBridge', id: message.id, ok: true, response: {
              app: 'Lightweaver', provisioningContractVersion: 1,
              cardId: 'lw-older-bridge-test', firmwareVersion: '1.0.0', buildId: 'lw-older-bridge-test-build',
              bootId: 'lw-older-bridge-test-boot', runtimePhase: 'ready', knownGoodProject: true,
              commandReady: true, outputReady: true, playbackReady: true,
              projectId, piece: { id: projectId }, projectRevision: 0, projectFingerprint,
            } },
          })));
        },
      });
      return popup;
    }) as typeof window.open;
  }, { projectId: fixture.project.id, projectFingerprint: fixture.projectFingerprint });
  await page.goto('/#screen=patterns', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => {
    localStorage.clear();
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await issueRegisteredPatternAuthorization(page);
  await useReadyBridgeTransport(page);
  await expect(page.getByRole('button', { name: 'Save project to card', exact: true })).toBeEnabled();

  await page.locator('.pm-cards .pmcard[data-pattern-id="ocean"]').click();
  await page.evaluate(() => {
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'http://lightweaver.local',
      source: (window as any).__olderBridgePopup,
      data: {
        app: 'LightweaverCardBridge',
        type: 'ready',
        host: 'lightweaver.local',
      },
    }));
  });

  await expect(page.getByRole('alert')).toContainText(
    "This card is running older firmware that can't do this yet. Open Flash to update the card, then try again.",
  );
  expect(await page.evaluate(() => (window as any).__olderBridgeMessages
    .filter((message: any) => message.type === 'control'))).toEqual([]);
});

test('a legacy bridge lifecycle change blocks the next pattern before sending it', async ({ page }) => {
  const controlRequests: Record<string, unknown>[] = [];
  const installedProject = createDefaultProject();
  installedProject.activePatternId = 'plasma';
  installedProject.pattern.activePatternId = 'plasma';
  await pairReadyPatternCard(page, 'lw-legacy-test', '1.0.0', 'legacy-test-build', installedProject);
  const bridgeFixture = patternAuthorizationFixtures.get(page)!;
  await page.route('**/api/control', async route => {
    controlRequests.push(JSON.parse(route.request().postData() || '{}'));
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });
  await page.addInitScript(({ projectId, projectFingerprint }) => {
    (window as any).__legacyBridgeMessages = [];
    (window as any).__legacyReplyVersion = 1;
    const bridge = {
      closed: false,
      postMessage(message: any, targetOrigin: string) {
        (window as any).__legacyBridgeMessages.push({ message, targetOrigin });
        queueMicrotask(() => {
          window.dispatchEvent(new MessageEvent('message', {
            origin: targetOrigin,
            data: {
              app: 'LightweaverCardBridge',
              id: message.id,
              ok: true,
              ...((window as any).__legacyReplyVersion ? { version: 1 } : {}),
              response: message.type === 'firmware-info'
                ? { app: 'Lightweaver', cardId: 'lw-legacy-test', firmwareVersion: '1.0.0', buildId: 'legacy-test-build', projectId, projectRevision: 0, projectFingerprint }
                : message.type === 'status'
                  ? {
                      app: 'Lightweaver', provisioningContractVersion: 1,
                      cardId: 'lw-legacy-test', firmwareVersion: '1.0.0', buildId: 'legacy-test-build',
                      bootId: 'lw-legacy-test-boot', runtimePhase: 'ready', knownGoodProject: true,
                      commandReady: true, outputReady: true, playbackReady: true,
                      projectId, piece: { id: projectId }, projectRevision: 0, projectFingerprint,
                    }
                  : { ok: true, cardId: 'lw-legacy-test', patternId: message.payload?.patternId, revision: message.payload?.revision },
            },
          }));
        });
      },
    };
    window.open = (() => bridge as any) as typeof window.open;
  }, { projectId: bridgeFixture.project.id, projectFingerprint: bridgeFixture.projectFingerprint });
  await mockDefaultCardZones(page);
  await page.goto('/#screen=patterns', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => {
    localStorage.clear();
    localStorage.setItem('lw_local_chip_default', '1');
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({
      version: 1, id: 'lw-legacy-test', firmwareVersion: '1.0.0', buildId: 'legacy-test-build',
    }));
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await issueRegisteredPatternAuthorization(page);
  await expect(page.getByRole('button', { name: 'Save project to card', exact: true })).toBeEnabled();
  await expect(page.getByTestId('card-link-status')).toContainText('Connected');

  await page.evaluate(async () => {
    const { acquireCardBridgeFromGesture } = await import('/src/lib/cardBridge.js');
    (window as any).__legacyBridgeAttempt = acquireCardBridgeFromGesture('lightweaver.local');
  });
  await page.evaluate(() => {
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'http://lightweaver.local',
      data: {
        app: 'LightweaverCardBridge',
        type: 'ready',
        host: 'lightweaver.local',
        version: 1,
      },
    }));
  });
  await expect.poll(() => page.evaluate(() => (
    (window as any).__legacyBridgeMessages.map((entry: any) => entry.message.type)
  ))).toContain('status');
  await expect(page.getByTestId('card-link-status')).toContainText('Connected');

  await page.evaluate(() => {
    (window as any).__legacyBridgeMessages.length = 0;
    (window as any).__legacyReplyVersion = 0;
  });

  await page.evaluate(() => {
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'http://lightweaver.local',
      data: {
        app: 'LightweaverCardBridge',
        type: 'ready',
        host: 'lightweaver.local',
      },
    }));
  });
  await page.locator('.pm-cards .pmcard[data-pattern-id="ocean"]').click();

  await expect(page.getByRole('alert')).toContainText('This card is not ready for pattern commands.');
  await page.waitForTimeout(150);
  expect(controlRequests).toHaveLength(0);
  expect((await page.evaluate(() => (window as any).__legacyBridgeMessages)).filter((entry: any) => entry.message.type === 'control')).toHaveLength(0);
  await expect(page.getByRole('button', { name: 'Recover and verify card' })).toBeVisible();
});

test('setup JSON copy and download use the same compact card payload', async ({ page }) => {
  const project = createDefaultProject();
  project.id = 'setup-json-fixture';
  project.name = 'Setup JSON fixture';
  project.layout.strips[0].kaleidoscope = createDefaultKaleidoscope(project.layout.strips[0].pixelCount);
  const expected = prepareCardStoragePayload(buildCardRuntimePackageFromProject({
    projectId: project.id,
    projectName: project.name,
    strips: project.layout.strips,
    patchBoard: project.layout.patchBoard,
    wiring: project.layout.wiring,
    standaloneController: project.devices.standaloneController,
  })).json;
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => { (window as any).__copiedSetup = text; },
      },
    });
  });
  await gotoSavedProjectPatterns(page, project);

  await page.getByRole('button', { name: /Card tools/ }).click();
  await page.getByRole('menuitem', { name: /Copy setup/ }).click();
  const copied = await page.evaluate(() => (window as any).__copiedSetup || '');

  await page.getByRole('button', { name: /Card tools/ }).click();
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('menuitem', { name: /Download setup/ }).click();
  const download = await downloadPromise;
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  const downloaded = Buffer.concat(chunks).toString('utf8');

  expect(copied).toBe(downloaded);
  expect(copied).toBe(expected);
  expect(copied).not.toContain('\n');
  const config = JSON.parse(copied);
  expect(config.kaleidoscopeMappings).toHaveLength(1);
  expect(config.kaleidoscopeMappings[0].id).toBe(project.layout.strips[0].id);
  expect(config.patterns).toBeUndefined();
  expect(config.controls?.encoder?.patternCycleIds).toBeUndefined();
});

test('oversized setup JSON stops copy and download before browser side effects', async ({ page }) => {
  const project = createDefaultProject();
  project.id = 'oversized-setup-fixture';
  project.name = 'Oversized setup fixture';
  const patterns = CARD_PATTERN_BANK.slice(0, 32);
  project.devices.standaloneController.playlist = patterns.map((pattern, order) => ({
    id: pattern.id,
    label: `${pattern.label} ${'oversized-label-'.repeat(24)}`,
    type: 'pattern',
    patternId: pattern.id,
    enabled: true,
    order,
  }));
  project.devices.standaloneController.controls.encoder.patternCycleIds = patterns.map(pattern => pattern.id);
  const runtimePackage = buildCardRuntimePackageFromProject({
    projectId: project.id,
    projectName: project.name,
    strips: project.layout.strips,
    patchBoard: project.layout.patchBoard,
    compiledWiring: compileProjectWiring(project),
    standaloneController: project.devices.standaloneController,
  });
  let capacityError: any = null;
  try {
    prepareCardStoragePayload(runtimePackage);
  } catch (error) {
    capacityError = error;
  }
  expect(capacityError?.reason).toBe('config-too-large');

  await page.addInitScript(() => {
    (window as any).__setupSideEffects = { clipboard: 0, objectUrl: 0, anchorClick: 0 };
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async () => { (window as any).__setupSideEffects.clipboard += 1; },
      },
    });
    URL.createObjectURL = () => {
      (window as any).__setupSideEffects.objectUrl += 1;
      return 'blob:unexpected';
    };
    HTMLAnchorElement.prototype.click = function click() {
      (window as any).__setupSideEffects.anchorClick += 1;
    };
  });
  await gotoSavedProjectPatterns(page, project);

  await page.getByRole('button', { name: /Card tools/ }).click();
  await page.getByRole('menuitem', { name: /Copy setup/ }).click();
  await expect(page.getByText(capacityError.message, { exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as any).__setupSideEffects)).toEqual({
    clipboard: 0,
    objectUrl: 0,
    anchorClick: 0,
  });

  await page.getByRole('button', { name: /Card tools/ }).click();
  await page.getByRole('menuitem', { name: /Download setup/ }).click();
  await expect(page.getByText(capacityError.message, { exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as any).__setupSideEffects)).toEqual({
    clipboard: 0,
    objectUrl: 0,
    anchorClick: 0,
  });
});

test('Recover lights asks for physical confirmation and offers wire discovery when still dark', async ({ page }) => {
  const recoveries: Record<string, unknown>[] = [];
  let rebootCount = 0;
  const project = createDefaultProject();
  const cardId = 'lw-recovery-test';
  const buildId = 'a'.repeat(40);
  const bootId = 'boot-recovery-test';
  const fixture = registerPatternAuthorizationFixture(page, { project, cardId, buildId, bootId });
  await page.addInitScript((id) => {
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({ version: 1, id }));
  }, cardId);
  await page.route('**/api/firmware-info', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      app: 'Lightweaver', cardId, firmwareVersion: '1.0.0', buildId, bootId,
      projectId: project.id, projectRevision: 0, projectFingerprint: fixture.projectFingerprint,
    }),
  }));
  await page.route('**/api/status', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      app: 'Lightweaver', provisioningContractVersion: 1,
      cardId, firmwareVersion: '1.0.0', buildId,
      bootId, runtimePhase: 'ready', knownGoodProject: true,
      commandReady: true, outputReady: true, led: { pixels: 44 },
      piece: { id: project.id }, projectFingerprint: fixture.projectFingerprint,
    }),
  }));
  await page.route('**/api/wiring/status', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, state: 'known-good', currentOutputs: [] }),
  }));
  await page.route('**/api/recover-lights', async route => {
    recoveries.push(JSON.parse(route.request().postData() || '{}'));
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        accepted: true,
        diagnostics: { nonBlackPixels: 44, brightnessByte: 180 },
      }),
    });
  });
  await page.route('**/api/reboot', async route => {
    rebootCount += 1;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });
  await gotoSavedProjectPatterns(page, project);

  await page.getByTestId('recover-lights').click();
  await expect.poll(() => recoveries.length).toBe(2);
  await page.waitForTimeout(150);
  expect(recoveries).toHaveLength(2);
  expect(recoveries[0]).toMatchObject({ patternId: 'warm-white', brightness: 1, syncZones: true });
  expect(recoveries[1]).toMatchObject({ patternId: 'warm-white', brightness: 1, syncZones: true });
  expect(rebootCount).toBe(1);
  await expect(page.getByText('Recovery frame sent. Do you see warm white on the real LEDs?')).toBeVisible();
  await page.getByRole('button', { name: 'No, lights are still dark' }).click();
  await expect(page.getByText('The card responded, but physical light is not confirmed.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Find my LED wire' })).toBeVisible();
});

test('category chips filter the grid', async ({ page }) => {
  await gotoFreshPatterns(page);

  // Let the full grid settle before measuring (auto-retrying assertion).
  await expect(page.locator('.pm-cards .pmcard')).toHaveCount(24);
  const allCount = await page.locator('.pm-cards .pmcard').count();

  // Pick the Water category chip in the browse tools.
  await page.locator('.pt-tools .chips .chip', { hasText: 'Water' }).click();

  // The grid shrinks to just the Water-category patterns.
  await expect.poll(() => page.locator('.pm-cards .pmcard').count()).toBeLessThan(allCount);
  const waterCount = await page.locator('.pm-cards .pmcard').count();
  expect(waterCount).toBeGreaterThan(0);
  await expect(page.locator('.pt-tools .chips .chip.on')).toHaveText('Water');
});

test('a slider changes its readout and sends a tuned color modifier', async ({ page }) => {
  const controlRequests: Record<string, unknown>[] = [];
  await pairReadyPatternCard(page, 'lw-slider-test');
  await page.route('**/api/control', async route => {
    const request = JSON.parse(route.request().postData() || '{}');
    controlRequests.push(request);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
      ok: true,
      cardId: 'lw-slider-test',
      patternId: request.patternId,
      appliedPatternId: request.patternId,
      revision: request.revision,
      brightness: request.brightness,
      speed: request.speed,
      hue: request.hue,
    }) });
  });

  await gotoFreshPatterns(page);
  await page.getByTestId('section-target-patch-default-outer-circle').click();
  await page.locator('.pm-cards .pmcard[data-pattern-id="ocean"]').click();

  // Brightness slider readout follows the input value.
  await setRangeValue(page.getByTestId('look-brightness-slider'), '0.42');
  await expect(page.getByTestId('look-brightness-readout')).toHaveText('42%');

  // Speed slider readout follows the input value. The track is logarithmic over
  // 0.05x-3x (see lookSpeedToSliderValue), so equal travel is an equal ratio and
  // the input's own units are slider positions, not multipliers: 868 is 1.75x.
  await setRangeValue(page.getByTestId('look-speed-slider'), '868');
  await expect(page.getByTestId('look-speed-readout')).toHaveText('1.75×');

  // The hue spectrum slider readout updates too.
  await setRangeValue(page.getByTestId('look-hue-slider'), '160');
  await expect(page.getByTestId('look-hue-readout')).toContainText('°');

  // A section has two ids and they are deliberately different. Studio's own
  // identity is the PATCH id; the card addresses zones by the COMPILED ZONE id
  // (`buildCardRuntimePackageFromProject` writes `default-outer-circle` into the
  // runtime package, never `patch-…`). Assert both here: a runtime command that
  // carried the patch id would name a zone the firmware does not have, and
  // collapsing the two namespaces is exactly the regression that made every
  // per-section look silently stop saving.
  await expect(page.getByTestId('section-target-patch-default-outer-circle')).toHaveClass(/\bon\b/);
  await expect(page.getByLabel('Preview target')).toHaveValue('piece');

  // The tuned look is pushed to the card, addressed by its card zone id.
  await expect.poll(() => controlRequests.some(r => (
    r.patternId === 'ocean'
      && r.brightness === 0.42
      && r.speed === 1.75
      && r.hue === 160
      && r.zone === 'default-outer-circle'
      && JSON.stringify(r.outputCalibration) === JSON.stringify({ red: 1, green: 0.62, blue: 0.65 })
  ))).toBe(true);
});

test('a targeted hue edit is not confirmed by a stale global hue acknowledgement', async ({ page }) => {
  await pairReadyPatternCard(page, 'lw-targeted-hue-test');
  await page.route('**/api/control', async route => {
    const request = JSON.parse(route.request().postData() || '{}');
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
      ok: true,
      cardId: 'lw-targeted-hue-test',
      appliedPatternId: request.patternId,
      revision: request.revision,
      hue: request.hue === 160 ? 32 : request.hue,
    }) });
  });

  await gotoFreshPatterns(page);
  await page.locator('.pm-cards .pmcard[data-pattern-id="ocean"]').click();
  await setRangeValue(page.getByTestId('look-hue-slider'), '160');

  await expect(page.getByRole('alert')).toContainText('The preview command could not be verified.');
});

test('the advanced hue-shift slider exposes its testids', async ({ page }) => {
  await gotoFreshPatterns(page);

  await page.locator('.pmx-advanced summary').click();
  await setRangeValue(page.getByTestId('look-hue-shift-slider'), '-24');
  await expect(page.getByTestId('look-hue-shift-readout')).toHaveText('-24');
});

test('saving a named mix keeps its name in Tune and Color after reload and selection', async ({ page }) => {
  await page.route('**/api/control', async route => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });

  await gotoFreshPatterns(page);

  await page.locator('.pm-cards .pmcard[data-pattern-id="ocean"]').click();
  const before = await page.locator('.pm-cards .pmcard').count();

  await page.getByTestId('stack-new').click();
  await page.getByTestId('look-name').fill('Named section mix');
  await page.getByTestId('look-save-preset').click();
  await expect(page.getByTestId('look-save-status')).toContainText('Saved in project');

  // The saved arrangement lives in Project stacks; the generic catalog keeps
  // its own visible cards and is not replaced by the stack.
  await expect(page.getByTestId('project-stack-card').filter({ hasText: 'Named section mix' })).toBeVisible();
  await page.getByRole('tab', { name: 'Patterns', exact: true }).click();
  expect(await page.locator('.pm-cards .pmcard').count()).toBeGreaterThanOrEqual(before);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('tab', { name: /Project stacks/ }).click();
  const savedMix = page.getByTestId('project-stack-card').filter({ hasText: 'Named section mix' });
  await expect(savedMix).toBeVisible();
  await savedMix.getByRole('button', { name: /^Edit / }).click();
  await expect(page.locator('.pm-tune-pane > .sec-h .m')).toHaveText('Named section mix');
  await expect(page.locator('.pm-palette .pm-palmeta strong')).toHaveText('Named section mix');
});

test('the fold geometry control switches the active geometry', async ({ page }) => {
  await gotoFreshPatterns(page);

  // "Mirror" now names the strip feature; the geometry chip is "Fold".
  await expect(page.locator('.geo-seg').getByRole('button', { name: 'Mirror' })).toHaveCount(0);
  await page.locator('.geo-seg').getByRole('button', { name: 'Fold' }).click();

  await expect(page.locator('.geo-seg button.on')).toHaveText(/Fold/);
  await expect.poll(() => page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}');
    return saved.devices?.standaloneController?.symSettings?.type
      ?? JSON.stringify(saved).match(/"type":"mirror-hv"/)?.[0] ?? null;
  })).not.toBeNull();
});

// ── WiFi transition: playback survives, commands do not ─────────────────────
// The firmware reports playbackReady separately from commandReady precisely so
// a lit, healthy card does not refuse its own patterns while the radio
// reassociates. These two lock in that Studio honours the split — and that
// firmware which never reports the field keeps the old, stricter behaviour.

test('a reassociating card keeps taking patterns while its command gate is shut', async ({ page }) => {
  const { controlRequests } = await gotoPairedReadinessPatterns(page, {
    cardId: 'lw-wifi-transition-playback',
    // Exactly what main.cpp reports mid-handoff: the WiFi transition folds into
    // runtimePhase and commandReady, but never into playbackReady.
    runtimePhase: 'recovering',
    knownGoodProject: true,
    commandReady: false,
    playbackReady: true,
    authorize: true,
  });

  await page.locator('.pm-cards .pmcard[data-pattern-id="ocean"]').click();

  await expect(page.getByTestId('pattern-preview-meta')).toContainText('Ocean');
  await expect.poll(() => controlRequests.some(request => request.patternId === 'ocean')).toBe(true);
});

test('firmware without playbackReady still blocks patterns while recovering', async ({ page }) => {
  const { controlRequests } = await gotoPairedReadinessPatterns(page, {
    cardId: 'lw-legacy-no-playback-field',
    runtimePhase: 'recovering',
    knownGoodProject: true,
    commandReady: false,
    // playbackReady deliberately absent — the pre-split firmware payload.
    authorize: true,
  });

  await page.locator('.pm-cards .pmcard[data-pattern-id="ocean"]').click();
  await page.waitForTimeout(400);

  expect(controlRequests).toHaveLength(0);
  await expect(page.getByRole('button', { name: 'Recover and verify card' })).toBeVisible();
});

// ── Authorization survives a reload ───────────────────────────────────────
// The card-edit authorization used to be mintable only by the Setup screen's
// "load the card's project" button, in module memory. So an owner who
// reloaded Studio (or simply opened Patterns in a new session) tapped a
// pattern and NOTHING was sent to the card — no request, no message. This
// asserts the derived path: ready exact card + restored installation record
// that the live card still matches ⇒ the tap goes out.
async function pairRestoredInstalledCard(page, {
  cardId = 'lw-restored-install',
  installation = null,
} = {}) {
  const project = createDefaultProject();
  project.id = 'restored-installed-project';
  project.name = 'Restored installed project';
  const buildId = `${cardId}-build`;
  const projectFingerprint = cardProjectFingerprint(project);
  const controlRequests: Record<string, unknown>[] = [];

  await mockDefaultCardZones(page);
  await page.addInitScript(({ id, build, savedProject, fingerprint, record }) => {
    localStorage.clear();
    localStorage.setItem('lw_chip_card_host', 'lightweaver.local');
    localStorage.setItem('lw_autosave_v3', JSON.stringify(savedProject));
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({
      version: 1, id, firmwareVersion: '1.0.0', buildId: build,
    }));
    // What a previous session's install left on disk. It restores UNVERIFIED
    // by design; only live card evidence can promote it.
    localStorage.setItem('lw_project_lifecycle_v1', JSON.stringify({
      version: 2,
      dirty: false,
      persistedDestination: 'browser',
      installation: record || { cardId: id, projectRevision: 0, projectFingerprint: fingerprint },
    }));
  }, { id: cardId, build: buildId, savedProject: project, fingerprint: projectFingerprint, record: installation });

  await page.route('**/api/status', route => route.fulfill({ json: {
    app: 'Lightweaver', provisioningContractVersion: 1,
    cardId, firmwareVersion: '1.0.0', buildId, bootId: `${cardId}-boot`,
    runtimePhase: 'ready', knownGoodProject: true,
    commandReady: true, outputReady: true, playbackReady: true,
    projectId: project.id, piece: { id: project.id },
    projectRevision: 0, projectFingerprint,
  } }));
  await page.route('**/api/firmware-info', route => route.fulfill({ json: {
    app: 'Lightweaver', cardId, firmwareVersion: '1.0.0', buildId, bootId: `${cardId}-boot`,
    projectId: project.id, projectRevision: 0, projectFingerprint,
  } }));
  await page.route('**/api/control', async route => {
    const request = JSON.parse(route.request().postData() || '{}');
    controlRequests.push(request);
    await route.fulfill({ json: {
      ok: true, cardId, patternId: request.patternId, revision: request.revision,
    } });
  });

  await page.goto('/#screen=patterns', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.pm')).toBeVisible();
  return { controlRequests, project, projectFingerprint };
}

test('a restored install that the live card still matches sends patterns without any Setup button press', async ({ page }) => {
  const { controlRequests } = await pairRestoredInstalledCard(page);

  await page.locator('.pm-cards .pmcard[data-pattern-id="ocean"]').click();

  await expect(page.getByTestId('pattern-preview-meta')).toContainText('Ocean');
  await expect.poll(() => controlRequests.some(request => request.patternId === 'ocean')).toBe(true);
  await expect(page.getByTestId('pattern-gate-notice')).toHaveCount(0);
});

// Was: this asserted a refusal. A stored installation record naming another
// card is a fact about a past install, not about the card answering right now
// — and a preview writes nothing, so it has no business consulting it. The
// grid exists to try patterns on the strip in front of you.
test('a stale install record naming a different card does not stop a preview to the card that is actually connected', async ({ page }) => {
  const { controlRequests } = await pairRestoredInstalledCard(page, {
    installation: { cardId: 'lw-some-other-card', projectRevision: 0, projectFingerprint: 'a'.repeat(64) },
  });

  await page.locator('.pm-cards .pmcard[data-pattern-id="ocean"]').click();

  await expect(page.getByTestId('pattern-preview-meta')).toContainText('Ocean');
  await expect.poll(() => controlRequests.some(request => request.patternId === 'ocean')).toBe(true);
  await expect(page.getByTestId('pattern-gate-notice')).toHaveCount(0);
});

// The refusal that still stands, and the only one that should: a card whose
// identity is not the one Studio paired with must never receive a command.
test('a card answering with the wrong identity is still refused, next to the pattern grid', async ({ page }) => {
  const { controlRequests } = await pairRestoredInstalledCard(page, { cardId: 'lw-restored-install' });
  await page.route('**/api/status', route => route.fulfill({ json: {
    app: 'Lightweaver', provisioningContractVersion: 1,
    cardId: 'lw-an-impostor-card', firmwareVersion: '1.0.0', buildId: 'lw-restored-install-build',
    bootId: 'lw-an-impostor-card-boot',
    runtimePhase: 'ready', knownGoodProject: true,
    commandReady: true, outputReady: true, playbackReady: true,
  } }));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('.pm')).toBeVisible();

  await page.locator('.pm-cards .pmcard[data-pattern-id="ocean"]').click();

  await expect(page.getByTestId('pattern-preview-meta')).toContainText('Ocean');
  await page.waitForTimeout(400);
  expect(controlRequests).toHaveLength(0);
  await expect(page.getByTestId('pattern-gate-notice')).toContainText('That tap was not sent to the card.');
});

// The behaviour Adrian asked for in as many words: an unedited tap on any
// pattern overrides whatever the card is currently playing, with no install.
test('a pattern tap overrides what the card is already playing without installing anything', async ({ page }) => {
  const { controlRequests } = await pairRestoredInstalledCard(page, { cardId: 'lw-override' });
  const configPosts: unknown[] = [];
  await page.route('**/api/config', async route => {
    configPosts.push(route.request().postData());
    await route.fulfill({ json: { ok: true } });
  });

  for (const patternId of ['ocean', 'fire', 'sparkle']) {
    await page.locator(`.pm-cards .pmcard[data-pattern-id="${patternId}"]`).click();
    await expect.poll(() => controlRequests.some(request => request.patternId === patternId)).toBe(true);
  }

  expect(configPosts).toHaveLength(0);
  await expect(page.getByTestId('pattern-gate-notice')).toHaveCount(0);
});
