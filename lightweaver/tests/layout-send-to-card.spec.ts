import { test, expect } from './studioTest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { testPort as port } from './testPort.mjs';
import { projectSkeletonFromCardStatus } from '../src/lib/discoveryCommit.js';
import { createDefaultProject } from '../src/lib/projectModel.js';
import { compileWiring } from '../src/lib/wiringCompiler.js';

const TEST_CARD_ID = 'lw-layout-tests';
const TEST_BUILD_ID = 'a'.repeat(40);

// The save-picker stub this file used to carry inline now arrives with the
// shared `test` from ./studioTest, which explains the whole trap in one place.

// Test & Install finish line: one card installation path. Reuses the
// `mockLocalCard` route pattern
// from workflow.spec.ts. The default project boots the two-circle hardware
// layout (strips already present), so Wire mode has a chain + a real config to
// push without importing an SVG.

async function mockLocalCard(page: any, options: any = {}) {
  const card = {
    savedConfig: options.savedConfig || null as any,
    candidateConfig: options.existingCandidate || null as any,
    attemptedConfigs: [] as any[],
    operations: [] as string[],
    activationId: 'card-issued-layout-1',
    activationSequence: 1,
    testing: false,
    bootId: 'initial-boot',
  };
  await (options.routeOnContext ? page.context() : page).route('http://lightweaver.local/**', async (route: any) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (pathname === '/api/status') {
      const runtimeConfig = options.exposeCandidateRuntime && card.testing ? card.candidateConfig : card.savedConfig;
      const runtimeReady = !(options.testingRuntimeNotReady && card.testing);
      const outputs = runtimeConfig?.led?.outputs || options.currentOutputs || [{ id: 'out1', pin: 16, pixels: 44 }];
      await route.fulfill({ json: {
        app: 'Lightweaver',
        provisioningContractVersion: 1,
        ok: true,
        cardId: TEST_CARD_ID,
        firmwareVersion: '1.0.0',
        buildId: TEST_BUILD_ID,
        bootId: card.bootId,
        runtimePhase: runtimeReady ? 'ready' : 'recovering',
        knownGoodProject: true,
        commandReady: runtimeReady,
        outputReady: runtimeReady,
        playbackReady: runtimeReady,
        ...(options.exposeCandidateRuntime ? { wiringProbation: { active: card.testing } } : {}),
        projectId: runtimeConfig?.piece?.id || '',
        projectRevision: runtimeConfig?.projectRevision ?? 0,
        projectFingerprint: runtimeConfig?.projectFingerprint ?? '',
        led: runtimeConfig?.led || {
          pixels: 44,
          maxMilliamps: 1500,
          colorOrder: 'RGB',
          outputGammaEnabled: false,
          outputGammaValue: 2.2,
          calibration: { red: 1, green: 1, blue: 1 },
        },
        outputs: outputs.map((output: any) => ({
          ...output,
          segments: output.segments || [{ id: `${output.id || 'out1'}-full`, count: output.pixels, direction: output.direction || 'forward' }],
        })),
        wifi: { ip: 'lightweaver.local' },
      } });
      return;
    }
    if (pathname === '/api/firmware-info') {
      await route.fulfill({
        json: {
          ok: true,
          app: 'Lightweaver',
          provisioningContractVersion: 1,
          cardId: TEST_CARD_ID,
          firmwareVersion: '1.0.0',
          buildId: TEST_BUILD_ID,
          bootId: card.bootId,
          pixels: 44,
          outputs: options.currentOutputs || [{ id: 'out1', pin: 16, pixels: 44 }],
          projectId: card.savedConfig?.piece?.id || '',
          piece: card.savedConfig?.piece || undefined,
          projectRevision: card.savedConfig?.projectRevision ?? 0,
          projectFingerprint: card.savedConfig?.projectFingerprint ?? '',
        },
      });
      return;
    }
    if (pathname === '/api/config') {
      card.operations.push('config');
      const incoming = JSON.parse(request.postData() || '{}');
      card.attemptedConfigs.push(incoming);
      if (options.delayConfig) await new Promise(resolve => setTimeout(resolve, options.delayConfig));
      if (options.failConfig) {
        await route.fulfill({ status: options.failConfigStatus || 500, json: { ok: false, error: options.failConfigMessage || 'boom' } });
        return;
      }
      if (options.forceStagedConfig) {
        card.activationId = `card-issued-layout-${++card.activationSequence}`;
        card.candidateConfig = incoming;
        await route.fulfill({ json: {
          ok: true,
          state: 'staged',
          activationId: card.activationId,
          currentOutputs: incoming?.led?.outputs || [],
        } });
        return;
      }
      card.savedConfig = incoming;
      await route.fulfill({ json: { ok: true, requiresReboot: false } });
      return;
    }
    if (pathname === '/api/wiring/candidate') {
      card.operations.push('candidate');
      card.activationId = `card-issued-layout-${++card.activationSequence}`;
      card.candidateConfig = JSON.parse(request.postData() || '{}').candidate;
      await route.fulfill({ json: {
        ok: true,
        state: 'staged',
        activationId: card.activationId,
        currentOutputs: card.candidateConfig?.led?.outputs || [],
      } });
      return;
    }
    if (pathname === '/api/wiring/activate') {
      card.operations.push('activate');
      card.testing = true;
      card.bootId = 'candidate-boot';
      if (options.autoExpireProbationMs) {
        setTimeout(() => {
          card.testing = false;
          card.candidateConfig = null;
        }, options.autoExpireProbationMs);
      }
      if (options.ambiguousActivate && !options.activationDropped) {
        options.activationDropped = true;
        await route.abort('connectionrefused');
        return;
      }
      await route.fulfill({ json: { ok: true, state: 'testing', activationId: card.activationId, remainingProbationMs: options.autoExpireProbationMs || 90000 } });
      return;
    }
    if (pathname === '/api/wiring/status') {
      card.operations.push('status');
      const hasCandidate = Boolean(card.candidateConfig);
      const candidateState = hasCandidate
        ? (card.testing ? 'awaiting-confirmation' : 'staged')
        : 'none';
      const state = hasCandidate
        ? (card.testing ? 'testing' : 'staged')
        : 'known-good';
      const identity = hasCandidate ? card.candidateConfig : card.savedConfig;
      await route.fulfill({ json: {
        app: 'Lightweaver',
        ok: true,
        state,
        candidateState,
        hasCandidate,
        cardId: TEST_CARD_ID,
        firmwareVersion: '1.0.0',
        buildId: TEST_BUILD_ID,
        ...(hasCandidate ? { activationId: card.activationId } : {}),
        projectRevision: identity?.projectRevision ?? 0,
        projectFingerprint: identity?.projectFingerprint ?? '',
        productionJobId: identity?.productionJobId ?? '',
        productionJobDigest: identity?.productionJobDigest ?? '',
        wiringRevision: identity?.wiringRevision ?? 0,
        wiringDigest: identity?.wiringDigest ?? '',
        ledType: identity?.led?.type || 'WS2812B',
        colorOrder: identity?.led?.colorOrder || 'RGB',
        maxMilliamps: identity?.led?.maxMilliamps ?? 1500,
        nextStep: hasCandidate
          ? (card.testing ? 'confirm-or-rollback' : 'activate')
          : 'stage-candidate',
        remainingProbationMs: card.testing ? (options.autoExpireProbationMs || 84000) : 0,
        currentOutputs: (options.candidateOutputsDuringTest && card.testing
          ? card.candidateConfig?.led?.outputs
          : card.savedConfig?.led?.outputs) || options.currentOutputs || [{ id: 'out1', pin: 16, pixels: 44 }],
        ...(hasCandidate ? { candidateOutputs: card.candidateConfig?.led?.outputs || [] } : {}),
      } });
      return;
    }
    if (pathname === '/api/wiring/rollback') {
      card.operations.push('rollback');
      card.testing = false;
      card.candidateConfig = null;
      await route.fulfill({ json: { ok: true, state: 'rolled-back', activationId: card.activationId } });
      return;
    }
    if (pathname === '/api/wiring/confirm') {
      card.operations.push('confirm');
      card.testing = false;
      card.savedConfig = card.candidateConfig;
      card.candidateConfig = null;
      await route.fulfill({ json: { ok: true, state: 'known-good', activationId: card.activationId } });
      return;
    }
    if (pathname === '/api/control') {
      card.operations.push('control');
      await route.fulfill({ json: { ok: true } });
      return;
    }
    await route.fulfill({ json: { ok: true } });
  });
  return card;
}

