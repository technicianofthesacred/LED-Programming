import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { test, expect, type Page } from '@playwright/test';
import { installHttpsStudio, STUDIO_ORIGIN } from './harness/bridgeTransport';
import { testBaseURL } from './testPort.mjs';
import { MIN_TAP } from './harness/tapSize';
import { timingProfile } from './harness/practiceTiming';
import { projectAction } from './harness/projectActions';

const CARD_ID = 'lw-aabbccddeeff';
const SSID = 'Gallery USB privacy sentinel';
const PASSWORD = 'Only-USB-secret-2819';
type Outcome = 'connected' | 'ssid-not-found' | 'authentication-failed' | 'unknown' | 'wrong-card' | 'wrong-status-card' | 'wrong-bridge-card' | 'lost-response' | 'already-configured' | 'already-configured-early' | 'already-handoff-ready';

test.afterEach(async ({ page }) => {
  // A navigation can still be loading a Studio module when the test's final
  // assertion completes. Drain the HTTPS proxy routes before Playwright closes
  // the page; `wait` keeps real route errors visible instead of ignoring them.
  await page.unrouteAll({ behavior: 'wait' });
});

// Exercise the production HTTPS app and real newline USB transport. Only the
// physical ESP loader/port is replaced; signed firmware verification and
// commissioning/project persistence stay real.
async function openFreshInstaller(page: Page, request: any, outcome: Outcome = 'connected', { currentInstalled = false, preservingSameBuild = false, skipFind = false, inspectionReadError = false, lanReplyMs = 0 } = {}) {
  const manifest = await (await request.get('/firmware/release-manifest.json')).json();
  await installHttpsStudio(page, testBaseURL);
  await page.route(/http:\/\/(?:lightweaver\.local|192\.168\.)/, route => route.abort());
  await page.addInitScript(({ cardId, release, selectedOutcome, currentInstalled, preservingSameBuild, inspectionReadError, lanReplyMs }) => {
    if (!sessionStorage.getItem('__LW_USB_WIFI_FIXTURE_READY__')) {
      localStorage.clear();
      sessionStorage.clear();
      sessionStorage.setItem('__LW_USB_WIFI_FIXTURE_READY__', '1');
    }
    (window as any).showSaveFilePicker = undefined;
    if (preservingSameBuild) {
      (window as any).__LW_PRESERVING_UPDATE_FIXTURE__ = {
        card: { id: cardId, cardId, firmwareVersion: release.firmwareVersion,
          buildId: release.buildId, buildNumber: release.buildNumber },
        readiness: { cardId, bootId: 'usb-wifi-boot-1', firmwareVersion: release.firmwareVersion,
          buildId: release.buildId, buildNumber: release.buildNumber,
          capabilities: { firmwareUpdate: { version: 1, network: true, softwareGrant: true } } },
      };
      (window as any).__LW_LOAD_UPDATE_RELEASE_FOR_TEST__ = async () => ({ manifest: release });
    }
    const state = { outcome: (sessionStorage.getItem('__LW_USB_WIFI_OUTCOME__') || selectedOutcome) as Outcome, commands: [] as any[], flashWrites: [] as any[], opens: 0, closes: 0, disconnects: 0, provisionCount: 0, generation: 0, resetCount: 0 };
    (window as any).__usbWifiFixture = state;
    let controller: ReadableStreamDefaultController<Uint8Array>;
    let pending = '';
    let attemptId = sessionStorage.getItem('__LW_USB_WIFI_FIXTURE_ATTEMPT__') || '';
    let provisioned = Boolean(attemptId);
    const port: any = {
      readable: null, writable: null,
      open: async () => {
        state.opens += 1;
        port.readable = new ReadableStream({ start(value) { controller = value; } });
        port.writable = new WritableStream({ write(bytes) {
          pending += new TextDecoder().decode(bytes);
          while (pending.includes('\n')) {
            const index = pending.indexOf('\n');
            const line = pending.slice(0, index).trim();
            pending = pending.slice(index + 1);
            if (!line) continue;
            const message = JSON.parse(line);
            state.commands.push(message);
            if (message.command === 'provision') { provisioned = true; attemptId = message.id; sessionStorage.setItem('__LW_USB_WIFI_FIXTURE_ATTEMPT__', attemptId); state.provisionCount += 1; state.generation += 1; }
            const connected = ['already-configured', 'already-configured-early', 'already-handoff-ready'].includes(state.outcome)
              || (provisioned && message.command === 'status' && ['connected', 'lost-response', 'wrong-bridge-card'].includes(state.outcome));
            const failure = provisioned && message.command === 'status' && !connected ? state.outcome : '';
            const response = {
              protocol: 'lightweaver-usb-wifi', version: 1, id: message.id, command: message.command, ok: true,
              cardId: (state.outcome === 'wrong-card' || (state.outcome === 'wrong-status-card' && message.command === 'status')) ? 'lw-112233445566' : cardId,
              bootId: 'usb-wifi-boot-1', firmwareVersion: release.firmwareVersion, buildId: release.buildId, buildNumber: release.buildNumber,
              usbWifiProvisioning: true, freshInstallEligible: !connected || state.outcome === 'already-handoff-ready', attemptId,
              wifi: { transition: state.outcome === 'already-configured' ? 'station' : connected ? 'handoff-ready' : failure ? 'failed' : 'setup-ap', transitionPending: state.outcome !== 'already-configured', stationIp: connected && state.outcome !== 'already-configured-early' ? '192.168.18.70' : '', handoffGeneration: attemptId || state.outcome === 'already-handoff-ready' ? Math.max(state.generation, 1) : 0,
                joinFailed: Boolean(failure), lastError: failure, failureReason: failure === 'unknown' ? 'connection_failed' : failure.replaceAll('-', '_'), driverReason: failure === 'ssid-not-found' ? 201 : failure === 'authentication-failed' ? 202 : 0, apActive: true },
              ...(message.command === 'scan' ? { scanning: false, networks: [{ ssid: 'Gallery scanned network', rssi: -42, secure: true }] } : {}),
            };
            if (message.command === 'provision' && state.outcome === 'lost-response') continue;
            controller.enqueue(new TextEncoder().encode(`${JSON.stringify(response)}\n`));
          }
        } });
      },
      close: async () => { state.closes += 1; },
      getInfo: () => ({ usbVendorId: 0x303a, usbProductId: 0x1001 }),
    };
    let activeHost = '192.168.18.70';
    let acked = false;
    const bridgeStats = { allowed: false, captureAttempts: sessionStorage.getItem('__LW_CAPTURE_WINDOW_ATTEMPTS__') === '1',
      types: [] as string[], opens: [] as string[], openUrls: [] as string[], attempts: [] as string[], acked: false,
      holdInspectReadback: false, heldResponses: [] as any[], candidate: false };
    (window as any).__usbWifiBridge = bridgeStats;
    const bridgeStatus = () => {
      const station = acked || state.outcome === 'already-configured';
      const handoffGeneration = state.outcome === 'already-handoff-ready' ? 1 : state.generation;
      return {
        app: 'Lightweaver', provisioningContractVersion: 1,
        cardId: state.outcome === 'wrong-bridge-card' ? 'lw-112233445566' : cardId,
        firmwareVersion: release.firmwareVersion, buildId: release.buildId, buildNumber: release.buildNumber,
        bootId: 'usb-wifi-boot-1', runtimePhase: 'factory', mode: 'factory-flash', source: 'defaults',
        knownGoodProject: false, commandReady: false, outputReady: false,
        configValid: false, outputs: [], projectId: '', projectFingerprint: '', projectRevision: 0,
        wifi: { transport: 'station', transition: station ? 'station' : 'handoff-ready', transitionPending: !station,
          apActive: !station, stationIp: '192.168.18.70', ip: '192.168.18.70', handoffGeneration },
      };
    };
    const emit = (data: any) => {
      const event = new Event('message');
      Object.defineProperties(event, { data: { value: data }, origin: { value: `http://${activeHost}` }, source: { value: cardTab } });
      window.dispatchEvent(event);
    };
    (bridgeStats as any).releaseHeldResponses = () => {
      bridgeStats.holdInspectReadback = false;
      for (const response of bridgeStats.heldResponses.splice(0)) emit(response);
    };
    const ready = () => emit({ app: 'LightweaverCardBridge', type: 'ready', version: 6, host: activeHost });
    const cardTab = {
      closed: false, focus() {},
      postMessage(message: any) {
        bridgeStats.types.push(message.type);
        let response: any = { ok: true };
        if (message.type === 'status') response = bridgeStatus();
        if (message.type === 'firmware-info') response = { app: 'Lightweaver', cardId, firmwareVersion: release.firmwareVersion, buildId: release.buildId, buildNumber: release.buildNumber, outputs: [] };
        if (message.type === 'wiring-status') response = {
          app: 'Lightweaver', cardId, firmwareVersion: release.firmwareVersion, buildId: release.buildId, buildNumber: release.buildNumber,
          state: bridgeStats.candidate ? 'staged' : 'factory', hasCandidate: bridgeStats.candidate,
          activationId: bridgeStats.candidate ? 'fixture_candidate_123456' : '', outputs: [],
        };
        if (message.type === 'wifi-handoff-ack') { acked = true; bridgeStats.acked = true; response = { ok: true, handoffGeneration: bridgeStatus().wifi.handoffGeneration }; }
        if (message.type === 'status' && bridgeStats.holdInspectReadback
          && Object.values(JSON.parse(localStorage.getItem('lw_card_commissioning_registry_v2') || '{}').flows || {})
            .some((entry: any) => Boolean(entry.flow.cardAcknowledgedAt))) {
          bridgeStats.heldResponses.push({ app: 'LightweaverCardBridge', version: 6, id: message.id, ok: true, response });
          return;
        }
        setTimeout(() => emit({ app: 'LightweaverCardBridge', version: 6, id: message.id, ok: true, response }), lanReplyMs);
      },
      location: { set href(value: string) { activeHost = new URL(value).hostname; setTimeout(ready, 0); } },
    };
    window.open = ((url: string) => { bridgeStats.openUrls.push(String(url)); if (!bridgeStats.allowed) { if (bridgeStats.captureAttempts) bridgeStats.attempts.push(String(url)); return null; } activeHost = new URL(url).hostname; if (bridgeStats.captureAttempts) bridgeStats.attempts.push(activeHost); bridgeStats.opens.push(activeHost); setTimeout(ready, 0); return cardTab; }) as any;
    Object.defineProperty(navigator, 'serial', { configurable: true, value: { getPorts: async () => [port], requestPort: async () => port } });
    (window as any).__LW_FIND_INSTALL_CARD_FOR_TEST__ = async () => ({
      probeCurrentRuntime: currentInstalled,
      connection: {
        loader: {
          ...(inspectionReadError ? { readFlash: async () => { throw new Error('simulated USB read failure'); } } : {}),
          writeFlash: async (options: any) => {
            state.flashWrites.push({ eraseAll: options.eraseAll, addresses: options.fileArray.map((file: any) => file.address) });
            options.reportProgress(0, 1, 1);
          },
          after: async () => { state.resetCount += 1; },
        },
        transport: { device: port, disconnect: async () => { state.disconnects += 1; return true; } },
      },
      hardware: { cardId, chipName: 'ESP32-S3', chipDescription: 'ESP32-S3', flashSize: '16MB', flashBytes: 16 * 1024 * 1024 },
    });
  }, { cardId: CARD_ID, release: manifest, selectedOutcome: outcome, currentInstalled, preservingSameBuild, inspectionReadError, lanReplyMs });
  await page.goto(`${STUDIO_ORIGIN}/#screen=flash&mode=install`, { waitUntil: 'domcontentloaded' });
  if (skipFind) return;
  await page.getByRole('button', { name: 'Find connected card', exact: true }).click();
  if (currentInstalled) {
    await expect(page.getByRole('heading', { name: /Connect to Wi-Fi|Set up/i })).toBeVisible();
  } else await expect(page.getByTestId('install-card-identity')).toContainText(CARD_ID);
}
async function fillWifi(page: Page) {
  await page.getByTestId('usb-wifi-ssid').fill(SSID);
  await page.getByTestId('usb-wifi-password').fill(PASSWORD);
}
async function install(page: Page) {
  await page.getByRole('checkbox', { name: 'I understand this will erase everything currently stored on this card.' }).check();
  await page.getByRole('button', { name: 'Erase card and install Lightweaver', exact: true }).click();
}
async function serialCommands(page: Page) { return page.evaluate(() => (window as any).__usbWifiFixture.commands); }