async function gotoWire(page: any, { verified = false, transformProject = null as null | ((project: any) => void), url = '/#screen=card&section=setup&task=install-project' } = {}) {
  await page.addInitScript(cardId => {
    localStorage.clear();
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({ version: 1, id: cardId }));
  }, TEST_CARD_ID);
  const seedUrl = verified && url.includes('&next=patterns') ? url.replace('&next=patterns', '') : url;
  await page.goto(seedUrl, { waitUntil: 'domcontentloaded' });
  if (!verified) {
    await expect(page.getByTestId('commissioning-step')).toBeVisible();
    await expect(page.getByTestId('layout-send-to-card')).toBeVisible();
    await expect(page.getByTestId('layout-send-to-card')).toBeEnabled();
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lightweaver-send-ready-'));
  await expect.poll(() => page.evaluate(() => Boolean(localStorage.getItem('lw_autosave_v3')))).toBe(true);
  await page.waitForTimeout(600);
  const project = await page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}'));
  project.layout.wiring.verified = true;
  project.layout.wiring.locked = true;
  project.layout.wiring.runs.forEach((run: any) => { run.verified = true; });
  const led = project.devices.standaloneController.led;
  led.colorOrder = led.colorOrder || 'RGB';
  led.colorOrderConfirmed = true;
  led.confirmedColorOrder = led.colorOrder;
  transformProject?.(project);
  const ready = path.join(tmp, 'ready.json');
  fs.writeFileSync(ready, JSON.stringify(project));
  await page.addInitScript(value => localStorage.setItem('lw_autosave_v3', value), JSON.stringify(project));
  if (seedUrl === url) await page.reload({ waitUntil: 'domcontentloaded' });
  else await page.goto(url, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('commissioning-step')).toBeVisible();
  // The seeded project is fully verified, so the primary flow area settles on
  // the install control. Wait for the enabled state instead of sampling early.
  if (url.includes('&next=patterns')) await expect(page.getByTestId('setup-install-slot')).toBeVisible();
  else {
    await expect(page.getByTestId('layout-send-to-card')).toBeVisible();
    await expect(page.getByTestId('layout-send-to-card')).toBeEnabled();
  }
}

test('Layout asks before staging a different project and preserves the card known-good config', async ({ page }) => {
  const oldProject = {
    piece: { id: 'previous-card-project', name: 'Previous card project' },
    projectRevision: 1,
    projectFingerprint: 'a'.repeat(64),
    led: { type: 'WS2812B', pixels: 41, maxMilliamps: 1500, colorOrder: 'RGB',
      outputs: [{ id: 'old-output', pin: 18, pixels: 41, segments: [{ id: 'old-full', count: 41, direction: 'forward' }] }],
    },
  };
  const card = await mockLocalCard(page, { savedConfig: oldProject });
  const project = createDefaultProject();
  project.id = 'new-two-output-project';
  project.name = 'New output project';
  project.layout.starterPending = false;
  project.layout.wiring.verified = true;
  project.layout.wiring.locked = true;
  project.layout.wiring.runs.forEach((run: any) => { run.verified = true; });
  project.layout.wiring.outputs[0].pin = 21;
  project.devices.standaloneController.led.colorOrderConfirmed = true;
  project.devices.standaloneController.led.confirmedColorOrder = 'RGB';
  await page.addInitScript(({ cardId, saved }) => {
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({ version: 1, id: cardId }));
    localStorage.setItem('lw_autosave_v3', JSON.stringify(saved));
    localStorage.setItem('lw_project_lifecycle_v1', JSON.stringify({
      version: 2, dirty: false, persistedDestination: 'browser', installation: null,
    }));
  }, { cardId: TEST_CARD_ID, saved: project });
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });

  await page.getByTestId('layout-check-and-install').click();
  await expect(page).toHaveURL(/#screen=card&section=setup&task=install-project&next=patterns/);
  await expect(page.getByTestId('replace-card-project')).toBeVisible();
  expect(card.operations.filter(operation => operation === 'candidate' || operation === 'config')).toHaveLength(0);

  await page.getByTestId('replace-card-project').click();
  await expect(page).toHaveURL(/&replace=project/);
  await expect(page.getByRole('button', { name: 'The lights look correct' })).toBeVisible({ timeout: 10000 });
  expect(card.operations.filter(operation => operation === 'candidate' || operation === 'config')).toHaveLength(1);
  expect(card.savedConfig?.piece?.id).toBe('previous-card-project');
  expect(card.candidateConfig?.piece?.id).toBe(project.id);
  // The light test starts on its own after the owner's Save (simpler-journeys
  // C2); the known-good project stays saved until the owner confirms.
  expect(card.operations.filter(operation => operation === 'activate')).toHaveLength(1);
  expect(card.operations).not.toContain('confirm');
});