test('factory install stops before erase when its setup recovery step cannot be saved, then retries', async ({ page, request }) => {
  await openFreshInstaller(page, request, 'connected');
  await page.evaluate(() => {
    const original = Object.getOwnPropertyDescriptor(window, 'localStorage')!;
    const storage = window.localStorage;
    (window as any).__blockCommissioningStorage = true;
    (window as any).__commissioningStorageReads = 0;
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        if ((window as any).__blockCommissioningStorage && new Error().stack?.includes('writeCardCommissioning')) {
          (window as any).__commissioningStorageReads += 1;
          return null;
        }
        return original.get?.call(window) || storage;
      },
    });
  });
  await install(page);
  await expect(page.getByRole('alert')).toContainText('could not save the card setup recovery step');
  expect(await page.evaluate(() => (window as any).__commissioningStorageReads)).toBeGreaterThan(0);
  expect(await page.evaluate(() => (window as any).__usbWifiFixture.flashWrites)).toEqual([]);
  expect(await page.evaluate(() => (window as any).__usbWifiFixture.disconnects)).toBeGreaterThan(0);
  await page.screenshot({ path: '/tmp/lightweaver-install-recovery-storage-blocker.png', fullPage: true });

  await page.evaluate(() => { (window as any).__blockCommissioningStorage = false; });
  await page.getByRole('button', { name: 'Find connected card', exact: true }).click();
  await expect(page.getByTestId('install-card-identity')).toContainText(CARD_ID);
  await install(page);
  await expect.poll(() => page.evaluate(() => (window as any).__usbWifiFixture.flashWrites)).toEqual([{ eraseAll: true, addresses: [0] }]);
});

for (const failureMode of ['unavailable', 'quota'] as const) test(`a joined card waits for durable setup progress after ${failureMode} storage failure and retries without resending Wi-Fi`, async ({ page, request }) => {
  await openFreshInstaller(page, request, 'connected');
  await fillWifi(page);
  await page.evaluate((failureMode) => {
    const original = Object.getOwnPropertyDescriptor(window, 'localStorage')!;
    const storage = window.localStorage;
    (window as any).__blockCompletedSetupSave = true;
    const originalGetItem = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key) {
      if ((window as any).__throwOnRecoveryRead && key === 'lw_card_commissioning_registry_v2'
        && new Error().stack?.includes('completeWifiSetup')) throw new DOMException('Read failed', 'UnknownError');
      return originalGetItem.call(this, key);
    };
    const originalSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (failureMode === 'quota' && (window as any).__blockCompletedSetupSave
        && (window as any).__usbWifiFixture.provisionCount > 0
        && key === 'lw_card_commissioning_registry_v2') throw new DOMException('Storage full', 'QuotaExceededError');
      return originalSetItem.call(this, key, value);
    };
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        if (failureMode === 'unavailable' && (window as any).__blockCompletedSetupSave
          && (window as any).__usbWifiFixture.provisionCount > 0
          && new Error().stack?.includes('writeCardCommissioning')) return null;
        return original.get?.call(window) || storage;
      },
    });
  }, failureMode);
  await install(page);
  await expect(page.getByTestId('usb-wifi-status')).toContainText('joined');
  await expect(page.getByRole('heading', { name: 'Save card setup progress' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry saving setup progress' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Join Wi-Fi over USB' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Use card setup page instead' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Set up card' })).toHaveCount(0);
  if (failureMode === 'unavailable') await page.screenshot({ path: '/tmp/lightweaver-poststation-save-blocker.png', fullPage: true });
  expect(await page.evaluate(() => (window as any).__usbWifiFixture.flashWrites)).toEqual([{ eraseAll: true, addresses: [0] }]);
  expect(await page.evaluate(() => (window as any).__usbWifiFixture.provisionCount)).toBe(1);
  if (failureMode === 'unavailable') {
    await page.evaluate(() => { (window as any).__throwOnRecoveryRead = true; });
    await page.getByRole('button', { name: 'Retry saving setup progress' }).click();
    await expect(page.getByTestId('usb-wifi-status')).toContainText('could not confirm and save');
    await expect(page.getByRole('button', { name: 'Retry saving setup progress' })).toBeEnabled();
    await page.evaluate(() => { (window as any).__throwOnRecoveryRead = false; });
  }
  await page.evaluate(() => { (window as any).__blockCompletedSetupSave = false; });
  await page.getByRole('button', { name: 'Retry saving setup progress' }).click();
  await expect(page.getByRole('heading', { name: 'Set up card' })).toBeVisible();
  expect(await page.evaluate(() => (window as any).__usbWifiFixture.flashWrites)).toEqual([{ eraseAll: true, addresses: [0] }]);
  expect(await page.evaluate(() => (window as any).__usbWifiFixture.provisionCount)).toBe(1);
  const saved = await page.evaluate(() => localStorage.getItem('lw_card_commissioning_registry_v2') || '');
  expect(saved).toContain('station-detected');
  expect(saved).not.toContain(PASSWORD);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Set up card' })).toBeVisible();
});

test('Find confirms a current blank card by runtime hello and opens USB Wi-Fi without reinstalling', async ({ page, request }) => {
  await openFreshInstaller(page, request, 'connected', { currentInstalled: true });
  await expect(page.getByTestId('usb-wifi-setup')).toBeVisible();
  await expect(page.getByTestId('usb-wifi-status')).toContainText('already running the official firmware');
  await expect(page.getByRole('button', { name: 'Erase card and install Lightweaver' })).toHaveCount(0);
  expect((await serialCommands(page)).map((command: any) => command.command)).toEqual(['hello']);
  expect(await page.evaluate(() => (window as any).__usbWifiFixture.flashWrites)).toEqual([]);
  await fillWifi(page);
  await page.getByRole('button', { name: 'Join Wi-Fi over USB' }).click();
  await expect(page.getByRole('heading', { name: 'Set up card' })).toBeVisible();
  await expect(page.locator('[data-post-flash="station"]')).toContainText('192.168.18.70');
  expect(await page.evaluate(() => (window as any).__usbWifiFixture.provisionCount)).toBe(1);
  expect(await page.evaluate(() => (window as any).__usbWifiFixture.flashWrites)).toEqual([]);
});

test('a current factory-blank card enters strip discovery after exact LAN verification without restoring an empty project', async ({ page, request }) => {
  await openFreshInstaller(page, request, 'connected', { currentInstalled: true });
  await fillWifi(page);
  await page.getByRole('button', { name: 'Join Wi-Fi over USB' }).click();
  await expect(page.locator('[data-post-flash="station"]')).toContainText('192.168.18.70');
  await page.evaluate(() => { (window as any).__usbWifiBridge.allowed = true; });
  await page.getByRole('button', { name: 'Open the card at 192.168.18.70', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__usbWifiBridge.acked)).toBe(true);
  await expect(page).toHaveURL(/#screen=discovery/);
  await expect(page.getByRole('button', { name: 'Restore saved project' })).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__usbWifiFixture.flashWrites)).toEqual([]);
  expect(await page.evaluate(() => (window as any).__usbWifiBridge.types.filter((type: string) => type === 'config'))).toEqual([]);
});