test('Open Patterns starts the guarded install and can replace an unrelated unfinished test', async ({ page }) => {
  const card = await mockLocalCard(page, {
    existingCandidate: {
      piece: { id: 'old-test', name: 'Old test' },
      projectRevision: 99,
      projectFingerprint: 'f'.repeat(64),
      led: { pixels: 44, outputs: [{ id: 'out1', pin: 16, pixels: 44 }], colorOrder: 'RGB' },
    },
  });
  await gotoWire(page, {
    verified: true,
    url: '/#screen=card&section=setup&task=install-project&next=patterns',
  });

  const recover = page.getByTestId('discard-candidate-and-retry');
  await expect(recover).toBeVisible({ timeout: 10000 });
  expect(card.operations).not.toContain('candidate');

  await recover.click();
  await expect(page.getByRole('button', { name: 'The lights look correct' })).toBeVisible();
  expect(card.operations).toContain('rollback');
  expect(card.operations.filter(operation => operation === 'candidate' || operation === 'config')).toHaveLength(1);
  expect(card.candidateConfig?.piece?.id).not.toBe('old-test');
  await expect(page.getByRole('button', { name: 'The lights look correct' })).toBeVisible();
  await page.getByRole('button', { name: 'The lights look correct' }).click();
  await expect(page).toHaveURL(/#screen=pattern$/, { timeout: 10000 });
  expect(card.operations).toEqual(expect.arrayContaining(['activate', 'confirm']));
});

test('Open Patterns starts an exact staged light test and keeps confirmation in phase 4', async ({ page }) => {
  const card = await mockLocalCard(page, {
    currentOutputs: [{ id: 'bench', pin: 18, pixels: 256 }],
    forceStagedConfig: true,
    testingRuntimeNotReady: true,
  });
  await gotoWire(page, {
    verified: true,
    transformProject(project: any) {
      const outer = project.layout.strips[0];
      const outerRun = project.layout.wiring.runs.find((run: any) => run.source?.stripId === outer.id);
      outer.pixelCount = 26;
      outer.pixels = outer.pixels.slice(0, 26).map((pixel: any, index: number) => ({ ...pixel, index }));
      outerRun.source.to = 25;
      outerRun.seamLed = Math.min(Number(outerRun.seamLed) || 25, 25);
      project.layout.wiring.outputs[0].pin = 17;
    },
  });

  await page.getByTestId('layout-send-to-card').click();
  await expect(page.getByRole('button', { name: 'The lights look correct' })).toBeVisible();
  await page.evaluate(() => {
    window.location.hash = '#screen=card&section=setup&task=install-project&next=patterns';
  });

  await expect(page).not.toHaveURL(/#screen=pattern$/);
  const verifyPhase = page.getByTestId('setup-phase-verify');
  await expect(verifyPhase.getByRole('button', { name: 'The lights look correct' })).toBeVisible({ timeout: 10000 });
  expect(card.operations.filter(operation => operation === 'activate')).toHaveLength(1);
  await expect(page.getByTestId('setup-progress')).toContainText('Step 3 of 3');
  await expect(page.getByTestId('setup-identity-connection')).toContainText('Testing lights');
  await expect(page.getByText(/Recover lights is the check to run first/)).toHaveCount(0);
  await verifyPhase.getByRole('button', { name: 'The lights look correct' }).click();

  await expect(page).toHaveURL(/#screen=pattern$/, { timeout: 10000 });
  const published = await page.evaluate(async () => {
    const { getCardLinkState } = await import('/src/lib/cardLink.js');
    return getCardLinkState();
  });
  expect(published.readiness?.playbackReady).toBe(true);
  expect(published.readiness?.projectFingerprint).toBeTruthy();
  await expect(page.getByTestId('pattern-gate-notice')).toHaveCount(0);
  await page.locator('.pmcard').nth(1).click();
  await expect.poll(() => card.operations.filter(operation => operation === 'control').length).toBeGreaterThan(0);
  expect(card.operations).toEqual(expect.arrayContaining(['candidate', 'activate', 'confirm']));
  expect(card.operations.filter(operation => operation === 'candidate')).toHaveLength(1);
});

test('an expired Open Patterns light test retries with a fresh candidate and another light test', async ({ page }) => {
  const card = await mockLocalCard(page, { autoExpireProbationMs: 2000, forceStagedConfig: true });
  await gotoWire(page, {
    verified: true,
    url: '/#screen=card&section=setup&task=install-project&next=patterns',
    transformProject(project: any) {
      project.layout.wiring.outputs[0].pin = 17;
    },
  });

  await expect(page.getByRole('button', { name: 'The lights look correct' })).toBeVisible();

  await expect(page.getByRole('region', { name: 'Wiring safety check' })).toHaveCount(0, { timeout: 5000 });
  await expect(page.locator('.la-card-push-banner')).toContainText('light test expired');
  const retry = page.getByRole('button', { name: 'Retry' });
  await expect(retry).toBeEnabled();
  await retry.click();
  await expect(page.getByRole('button', { name: 'The lights look correct' })).toBeVisible();
  expect(card.operations.filter(operation => operation === 'candidate' || operation === 'config')).toHaveLength(2);
  await expect(page.getByRole('button', { name: 'The lights look correct' })).toBeVisible();
  expect(card.operations.filter(operation => operation === 'activate')).toHaveLength(2);
});

async function proxyStudioOverHttps(page: any) {
  await page.route('https://led.mandalacodes.com/**', async (route: any) => {
    const requested = new URL(route.request().url());
    const localUrl = `http://localhost:${port}${requested.pathname}${requested.search}`;
    const response = await route.fetch({ url: localUrl });
    await route.fulfill({ response });
  });
  await page.addInitScript(() => {
    (window as any).__copiedPayload = '';
    (window as any).__openedInstaller = null;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText(value: string) {
          (window as any).__copiedPayload = value;
          return Promise.resolve();
        },
      },
    });
    window.open = ((url?: string | URL, target?: string, features?: string) => {
      (window as any).__openedInstaller = { url: String(url), target, features };
      return null;
    }) as typeof window.open;
  });
}

test('valid unverified wiring enters the staged card flow without a duplicate LED check', async ({ page }) => {
  const card = await mockLocalCard(page);
  await gotoWire(page);

  await expect(page.getByTestId('layout-send-to-card')).toBeEnabled();
  await expect(page.getByTestId('layout-export-ledmap')).toHaveCount(0);
  await expect(page.getByTestId('start-led-check')).toHaveCount(0);
  expect(card.operations.filter(operation => operation !== 'status')).toEqual([]);
});

test('a successful push is pending until acknowledgement and records the exact installed revision', async ({ page }) => {
  const project = createDefaultProject();
  const options = {
    delayConfig: 350,
    // This case measures a direct config acknowledgement. Match the card's
    // physical wiring so a structural light test is not the subject instead.
    currentOutputs: compileWiring({
      wiring: project.layout.wiring,
      strips: project.layout.strips,
      groups: project.layout.layerGroups,
    }).outputs,
  };
  const card = await mockLocalCard(page, options);
  await gotoWire(page, { verified: true });

  await page.getByTestId('layout-send-to-card').click();
  await expect(page.getByTestId('layout-send-to-card')).toBeDisabled();
  await expect(page.getByTestId('layout-send-to-card')).toContainText(/Saving/);

  const banner = page.locator('.la-card-push-banner');
  await expect(banner).toBeVisible({ timeout: 10000 });
  await expect(banner).toHaveClass(/is-ok/);
  await expect(banner).toContainText(/Installed revision \d+ on card/);
  await expect(banner).toContainText(/zone/i);
  await expect.poll(() => page.evaluate(() => Boolean(JSON.parse(localStorage.getItem('lw_project_lifecycle_v1') || '{}').installation))).toBe(true);
  await expect(page.getByTestId('workspace-notice')).toHaveCount(0);
  expect(card.operations).toContain('config');
  expect(card.savedConfig).not.toBeNull();
});

test('two install actions in one turn send only one card config', async ({ page }) => {
  const project = createDefaultProject();
  const card = await mockLocalCard(page, {
    delayConfig: 350,
    currentOutputs: compileWiring({
      wiring: project.layout.wiring,
      strips: project.layout.strips,
      groups: project.layout.layerGroups,
    }).outputs,
  });
  await gotoWire(page, { verified: true });

  // Two user actions can arrive before React renders the pending state. The
  // card lease is reentrant within this tab, so the component must coalesce
  // the two attempts before either one reaches /api/config.
  await page.getByTestId('layout-send-to-card').evaluate(button => {
    button.click();
    button.click();
  });
  await expect(page.locator('.la-card-push-banner')).toHaveClass(/is-ok/);
  expect(card.operations.filter(operation => operation === 'config')).toEqual(['config']);
});