for (const candidate of [false, true]) test(candidate
  ? 'a staged candidate keeps the inspect restore claim and blocks strip discovery'
  : 'a rolled-back inspect candidate yields to fresh exact blank readback without resending', async ({ page, request }) => {
  await openFreshInstaller(page, request, 'connected', { currentInstalled: true });
  await fillWifi(page);
  await page.getByRole('button', { name: 'Join Wi-Fi over USB' }).click();
  await expect(page.locator('[data-post-flash="station"]')).toContainText('192.168.18.70');
  await page.evaluate(() => {
    (window as any).__usbWifiBridge.allowed = true;
    (window as any).__usbWifiBridge.holdInspectReadback = true;
  });
  await page.evaluate((hasCandidate) => { (window as any).__usbWifiBridge.candidate = hasCandidate; }, candidate);
  await page.getByRole('button', { name: 'Open the card at 192.168.18.70', exact: true }).click();
  await expect.poll(() => page.evaluate(() => {
    const registry = JSON.parse(localStorage.getItem('lw_card_commissioning_registry_v2') || '{}');
    return Object.values(registry.flows || {}).some((entry: any) => Boolean(entry.flow.cardAcknowledgedAt));
  })).toBe(true);
  await page.evaluate(() => {
    const registry = JSON.parse(localStorage.getItem('lw_card_commissioning_registry_v2') || '{}');
    const entry = Object.values(registry.flows)[0] as any;
    const flow = entry.flow;
    entry.restoreAttempt = {
      id: 'prior_restore_claim_123456', fencingToken: 'prior_restore_fence_123456',
      flowId: flow.flowId, flowGeneration: flow.registryGeneration,
      cardId: flow.expectedCard.id, projectFingerprint: flow.project.fingerprint,
      phase: 'post-started', startedAt: Date.now(), activationId: 'fixture_candidate_123456',
    };
    registry.revision += 1;
    localStorage.setItem('lw_card_commissioning_registry_v2', JSON.stringify(registry));
    (window as any).__usbWifiBridge.releaseHeldResponses();
  });
  if (candidate) {
    await expect(page.getByRole('alert')).toContainText('previous restore staged a wiring change');
    await expect(page).toHaveURL(/#screen=flash&mode=install/);
    expect(await page.evaluate(() => {
      const registry = JSON.parse(localStorage.getItem('lw_card_commissioning_registry_v2') || '{}');
      return Object.values(registry.flows).some((entry: any) => entry.restoreAttempt && entry.flow.operation === 'inspect-card');
    })).toBe(true);
    await expect(page.getByRole('button', { name: 'Retry exact card check' })).toBeVisible();
  } else await expect(page).toHaveURL(/#screen=discovery/);
  expect(await page.evaluate(() => (window as any).__usbWifiBridge.types.filter((type: string) => type === 'config'))).toEqual([]);
});

test('an unfinished inspect-card setup offers an exact check rather than restoring the old project', async ({ page, request }) => {
  await openFreshInstaller(page, request, 'connected', { currentInstalled: true });
  await fillWifi(page);
  await page.getByRole('button', { name: 'Join Wi-Fi over USB' }).click();
  await expect(page.locator('[data-post-flash="station"]')).toContainText('192.168.18.70');
  await page.evaluate(() => { window.location.hash = '#screen=card&section=setup&task=install-project'; });
  const resume = page.getByTestId('setup-resume-commissioning');
  await expect(resume).toHaveText('Finish checking this card');
  await resume.click();
  await expect(page).toHaveURL(/#screen=card&section=install/);
  await expect(page.getByRole('button', { name: 'Restore saved project' })).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__usbWifiBridge.types.filter((type: string) => type === 'config'))).toEqual([]);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('a different LAN card cannot clear an inspect flow or enter strip discovery', async ({ page, request }) => {
  await openFreshInstaller(page, request, 'wrong-bridge-card', { currentInstalled: true });
  await fillWifi(page);
  await page.getByRole('button', { name: 'Join Wi-Fi over USB' }).click();
  await expect(page.locator('[data-post-flash="station"]')).toContainText('192.168.18.70');
  await page.evaluate(() => { (window as any).__usbWifiBridge.allowed = true; });
  await page.getByRole('button', { name: 'Open the card at 192.168.18.70', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__usbWifiBridge.types.includes('status'))).toBe(true);
  await expect(page).toHaveURL(/#screen=flash&mode=install/);
  expect(await page.evaluate(() => {
    const registry = JSON.parse(localStorage.getItem('lw_card_commissioning_registry_v2') || '{}');
    return Object.values(registry.flows).some((entry: any) => entry.flow.operation === 'inspect-card');
  })).toBe(true);
  expect(await page.evaluate(() => (window as any).__usbWifiBridge.types.filter((type: string) => type === 'config'))).toEqual([]);
});

test('USB install with a settled station connection skips entering Wi-Fi credentials', async ({ page, request }) => {
  await openFreshInstaller(page, request, 'already-configured');
  await fillWifi(page);
  await install(page);
  await expect(page.getByRole('heading', { name: 'Set up card', exact: true })).toBeVisible();
  await expect(page.getByTestId('usb-wifi-setup')).toHaveCount(0);
  await expect(page.locator('[data-post-flash="station"]')).toContainText('192.168.18.70');
  expect((await serialCommands(page)).map((command: any) => command.command)).toEqual(['hello']);
});

test('USB finds a card already on Wi-Fi with a pending handoff and skips entering the password', async ({ page, request }) => {
  await openFreshInstaller(page, request, 'already-handoff-ready');
  await install(page);
  await expect(page.locator('[data-post-flash="station"]')).toContainText('192.168.18.70');
  await expect(page.getByTestId('usb-wifi-password')).toHaveCount(0);
  await page.evaluate(() => { (window as any).__usbWifiBridge.allowed = true; });
  await page.getByRole('button', { name: 'Open the card at 192.168.18.70', exact: true }).click();
  await expect.poll(() => page.evaluate(async () => {
    const { getCardLinkState } = await import('/src/lib/cardLink.js');
    return getCardLinkState().handoffStationVerified;
  })).toBe(true);
  expect((await serialCommands(page)).map((command: any) => command.command)).toEqual(['hello']);
});

test('Find never offers USB credential writes to a configured current card', async ({ page, request }) => {
  await openFreshInstaller(page, request, 'already-configured', { currentInstalled: true });
  await expect(page.getByTestId('usb-wifi-setup')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Erase card and install Lightweaver' })).toHaveCount(0);
  expect((await serialCommands(page)).map((command: any) => command.command)).toEqual(['hello']);
  expect(await page.evaluate(() => (window as any).__usbWifiFixture.provisionCount)).toBe(0);
  expect(await page.evaluate(() => (window as any).__usbWifiFixture.flashWrites)).toEqual([]);
});

test('same-build preserving USB choice keeps the exact inspected card on the preserving route', async ({ page, request }) => {
  await openFreshInstaller(page, request, 'already-configured', { currentInstalled: true, preservingSameBuild: true, skipFind: true });
  await expect(page.getByTestId('preserving-update-current-build')).toBeVisible();
  await page.getByText('Need another way?').click();
  await page.getByRole('button', { name: 'Reinstall this build over USB while keeping card data' }).click();
  await page.getByRole('button', { name: 'Find connected card', exact: true }).click();
  await expect(page.getByTestId('preserving-update-panel')).toBeVisible();
  await expect(page.getByTestId('preserving-usb-inspection-required')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Update once over USB' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Set up card' })).toHaveCount(0);
  await expect(page.getByText('I’ve joined Lightweaver-EEFF')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__usbWifiFixture.flashWrites)).toEqual([]);
});

test('a failed USB firmware read keeps the explicit preserving route and requires exact-card reselection', async ({ page, request }) => {
  await openFreshInstaller(page, request, 'already-configured', { currentInstalled: true,
    preservingSameBuild: true, skipFind: true, inspectionReadError: true });
  await expect(page.getByTestId('preserving-update-current-build')).toBeVisible();
  await page.getByText('Need another way?').click();
  await page.getByRole('button', { name: 'Reinstall this build over USB while keeping card data' }).click();
  await page.getByRole('button', { name: 'Find connected card', exact: true }).click();
  await expect(page.getByTestId('preserving-usb-inspection-required')).toContainText('USB firmware inspection stopped after a read error');
  await expect(page.getByRole('heading', { name: 'Update Lightweaver' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Find connected card', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Update once over USB' })).toHaveCount(0);
  await expect(page.getByText('Erase card and install Lightweaver')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__usbWifiFixture.flashWrites)).toEqual([]);
});

test('configured card inspected before station reconnect does not claim its setup hotspot is active', async ({ page, request }) => {
  await openFreshInstaller(page, request, 'already-configured-early', { currentInstalled: true });
  await expect(page.getByRole('heading', { name: 'Set up card' })).toBeVisible();
  await expect(page.getByText('Checking this card’s Wi-Fi connection')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reconnect installed card' })).toBeVisible();
  await expect(page.getByText('Join the card’s Wi-Fi.')).toHaveCount(0);
  await expect(page.getByText('I’ve joined Lightweaver-EEFF')).toHaveCount(0);
  expect((await serialCommands(page)).map((command: any) => command.command)).toEqual(['hello']);
});

test('current-card USB setup resumes a saved attempt after reload without another Wi-Fi write', async ({ page, request }) => {
  await openFreshInstaller(page, request, 'lost-response', { currentInstalled: true });
  await fillWifi(page);
  await page.getByRole('button', { name: 'Join Wi-Fi over USB' }).click();
  await expect.poll(async () => (await serialCommands(page)).filter((command: any) => command.command === 'provision').length).toBe(1);
  await page.reload({ waitUntil: 'domcontentloaded' });
  const recovery = page.getByTestId('interrupted-usb-recovery');
  await expect(recovery.getByRole('button', { name: 'Resume with USB' })).toBeVisible();
  await recovery.getByRole('button', { name: 'Resume with USB' }).click();
  await expect(page.locator('[data-post-flash="station"]')).toContainText('192.168.18.70');
  expect((await serialCommands(page)).filter((command: any) => command.command === 'provision')).toHaveLength(0);
  expect(await page.evaluate(() => (window as any).__usbWifiFixture.flashWrites)).toEqual([]);
});

test('fresh installer accepts Wi-Fi locally before any erase and keeps the setup-page fallback', async ({ page, request }) => {
  await openFreshInstaller(page, request);
  await expect(page.getByTestId('usb-wifi-setup')).toBeVisible();
  await expect(page.getByLabel('Wi-Fi network name')).toBeVisible();
  await expect(page.getByLabel('Wi-Fi password', { exact: true })).toHaveAttribute('type', 'password');
  await fillWifi(page);
  expect(await serialCommands(page)).toEqual([]);
  expect(await page.evaluate(() => (window as any).__usbWifiFixture.flashWrites)).toEqual([]);
  const help = page.locator('.usb-wifi-help');
  await expect(help).not.toHaveAttribute('open');
  await help.locator('summary').focus();
  await page.keyboard.press('Enter');
  await expect(help).toHaveAttribute('open');
  await expect(help).toContainText('set up Wi-Fi later on the card setup page');
  await page.screenshot({ path: '/tmp/lightweaver-usb-wifi-before-install.png', fullPage: true });
});

test('USB Wi-Fi password visibility is keyboard controlled and resets after sending', async ({ page, request }) => {
  await openFreshInstaller(page, request, 'unknown');
  await fillWifi(page);
  const password = page.getByTestId('usb-wifi-password');
  const toggle = page.getByRole('button', { name: 'Show Wi-Fi password' });
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(password).toHaveAttribute('type', 'text');
  const hide = page.getByRole('button', { name: 'Hide Wi-Fi password' });
  await expect(hide).toHaveAttribute('aria-pressed', 'true');
  expect((await hide.boundingBox())!.height).toBeGreaterThanOrEqual(MIN_TAP);
  await page.keyboard.press('Space');
  await expect(password).toHaveAttribute('type', 'password');
  await page.getByRole('button', { name: 'Show Wi-Fi password' }).click();
  await expect(password).toHaveAttribute('type', 'text');
  await install(page);
  await expect(password).toHaveValue('');
  await expect(password).toHaveAttribute('type', 'password');
  await expect(page.getByRole('button', { name: 'Show Wi-Fi password' })).toHaveAttribute('aria-pressed', 'false');
});

test('USB setup distinguishes gallery Wi-Fi from the card hotspot and explains cleared-password retry', async ({ page, request }) => {
  await openFreshInstaller(page, request, 'unknown');
  const form = page.getByTestId('usb-wifi-setup');
  await expect(form.locator('.install-action-copy > p')).toContainText('home or gallery 2.4 GHz Wi-Fi');
  await expect(form.locator('.usb-wifi-help')).not.toHaveAttribute('open');
  await form.locator('.usb-wifi-help summary').click();
  await expect(form.locator('.usb-wifi-help')).toContainText('not the Lightweaver setup hotspot');
  await expect(form.locator('.usb-wifi-help')).toContainText('leave the fields blank and scan nearby networks from this card');
  await expect(form.locator('.usb-wifi-help')).toContainText('Studio never saves them');
  await expect(page.getByRole('button', { name: 'Scan nearby networks', exact: true })).toHaveCount(0);
  await page.screenshot({ path: '/tmp/lightweaver-usb-wifi-guidance-desktop.png', fullPage: true });

  await fillWifi(page);
  await install(page);
  await expect(page.getByTestId('usb-wifi-status')).toContainText('did not report a specific cause');
  await expect(page.getByTestId('usb-wifi-password')).toHaveValue('');
  const guidance = page.getByTestId('usb-wifi-retry-guidance');
  await expect(guidance).toContainText('re-enter its password');
  await expect(guidance).toContainText('You do not need to reinstall firmware');
  await page.setViewportSize({ width: 390, height: 844 });
  await guidance.scrollIntoViewIfNeeded();
  expect(await form.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.screenshot({ path: '/tmp/lightweaver-usb-wifi-guidance-narrow.png' });
  await page.getByTestId('usb-wifi-password').fill('corrected-password');
  await expect(guidance).toHaveCount(0);
  const retry = page.getByRole('button', { name: 'Join Wi-Fi over USB', exact: true });
  await expect(retry).toBeEnabled();
  await retry.scrollIntoViewIfNeeded();
  await page.screenshot({ path: '/tmp/lightweaver-usb-wifi-retry-narrow.png' });
});

test('Wi-Fi credentials never enter browser storage, exported projects, HTTP requests, or console output', async ({ page, request }) => {
  const requests: string[] = [];
  const logs: string[] = [];
  page.on('request', value => requests.push(`${value.url()} ${value.postData() || ''}`));
  page.on('console', value => logs.push(value.text()));
  page.on('pageerror', value => logs.push(value.message));
  await openFreshInstaller(page, request);
  await fillWifi(page);
  const exported = page.waitForEvent('download');
  await projectAction(page, 'Export project');
  const file = await exported;
  const filePath = await file.path();
  expect(filePath).toBeTruthy();
  const project = await readFile(filePath!, 'utf8');
  await install(page);
  await expect(page.locator('[data-post-flash="station"]')).toContainText('192.168.18.70');
  const saved = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }));
  for (const sensitive of [SSID, PASSWORD]) {
    expect(saved).not.toContain(sensitive);
    expect(project).not.toContain(sensitive);
    expect(requests.join('\n')).not.toContain(sensitive);
    expect(logs.join('\n')).not.toContain(sensitive);
  }
  const commands = await serialCommands(page);
  const provision = commands.filter((value: any) => value.command === 'provision');
  expect(provision).toHaveLength(1);
  expect(provision[0]).toMatchObject({ ssid: SSID, password: PASSWORD, expectedCardId: CARD_ID, expectedBootId: 'usb-wifi-boot-1' });
  expect(commands[0].command).toBe('hello');
  expect(await page.evaluate(() => (window as any).__usbWifiFixture.flashWrites)).toEqual([{ eraseAll: true, addresses: [0] }]);
});