test('Card Install sends all three saved section arrangements and reads them back after confirmation', async ({ page }) => {
  const card = await mockLocalCard(page, { currentOutputs: [{ id: 'out1', pin: 18, pixels: 41,
    segments: [{ id: 'out1-full', count: 41, direction: 'forward' }] }] });
  await gotoWire(page, { verified: true, transformProject(project: any) {
    const measured = projectSkeletonFromCardStatus({ projectId: project.id, provisionalSetup: false,
      outputs: [{ id: 'out1', pin: 18, pixels: 41, segments: [
        { id: 'run-strip-1', count: 14, direction: 'forward' },
        { id: 'run-strip-2', count: 14, direction: 'forward' },
        { id: 'run-strip-3', count: 13, direction: 'forward' },
      ] }] });
    project.layout.strips = measured.strips;
    project.layout.patchBoard = measured.patchBoard;
    project.layout.wiring = measured.wiring;
    project.layout.wiring.verified = true;
    project.layout.wiring.locked = true;
    project.layout.wiring.runs.forEach((run: any) => { run.verified = true; });
    const patchIds = project.layout.patchBoard.patches.map((patch: any) => patch.id);
    const arrangements = [
      ['Three colors', ['fire', 'ocean', 'plasma']],
      ['Aurora opening', ['aurora', 'ocean', 'plasma']],
      ['Warm middle', ['aurora', 'fire', 'plasma']],
    ] as const;
    project.layout.patchBoard.patches.forEach((patch: any, index: number) => {
      patch.playback = { ...patch.playback, patternId: arrangements[0][1][index], brightness: index === 0 ? 0.3 : 1 };
    });
    const controller = project.devices.standaloneController;
    controller.outputs = [{ id: 'out1', pin: 18, pixels: 41 }];
    controller.led = { ...controller.led, pixels: 41, outputs: controller.outputs,
      colorOrderConfirmed: true, confirmedColorOrder: controller.led.colorOrder || 'RGB' };
    controller.defaultLook = { ...controller.defaultLook, patternId: 'aurora' };
    controller.looks = arrangements.map(([label, patterns], index) => ({
      id: `saved-${index + 1}`, label, defaultLook: { patternId: 'aurora' },
      sectionLooks: Object.fromEntries(patchIds.map((id: string, sectionIndex: number) => [id, {
        patternId: patterns[sectionIndex], brightness: sectionIndex === 0 ? 0.3 : 1,
      }])),
    }));
    controller.playlist = arrangements.map((_, index) => ({ type: 'combo', lookId: `saved-${index + 1}` }));
  } });

  await page.getByTestId('layout-send-to-card').click();
  await expect(page.getByTestId('wiring-test-confirm')).toBeVisible();
  const posted = card.candidateConfig;
  expect(posted.led.outputs.map((output: any) => [output.pin, output.pixels])).toEqual([[18, 41]]);
  expect(posted.led.outputs[0].segments.map((segment: any) => segment.count)).toEqual([14, 14, 13]);
  const patternsFor = (config: any, label: string) => config.looks.find((look: any) => look.label === label)?.zones.map((zone: any) => zone.patternId);
  expect(patternsFor(posted, 'Three colors')).toEqual(['fire', 'ocean', 'plasma']);
  expect(patternsFor(posted, 'Aurora opening')).toEqual(['aurora', 'ocean', 'plasma']);
  expect(patternsFor(posted, 'Warm middle')).toEqual(['aurora', 'fire', 'plasma']);
  expect(posted.zones.map((zone: any) => [zone.patternId, zone.brightness ?? 1])).toEqual([
    ['fire', 0.3], ['ocean', 1], ['plasma', 1],
  ]);
  await expect(page.getByTestId('wiring-test-confirm')).toBeVisible();
  await page.getByTestId('wiring-test-confirm').click();
  await expect(page.locator('.la-card-push-banner')).toContainText('Wiring confirmed.');
  expect(card.savedConfig?.looks).toEqual(posted.looks);
  expect(card.savedConfig?.zones).toEqual(posted.zones);
  expect(card.operations.filter(operation => operation === 'candidate')).toHaveLength(1);
});

test('candidate test locks conflicting saves, recovers an ambiguous activation, and rollback resolves with Retry', async ({ page }) => {
  const options = { ambiguousActivate: true, activationDropped: false };
  const card = await mockLocalCard(page, options);
  await gotoWire(page, {
    verified: true,
    transformProject(project: any) {
      const outer = project.layout.strips[0];
      const outerRun = project.layout.wiring.runs.find((run: any) => run.source?.stripId === outer.id);
      outer.pixelCount = 26;
      outer.pixels = outer.pixels.slice(0, 26).map((pixel: any, index: number) => ({ ...pixel, index }));
      outerRun.source.to = 25;
      outerRun.seamLed = Math.min(Number(outerRun.seamLed) || 25, 25);
      project.layout.strips = [outer];
      project.layout.wiring.runs = [outerRun];
      project.layout.wiring.outputs = [{ ...project.layout.wiring.outputs[0], pin: 17, runIds: [outerRun.id] }];
    },
  });

  await page.getByTestId('layout-send-to-card').click();
  await expect(page.getByRole('region', { name: 'Wiring safety check' })).toBeVisible();
  await expect(page.getByTestId('layout-send-to-card')).toHaveCount(0);
  expect(card.candidateConfig.led.pixels).toBe(26);
  expect(card.candidateConfig.led.outputs).toEqual([
    expect.objectContaining({ pin: 17, pixels: 26 }),
  ]);

  await expect(page.getByText('Last look — do the lights still look right?')).toBeVisible();
  await expect(page.getByRole('button', { name: /The lights look correct/ })).toBeVisible();
  expect(card.operations).toContain('status');
  await expect(page.getByTestId('layout-send-to-card')).toHaveCount(0);

  await page.getByRole('button', { name: 'No, restore working setup' }).click();
  const banner = page.locator('.la-card-push-banner');
  await expect(banner).toHaveClass(/is-err/);
  await expect(banner).toContainText('Restored the last working setup');
  await expect(banner.getByRole('button', { name: 'Retry' })).toBeVisible();
  await expect(page.getByTestId('layout-send-to-card')).toBeEnabled();
  expect(card.operations).toContain('rollback');
});