for (const [outcome, explanation] of [
  ['ssid-not-found', /not found|could not find/i],
  ['authentication-failed', /authentication/i],
  ['unknown', /unknown|did not report|could not determine/i],
] as const) {
  test(`USB stays available to correct ${outcome} without another firmware erase`, async ({ page, request }) => {
    await openFreshInstaller(page, request, outcome);
    await fillWifi(page);
    await install(page);
    await expect(page.getByTestId('usb-wifi-status')).toContainText(explanation);
    if (outcome === 'ssid-not-found') await page.screenshot({ path: '/tmp/lightweaver-usb-wifi-failure.png', fullPage: true });
    if (outcome !== 'authentication-failed') await expect(page.getByTestId('usb-wifi-status')).not.toContainText(/wrong password/i);
    expect(await page.evaluate(() => (window as any).__usbWifiFixture.closes)).toBe(0);
    await expect(page.getByTestId('usb-wifi-password')).toHaveValue('');
    await page.evaluate(() => { (window as any).__usbWifiFixture.outcome = 'connected'; });
    await fillWifi(page);
    await expect(page.getByRole('button', { name: 'Join Wi-Fi over USB', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: 'Join Wi-Fi over USB', exact: true }).click();
    await expect(page.locator('[data-post-flash="station"]')).toContainText('192.168.18.70');
    expect(await page.evaluate(() => (window as any).__usbWifiFixture.flashWrites.length)).toBe(1);
    expect((await serialCommands(page)).filter((value: any) => value.command === 'provision')).toHaveLength(2);
  });
}

test('a different runtime card receives no credentials and cannot claim Wi-Fi setup success', async ({ page, request }) => {
  await openFreshInstaller(page, request, 'wrong-card');
  await fillWifi(page);
  await install(page);
  await expect(page.getByTestId('usb-wifi-status')).toContainText(/different|identity|match/i);
  expect((await serialCommands(page)).filter((value: any) => value.command === 'provision')).toEqual([]);
  await expect(page.getByTestId('usb-wifi-status')).not.toContainText(/joined.*verified|verified.*joined/i);
});

test('USB handoff-ready reaches final exact-card station proof through the local card page', async ({ page, request }) => {
  await openFreshInstaller(page, request);
  await fillWifi(page);
  await install(page);
  await expect(page.locator('[data-post-flash="station"]')).toContainText('192.168.18.70');
  await expect(page.getByRole('heading', { name: 'Check lights' })).toHaveCount(0);
  await page.screenshot({ path: '/tmp/lightweaver-usb-wifi-station.png', fullPage: true });
  await page.evaluate(() => { (window as any).__usbWifiBridge.allowed = true; });
  await page.getByRole('button', { name: 'Open the card at 192.168.18.70', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__usbWifiBridge.acked)).toBe(true);
  await expect.poll(() => page.evaluate(async () => {
    const link = await import('/src/lib/cardLink.js');
    const state = link.getCardLinkState();
    return { verified: state.handoffStationVerified, cardId: state.card?.id, host: state.host, bootId: state.validatedBootId };
  })).toEqual({ verified: true, cardId: CARD_ID, host: '192.168.18.70', bootId: 'usb-wifi-boot-1' });
  await expect(page.getByRole('button', { name: 'Restore saved project', exact: true })).toBeEnabled();
  expect(await page.evaluate(() => (window as any).__usbWifiBridge.opens)).toEqual(['192.168.18.70']);
  expect(await page.evaluate(() => (window as any).__usbWifiBridge.types.filter((type: string) => type === 'wifi-handoff-ack').length)).toBe(1);
  await page.screenshot({ path: '/tmp/lightweaver-usb-wifi-verified.png', fullPage: true });
});

test('Step 3 after a fresh USB inspection does not auto-open a saved station route without runtime proof', async ({ page, request }) => {
  await openFreshInstaller(page, request);
  await fillWifi(page);
  await install(page);
  await expect(page.locator('[data-post-flash="station"]')).toContainText('192.168.18.70');

  await page.getByRole('button', { name: 'Install safely', exact: true }).click();
  await page.getByRole('button', { name: 'Find connected card', exact: true }).click();
  await expect(page.getByTestId('install-card-identity')).toContainText(CARD_ID);
  await page.evaluate(() => {
    sessionStorage.setItem('__LW_CAPTURE_WINDOW_ATTEMPTS__', '1');
    (window as any).__usbWifiBridge.captureAttempts = true;
    (window as any).__usbWifiBridge.attempts.length = 0;
  });
  await page.getByRole('button', { name: 'Set up card', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Set up card' })).toBeVisible();
  // The old flow remembers a station address, but this USB read identified
  // hardware only. The card might now be on a different boot/setup AP.
  await page.waitForTimeout(2500);
  expect(await page.evaluate(() => (window as any).__usbWifiBridge.attempts)).toEqual([]);
  await page.goto(`${STUDIO_ORIGIN}/#screen=studio`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Set up card' })).toHaveCount(0);
  await page.goto(`${STUDIO_ORIGIN}/#screen=flash&mode=install`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Set up card' })).toBeVisible();
  await page.waitForTimeout(2500);
  expect(await page.evaluate(() => (window as any).__usbWifiBridge.attempts)).toEqual([]);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Set up card' })).toBeVisible();
  expect(await page.evaluate(async () => {
    const commissioning = await import('/src/lib/cardCommissioningFlow.js');
    const flow = commissioning.readCardCommissioning();
    return { stage: flow?.stage, networkState: flow?.networkState, stationHost: flow?.stationHost };
  })).toEqual({ stage: 'set-up-card', networkState: 'station-detected', stationHost: '192.168.18.70' });
  await page.waitForTimeout(2500);
  expect(await page.evaluate(() => (window as any).__usbWifiBridge.attempts)).toEqual([]);
});

test('network scan selects a card-observed SSID and fallback opens the card Wi-Fi page without provisioning', async ({ page, request }) => {
  await openFreshInstaller(page, request);
  await install(page);
  await expect(page.getByTestId('usb-wifi-status')).toContainText('Exact card and firmware verified');
  await page.getByRole('button', { name: 'Scan nearby networks', exact: true }).click();
  await page.getByLabel('Nearby Wi-Fi networks').selectOption('0');
  await expect(page.getByTestId('usb-wifi-ssid')).toHaveValue('Gallery scanned network');
  await page.evaluate(() => { (window as any).__usbWifiBridge.allowed = true; });
  await page.getByRole('button', { name: 'Use card setup page instead', exact: true }).click();
  const opened = await page.evaluate(() => (window as any).__usbWifiBridge.openUrls as string[]);
  expect(opened).toHaveLength(1);
  expect(opened[0]).toContain('http://192.168.4.1/?wifiSetup=1');
  expect(opened[0]).not.toContain('bridgeUtility=1');
  await expect(page.getByTestId('usb-wifi-setup')).toBeVisible();
  await expect(page.getByTestId('usb-wifi-ssid')).toHaveValue('Gallery scanned network');
  await expect(page.locator('[data-post-flash="inconclusive"]')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__usbWifiFixture.closes)).toBe(0);
  expect((await serialCommands(page)).filter((value: any) => value.command === 'provision')).toEqual([]);
});

test('a swapped card status cannot turn an accepted USB credential write into a completed setup', async ({ page, request }) => {
  await openFreshInstaller(page, request, 'wrong-status-card');
  await fillWifi(page);
  await install(page);
  await expect(page.getByTestId('usb-wifi-status')).toContainText('different card or firmware build');
  expect((await serialCommands(page)).filter((value: any) => value.command === 'provision')).toHaveLength(1);
  await expect(page.locator('[data-post-flash="station"]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Restore saved project', exact: true })).toHaveCount(0);
});

test('reload after a lost USB provision reply resumes the same card attempt without another credential write', async ({ page, request }) => {
  await openFreshInstaller(page, request, 'lost-response');
  await fillWifi(page);
  await install(page);
  await expect.poll(async () => (await serialCommands(page)).filter((value: any) => value.command === 'provision').length).toBe(1);
  const before = await serialCommands(page);
  expect(before.filter((value: any) => value.command === 'provision')).toHaveLength(1);
  await page.reload({ waitUntil: 'domcontentloaded' });
  const recovery = page.getByTestId('interrupted-usb-recovery');
  await expect(recovery).toBeVisible({ timeout: 5000 });
  await expect(recovery.getByRole('button', { name: 'Resume with USB' })).toBeVisible();
  await expect(recovery.getByRole('button', { name: 'Reconnect over Wi-Fi' })).toBeVisible();
  await expect(recovery.locator('button.btn.primary')).toHaveCount(1);
  await page.setViewportSize({ width: 1440, height: 900 });
  await recovery.scrollIntoViewIfNeeded();
  await page.screenshot({ path: '/tmp/lightweaver-interrupted-usb-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await recovery.scrollIntoViewIfNeeded();
  await page.screenshot({ path: '/tmp/lightweaver-interrupted-usb-narrow.png', fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  await recovery.getByRole('button', { name: 'Resume with USB' }).click();
  await expect(page.locator('[data-post-flash="station"]')).toContainText('192.168.18.70');
  expect((await serialCommands(page)).filter((value: any) => value.command === 'provision')).toHaveLength(0);
  const persisted = await page.evaluate(() => JSON.stringify({ ...localStorage }));
  expect(persisted).not.toContain(SSID);
  expect(persisted).not.toContain(PASSWORD);
});

test('interrupted setup lets the owner deliberately reformat a card running the current firmware', async ({ page, request }) => {
  await openFreshInstaller(page, request, 'lost-response', { currentInstalled: true, skipFind: true });
  await expect(page.getByRole('button', { name: 'Factory reset and reinstall' })).toBeVisible();
  await page.getByRole('button', { name: 'Find connected card' }).click();
  await fillWifi(page);
  await page.getByRole('button', { name: 'Join Wi-Fi over USB' }).click();
  await expect.poll(async () => (await serialCommands(page)).map((command: any) => command.command)).toContain('provision');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Factory reset and reinstall' }).click();
  await page.getByRole('button', { name: 'Find connected card' }).click();
  await expect(page.getByTestId('install-card-identity')).toContainText(CARD_ID);
  await expect(page.getByRole('button', { name: 'Erase card and install Lightweaver' })).toBeDisabled();
  expect(await page.evaluate(() => (window as any).__usbWifiFixture.flashWrites)).toEqual([]);
  await page.evaluate(() => { (window as any).__usbWifiFixture.outcome = 'connected'; });
  await install(page);
  await expect(page.getByRole('button', { name: 'Join Wi-Fi over USB' })).toBeVisible();
  expect(await page.evaluate(() => (window as any).__usbWifiFixture.flashWrites)).toEqual([{ eraseAll: true, addresses: [0] }]);
});

test('interrupted reformat explains failed USB verification and reconnects over Wi-Fi without a password', async ({ page, request }) => {
  await openFreshInstaller(page, request, 'wrong-card', {
    lanReplyMs: timingProfile('real').replyMs['GET /api/status'],
  });
  await install(page);
  await expect(page.getByTestId('usb-wifi-status')).toContainText('different card or firmware build');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Resume with USB' }).click();

  await expect(page.getByRole('heading', { name: 'Could not verify the card over USB' })).toBeVisible();
  await expect(page.getByTestId('usb-wifi-status')).toContainText('different card or firmware build');
  await expect(page.getByTestId('usb-wifi-password')).toHaveCount(0);
  await expect(page.getByText(/connect this computer to the same Wi-Fi/i)).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.evaluate(() => {
    (window as any).__usbWifiFixture.outcome = 'already-configured';
    (window as any).__usbWifiBridge.allowed = true;
  });
  await page.getByRole('button', { name: 'Reconnect over Wi-Fi' }).click();
  await expect(page.getByRole('heading', { name: 'Set up card', exact: true })).toBeVisible();
  await expect(page.getByText('Join the card’s Wi-Fi.')).toHaveCount(0);
  expect(await page.evaluate(async () => {
    const { readCardCommissioning } = await import('/src/lib/cardCommissioningFlow.js');
    return readCardCommissioning()?.stationHost;
  })).toBe('192.168.18.70');
  expect((await serialCommands(page)).map((command: any) => command.command)).toEqual(['hello']);
  expect(await page.evaluate(() => (window as any).__usbWifiFixture.flashWrites)).toEqual([]);
});

test('a settled Wi-Fi connection supersedes a saved USB attempt after an interrupted reformat', async ({ page, request }) => {
  await openFreshInstaller(page, request, 'lost-response');
  await fillWifi(page);
  await install(page);
  await expect.poll(async () => (await serialCommands(page)).map((command: any) => command.command)).toContain('provision');
  await page.evaluate(() => {
    sessionStorage.setItem('__LW_USB_WIFI_OUTCOME__', 'already-configured');
    sessionStorage.removeItem('__LW_USB_WIFI_FIXTURE_ATTEMPT__');
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Resume with USB' }).click();
  await expect(page.locator('[data-post-flash="station"]')).toContainText('192.168.18.70');
  await expect(page.getByTestId('usb-wifi-password')).toHaveCount(0);
  expect((await serialCommands(page)).map((command: any) => command.command)).toEqual(['hello']);
});

test('USB timeout reopens the exact card and reconciles the accepted attempt', async ({ page, request }) => {
  await openFreshInstaller(page, request, 'lost-response');
  await fillWifi(page);
  await install(page);
  await expect(page.getByTestId('usb-wifi-status')).toContainText('did not answer over USB');
  await page.getByRole('button', { name: 'Retry USB setup' }).click();
  await expect(page.locator('[data-post-flash="station"]')).toContainText('192.168.18.70');
  expect((await serialCommands(page)).filter((value: any) => value.command === 'provision')).toHaveLength(1);
});

test('interrupted USB resume serializes card selection and recovers after chooser cancellation', async ({ page, request }) => {
  await openFreshInstaller(page, request, 'lost-response');
  await fillWifi(page);
  await install(page);
  await expect.poll(async () => (await serialCommands(page)).filter((value: any) => value.command === 'provision').length).toBe(1);
  await page.reload({ waitUntil: 'domcontentloaded' });
  const resume = page.getByTestId('interrupted-usb-recovery').getByRole('button', { name: 'Resume with USB' });
  await expect(resume).toBeVisible();
  await page.evaluate(async () => {
    const serial = (navigator as any).serial;
    const port = (await serial.getPorts())[0];
    const state: any = { requests: 0, release: null, cancel: null };
    serial.getPorts = async () => [];
    serial.requestPort = () => {
      state.requests += 1;
      return new Promise((resolve, reject) => {
        state.release = () => resolve(port);
        state.cancel = () => reject(new DOMException('Selection cancelled', 'NotFoundError'));
      });
    };
    (window as any).__resumeChooser = state;
  });
  await resume.click();
  await expect.poll(() => page.evaluate(() => (window as any).__resumeChooser.requests)).toBe(1);
  await resume.evaluate(button => (button as HTMLButtonElement).click());
  await expect.poll(() => page.evaluate(() => (window as any).__resumeChooser.requests)).toBe(1);
  await expect(resume).toBeDisabled();
  await page.evaluate(() => (window as any).__resumeChooser.cancel());
  await expect(resume).toBeEnabled();
  await expect(page.locator('[data-post-flash="station"]')).toHaveCount(0);
  await resume.click();
  await expect.poll(() => page.evaluate(() => (window as any).__resumeChooser.requests)).toBe(2);
  await expect(resume).toBeDisabled();
  await page.evaluate(() => (window as any).__resumeChooser.release());
  await expect(page.locator('[data-post-flash="station"]')).toContainText('192.168.18.70');
  expect(await page.evaluate(() => (window as any).__resumeChooser.requests)).toBe(2);
  expect((await serialCommands(page)).filter((value: any) => value.command === 'provision')).toHaveLength(0);
});

test('USB Wi-Fi form stays usable on a narrow browser viewport', async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openFreshInstaller(page, request);
  await fillWifi(page);
  const form = page.getByTestId('usb-wifi-setup');
  await expect(form).toBeVisible();
  expect(await form.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  const input = await page.getByTestId('usb-wifi-password').boundingBox();
  expect(input!.height).toBeGreaterThanOrEqual(MIN_TAP);
  expect(input!.x + input!.width).toBeLessThanOrEqual(390);
  await form.screenshot({ path: '/tmp/lightweaver-usb-wifi-narrow.png' });
});

for (const resetFirst of [true, false]) {
  test(resetFirst ? 'HTTPS Studio proxy recovers a reset read without changing its response' : 'HTTPS Studio proxy preserves HTTP failure without retrying', async ({ page }) => {
    let requests = 0;
    const server = createServer((request, response) => {
      requests += 1;
      if (resetFirst && requests === 1) {
        request.socket.destroy();
        return;
      }
      response.writeHead(resetFirst ? 200 : 503, { 'content-type': 'text/plain' });
      response.end(resetFirst ? 'exact local response' : 'upstream unavailable');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test server address');
    try {
      await installHttpsStudio(page, `http://127.0.0.1:${address.port}`);
      const response = await page.goto(`${STUDIO_ORIGIN}/proxy-fixture`);
      expect(response?.status()).toBe(resetFirst ? 200 : 503);
      await expect(page.locator('body')).toHaveText(resetFirst ? 'exact local response' : 'upstream unavailable');
      expect(requests).toBe(resetFirst ? 2 : 1);
    } finally {
      await page.unrouteAll({ behavior: 'wait' });
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
}