test('a failed push retains the acknowledged installed revision and Retry installs successfully', async ({ page }) => {
  const project = createDefaultProject();
  const options = {
    failConfig: false,
    currentOutputs: compileWiring({
      wiring: project.layout.wiring,
      strips: project.layout.strips,
      groups: project.layout.layerGroups,
    }).outputs,
  };
  const card = await mockLocalCard(page, options);
  await gotoWire(page, { verified: true });

  await page.getByTestId('layout-send-to-card').click();
  const banner = page.locator('.la-card-push-banner');
  await expect(banner).toHaveClass(/is-ok/);
  const installed = (await banner.textContent())?.match(/Installed revision (\d+)/)?.[1];
  expect(installed).toBeTruthy();

  options.failConfig = true;
  await page.getByTestId('layout-send-to-card').click();
  await expect(banner).toBeVisible({ timeout: 10000 });
  await expect(banner).toHaveClass(/is-err/);
  await expect(banner).toContainText(`Confirmed revision ${installed} remains on the card.`);
  await expect(banner.getByRole('button', { name: 'Retry' })).toBeVisible();

  const failedPayload = card.attemptedConfigs.at(-1);
  options.failConfig = false;
  await banner.getByRole('button', { name: 'Retry' }).click();
  await expect(banner).toHaveClass(/is-ok/);
  await expect(banner).toContainText(`Installed revision ${installed} on card`);
  expect(card.attemptedConfigs.at(-1)).toEqual(failedPayload);
});

test('HTTPS direct card installs and confirms wiring without an unverified bridge', async ({ page }, testInfo) => {
  await proxyStudioOverHttps(page);
  const card = await mockLocalCard(page, { currentOutputs: [{ id: 'out1', pin: 17, pixels: 44 }] });
  await gotoWire(page, {
    verified: true,
    url: 'https://led.mandalacodes.com/#screen=card&section=setup&task=install-project',
  });
  await expect.poll(() => page.evaluate(async () =>
    (await import('/src/lib/cardLink.js')).getCardLinkState().transport,
  )).toBe('direct');
  await page.getByTestId('layout-send-to-card').click();
  await expect(page.getByTestId('wiring-test-confirm')).toBeVisible();
  await expect(page.getByTestId('wiring-test-confirm')).toBeVisible();
  await page.getByTestId('wiring-test-confirm').click();
  await expect(page.locator('.la-card-push-banner')).toContainText('Wiring confirmed.');
  expect(card.operations.filter(operation => ['candidate', 'activate', 'confirm'].includes(operation)))
    .toEqual(['candidate', 'activate', 'confirm']);
  expect(await page.evaluate(() => (window as any).__openedInstaller)).toBeNull();
  await page.screenshot({ path: testInfo.outputPath('https-direct-wiring-confirmed.png'), fullPage: true });
});

test('mixed-content recovery copies JSON, opens the installer, and retries the same bounded attempt', async ({ page }) => {
  await proxyStudioOverHttps(page);
  await gotoWire(page, {
    verified: true,
    url: 'https://led.mandalacodes.com/#screen=card&section=setup&task=install-project',
  });

  await page.getByTestId('layout-send-to-card').click();
  const recovery = page.getByRole('group', { name: 'Mixed-content recovery' });
  await expect(recovery).toBeVisible();
  await expect(recovery.getByRole('button', { name: 'Copy payload' })).toBeVisible();
  await expect(recovery.getByRole('button', { name: 'Open installer' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();

  await recovery.getByRole('button', { name: 'Copy payload' }).click();
  const firstPayload = await page.evaluate(() => (window as any).__copiedPayload);
  expect(() => JSON.parse(firstPayload)).not.toThrow();

  await recovery.getByRole('button', { name: 'Open installer' }).click();
  const opened = await page.evaluate(() => (window as any).__openedInstaller);
  expect(opened.target).toBe('lightweaver-card-bridge');
  const handoff = new URL(opened.url);
  expect(handoff.origin).toBe('http://lightweaver.local');
  expect(new URLSearchParams(handoff.hash.slice(1)).get('lwconfig')).toBeTruthy();
  expect(new URLSearchParams(handoff.hash.slice(1)).get('reboot')).toBe('1');

  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(recovery).toBeVisible();
  await page.evaluate(() => { (window as any).__copiedPayload = ''; });
  await recovery.getByRole('button', { name: 'Copy payload' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__copiedPayload)).toBe(firstPayload);
});


test('candidate runtime readback cannot replace an open project with no port roles during confirmation', async ({ page }) => {
  const card = await mockLocalCard(page, {
    currentOutputs: [], forceStagedConfig: true, exposeCandidateRuntime: true,
  });
  await gotoWire(page, {
    verified: true,
    transformProject(project: any) { project.portRoles = []; },
  });
  const before = await page.evaluate(async () => {
    const { readProjectLifecycleRecord } = await import('/src/lib/projectStorage.js');
    return readProjectLifecycleRecord();
  });
  await page.evaluate(() => { window.location.hash = '#screen=card&section=setup&task=install-project&next=patterns'; });
  const confirm = page.getByRole('button', { name: 'The lights look correct', exact: true });
  await expect(confirm).toBeVisible({ timeout: 10000 });
  // Activation's completion triggers Setup's background read. Its response
  // now contains the probationary geometry, just as the physical card does.
  await expect(page.getByTestId('setup-identity-connection')).toContainText('Testing lights');
  const during = await page.evaluate(async () => {
    const { readProjectLifecycleRecord } = await import('/src/lib/projectStorage.js');
    return readProjectLifecycleRecord();
  });
  expect(before.installation).toBeNull();
  expect(during.installation).toBeNull();
  expect(during.dirty).toBe(before.dirty);
  expect(card.operations.filter(operation => operation === 'confirm')).toHaveLength(0);
  await confirm.click();
  await expect(page).toHaveURL(/#screen=pattern$/, { timeout: 10000 });
  expect(card.operations.filter(operation => operation === 'activate')).toHaveLength(1);
  expect(card.operations.filter(operation => operation === 'confirm')).toHaveLength(1);
  expect(card.operations.filter(operation => operation === 'rollback')).toHaveLength(0);
});

test('reload during probation resumes the exact candidate read-only and notices automatic rollback', async ({ page }) => {
  const card = await mockLocalCard(page, {
    currentOutputs: [], exposeCandidateRuntime: true,
    candidateOutputsDuringTest: true, routeOnContext: true,
    autoExpireProbationMs: 6000,
  });
  await gotoWire(page, {
    verified: true,
    transformProject(project: any) { project.portRoles = []; },
  });
  await page.evaluate(() => { window.location.hash = '#screen=card&section=setup&task=install-project&next=patterns'; });
  await expect(page.getByRole('button', { name: 'The lights look correct', exact: true })).toBeVisible({ timeout: 10000 });
  expect(card.operations.filter(operation => operation === 'candidate')).toHaveLength(1);
  expect(card.operations.filter(operation => operation === 'activate')).toHaveLength(1);

  const fresh = await page.context().newPage();
  await fresh.goto('/#screen=card&section=setup&task=install-project&next=patterns', { waitUntil: 'domcontentloaded' });
  await expect(fresh.getByRole('button', { name: 'The lights look correct', exact: true })).toBeVisible({ timeout: 10000 });
  expect(card.operations.filter(operation => operation === 'candidate')).toHaveLength(1);
  expect(card.operations.filter(operation => operation === 'config')).toHaveLength(0);
  expect(card.operations.filter(operation => operation === 'confirm')).toHaveLength(0);

  await expect(fresh.getByText(/light test expired.*restored its working setup/i)).toBeVisible({ timeout: 12000 });
  await expect(fresh.getByRole('button', { name: 'The lights look correct', exact: true })).toHaveCount(0);
  await expect(fresh.getByTestId('discard-candidate-and-retry')).toHaveCount(0);
  expect(card.operations.filter(operation => operation === 'candidate')).toHaveLength(1);
  expect(card.operations.filter(operation => operation === 'confirm')).toHaveLength(0);
});


test('an explicit install refusal remains actionable instead of a phantom restart mismatch', async ({ page }, testInfo) => {
  const project = createDefaultProject();
  const options = {
    failConfig: true,
    failConfigStatus: 400,
    failConfigMessage: 'network settings not ready',
    currentOutputs: compileWiring({ wiring: project.layout.wiring,
      strips: project.layout.strips, groups: project.layout.layerGroups }).outputs,
  };
  const card = await mockLocalCard(page, options);
  await gotoWire(page, { verified: true });
  await page.getByTestId('layout-send-to-card').click();
  const banner = page.locator('.la-card-push-banner');
  await expect(banner).toContainText('network settings not ready');
  await expect(banner).not.toContainText('restarted');
  await expect(banner).not.toContainText('read-back-mismatch');
  expect(card.attemptedConfigs).toHaveLength(1);
  await page.screenshot({ path: testInfo.outputPath('install-refusal-preserved.png'), fullPage: true });
  options.failConfig = false;
  await banner.getByRole('button', { name: 'Retry' }).click();
  await expect(banner).toContainText('Installed revision');
  expect(card.attemptedConfigs).toHaveLength(2);
  await page.screenshot({ path: testInfo.outputPath('install-retry-verified.png'), fullPage: true });
});
