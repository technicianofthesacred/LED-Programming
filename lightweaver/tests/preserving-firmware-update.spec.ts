import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { createCardSimulator } from './harness/cardSimulator';
import { createPracticeCard } from './harness/practiceTiming';
import { cardState, type CardStateSpec } from './harness/cardStates';
import { createPracticeCard } from './harness/practiceTiming';
import { installFakeCardBridge, installHttpsStudio, installPracticeCardPopup, STUDIO_ORIGIN } from './harness/bridgeTransport';
import { testBaseURL } from './testPort.mjs';
import { findStrip, settleEndCheck, stopRunAt } from './ux/drivers';

const CARD_ID = 'lw-b0fe81f61b44';
const OLD_BUILD = '1'.repeat(40);
const TARGET_BUILD = '2'.repeat(40);
const HEAD = 'a'.repeat(64);
const FINGERPRINT = 'b'.repeat(64);

// The fixture controls the public signer readiness response. The dev server
// cannot sign real grants; production uses GET /api/firmware/update-grant.
async function openPreservingFixture(page: any, mode: 'wifi' | 'usb', outcome = 'progress', capabilityShape = 'current', { returnHash = '', grantProbe = 'ready' }: { returnHash?: string, grantProbe?: 'ready' | 'blocked' | 'service-unavailable' } = {}) {
  if (['reload-disconnected', 'in-place-disconnect'].includes(outcome)) {
    const exactRestartedStatus = {
      app: 'Lightweaver', provisioningContractVersion: 1,
      cardId: CARD_ID, bootId: 'boot-new', projectHead: HEAD, projectFingerprint: FINGERPRINT,
      projectId: 'recovered-project', projectRevision: 7,
      firmwareVersion: '1.2.0', buildId: TARGET_BUILD, buildNumber: 1300,
      runtimePhase: 'ready', knownGoodProject: true, commandReady: true,
      outputReady: true, playbackReady: true,
      // The recovery coordinator reads /api/update/status independently.
      // Keep the shell's status-only path nonterminal in this fixture.
      ...(outcome === 'reload-disconnected' ? { firmwareUpdate: { phase: 'pending-reboot' } } : {}),
    };
    await page.route('http://lightweaver.local/api/status', route => route.fulfill({ json: exactRestartedStatus }));
    await page.route('http://lightweaver.local/api/update/status', route => route.fulfill({ json: { phase: 'idle' } }));
  }
  await page.addInitScript(({ mode, outcome, capabilityShape, cardId, oldBuild, targetBuild, head, fingerprint, returnHash, grantProbe }) => {
    const restoreInterruptedTransfer = ['silent-transfer', 'lost-commit-reply'].includes(outcome)
      && sessionStorage.getItem('lw_firmware_update_session_v1');
    if (!restoreInterruptedTransfer) {
      localStorage.clear();
      sessionStorage.clear();
    }
    (window as any).__LW_GRANT_PROBE_RESULT_FOR_TEST__ = grantProbe === 'blocked'
      ? { state: 'unavailable', reason: 'no-grant-service' }
      : grantProbe === 'service-unavailable'
        ? { state: 'unavailable', reason: 'http-503' }
        : { state: 'ready', reason: '' };
    // Stands in for whatever real surface (footer chip, Connection Center,
    // Setup) took the owner into this update: those callers call
    // rememberCardReturnIntent before routing here, and this fixture models
    // that already having happened for the working screen under test.
    if (returnHash) {
      sessionStorage.setItem('lw_card_return_intent_v1', JSON.stringify({ hash: returnHash, cardId }));
    }
    const inFlightTransfer = outcome === 'silent-transfer';
    const imageBytes = inFlightTransfer ? new Uint8Array(120_000) : new Uint8Array([0xe9, 1, 2]);
    const recovering = outcome === 'reload-valid' || outcome === 'reload-valid-blank';
    const blankRecovery = outcome === 'reload-valid-blank';
    const disconnectedRecovery = outcome === 'reload-disconnected';
    const legacyTransfer = ['legacy-full-ack', 'legacy-mismatched-ticket'].includes(outcome);
    (window as any).__LW_PRESERVING_UPDATE_FIXTURE__ = {
      ...(disconnectedRecovery ? {} : {
      ...(mode === 'usb' ? { mode } : {}),
      card: { id: cardId, cardId, firmwareVersion: recovering ? '1.2.0' : '1.1.1', buildId: recovering ? targetBuild : oldBuild, buildNumber: recovering ? 1300 : 1198 },
      readiness: {
        cardId, bootId: recovering ? 'boot-new' : 'boot-old', projectHead: blankRecovery ? '' : head, projectFingerprint: blankRecovery ? '' : fingerprint,
        firmwareVersion: recovering ? '1.2.0' : '1.1.1', buildId: recovering ? targetBuild : oldBuild,
        firmwareUpdate: { phase: recovering ? 'valid' : 'idle', rollbackReason: '' },
        ...(blankRecovery ? { app: 'Lightweaver', provisioningContractVersion: 1, runtimePhase: 'factory', mode: 'factory-flash', source: 'defaults', knownGoodProject: false, commandReady: false, outputReady: false, playbackReady: false, projectId: '' } : {}),
        ...(outcome === 'blank-ready' ? { runtimePhase: 'factory', configValid: false, knownGoodProject: false, commandReady: false, playbackReady: false, firmwareUpdateReady: true, projectId: '', projectHead: '', projectFingerprint: '' } : {}),
        ...(capabilityShape === 'current'
          ? { capabilities: { firmwareUpdate: { version: 1, network: mode === 'wifi', softwareGrant: mode === 'wifi' } } }
          : capabilityShape === 'network-physical'
            ? { capabilities: { firmwareUpdate: { version: 1, network: mode === 'wifi' } } }
          : { firmwareUpdate: { version: 1, network: mode === 'wifi' } }),
      },
      }),
    };
    if (recovering || disconnectedRecovery || legacyTransfer) sessionStorage.setItem('lw_firmware_update_session_v1', JSON.stringify({
      version: 1, cardId, previousBootId: 'boot-old', expectedProjectHead: blankRecovery ? '' : head,
      expectedProjectFingerprint: blankRecovery ? '' : fingerprint, targetFirmwareVersion: '1.2.0',
      targetBuildId: targetBuild, targetBuildNumber: 1300,
      ticketSha256: (outcome === 'legacy-mismatched-ticket' ? '5' : '4').repeat(64),
      phase: legacyTransfer ? 'sending' : disconnectedRecovery ? 'valid' : 'restarting',
      acknowledgedBytes: imageBytes.byteLength,
    }));
    (window as any).__LW_LOAD_UPDATE_RELEASE_FOR_TEST__ = async () => ({
      manifest: { target: 'esp32-s3-n16r8', firmwareVersion: '1.2.0', buildId: targetBuild, buildNumber: 1300 },
      ticket: {
        schemaVersion: 1, target: 'esp32-s3-n16r8', firmwareVersion: '1.2.0', buildId: targetBuild, buildNumber: 1300,
        image: { size: imageBytes.byteLength, sha256: '0'.repeat(64) },
        partition: { layout: 'default_16MB.csv', tableSha256: '3'.repeat(64), app0Offset: 0x10000, app1Offset: 0x650000, slotSize: 0x640000 },
        compatibility: { minimumBootstrapBuild: 1198 }, preservation: { dataPartitionsIncluded: false },
      },
      ticketBytes: new Uint8Array([1]), ticketSha256: '4'.repeat(64), ticketSignature: new Uint8Array(64), imageBytes,
    });
    if (outcome === 'lost-commit-reply' && restoreInterruptedTransfer
      && JSON.parse(restoreInterruptedTransfer)?.phase === 'commit-pending') {
      (window as any).__LW_LOAD_UPDATE_RELEASE_FOR_TEST__ = async () => { throw new Error('Release temporarily unavailable'); };
    }
    (window as any).__LW_PRESERVING_RECONNECT_TIMEOUT_MS__ = ['reload-disconnected', 'lost-commit-reply', 'rollback', 'in-place-disconnect', 'legacy-full-ack'].includes(outcome) ? 800 : 75;
    (window as any).__LW_RUN_PRESERVING_USB_BOOTSTRAP_FOR_TEST__ = async ({ onProgress }: any) => {
      onProgress({ phase: 'updating', progress: 1 });
      onProgress({ phase: 'verifying', progress: 1 });
      if (outcome === 'usb-verifying') await new Promise(() => {});
      return { ok: true };
    };
    if (mode === 'usb') {
      // These update tests still use the real Find connected card transition:
      // the fake card must be explicitly inspected before the write CTA exists.
      (window as any).__LW_FIND_INSTALL_CARD_FOR_TEST__ = async () => ({
        connection: { loader: {}, transport: { device: {}, disconnect: async () => true } },
        hardware: { cardId, chipName: 'ESP32-S3', flashSize: '16MB', flashBytes: 16 * 1024 * 1024,
          source: 'usb-flash', firmwareVersion: '1.1.1', buildId: oldBuild, buildNumber: 1198 },
      });
    }
    (window as any).__LW_UPDATER_ARGUMENTS__ = [];
    if (inFlightTransfer) {
      (window as any).__LW_CREATE_FIRMWARE_UPDATER_FOR_TEST__ = options => {
        const createUpdater = async () => {
          const { createCardFirmwareUpdater } = await import('/src/lib/cardFirmwareUpdater.js');
          return createCardFirmwareUpdater({
            ...options,
            authority: {
              cardId, bootId: 'boot-old', ownerSessionId: 'fixture', operationGeneration: 1, projectHead: head,
              request: async (path, init) => {
                const response = await fetch('http://lightweaver.local' + path, {
                  ...init, headers: { ...init.headers, 'Content-Type': 'application/json' },
                  body: init.body ? JSON.stringify(init.body) : undefined,
                });
                return response.json();
              },
            },
          });
        };
        const updater = createUpdater();
        return Object.fromEntries(['preflight', 'begin', 'send', 'commit', 'readStatus']
          .map(method => [method, async () => (await updater)[method]()]));
      };
      return;
    }
    (window as any).__LW_CREATE_FIRMWARE_UPDATER_FOR_TEST__ = ({ onProgress, softwareGrant, physicalConfirmation }: any) => {
      (window as any).__LW_UPDATER_ARGUMENTS__.push({ softwareGrant, physicalConfirmation });
      const saveExactSession = (phase: string) => sessionStorage.setItem('lw_firmware_update_session_v1', JSON.stringify({
        version: 1, cardId, previousBootId: 'boot-old', expectedProjectHead: head,
        expectedProjectFingerprint: fingerprint, targetFirmwareVersion: '1.2.0',
        targetBuildId: targetBuild, targetBuildNumber: 1300, ticketSha256: '4'.repeat(64),
        phase, acknowledgedBytes: phase === 'preflight' ? 0 : 3,
      }));
      return ({
      preflight: async () => {
        if (outcome === 'http-400') throw Object.assign(new Error('owner binding is incomplete'), {
          status: 400, code: 'owner binding is incomplete',
        });
        saveExactSession('preflight');
        onProgress({ phase: 'preflight', acknowledgedBytes: 0, totalBytes: 3 });
      },
      begin: async () => {
        saveExactSession('sending');
        onProgress({ phase: 'sending', acknowledgedBytes: 0, totalBytes: 3 });
        if (outcome === 'pause-sending') await new Promise(() => {});
      },
      send: async () => { onProgress({ phase: 'sending', acknowledgedBytes: 3, totalBytes: 3 }); },
      commit: async () => {
        if (outcome === 'lost-commit-reply') {
          saveExactSession('commit-pending');
          const calls = Number(sessionStorage.getItem('fixture-wifi-commits') || 0);
          sessionStorage.setItem('fixture-wifi-commits', String(calls + 1));
          throw Object.assign(new Error('The card did not acknowledge the final request.'), {
            code: 'wifi-commit-verification-unknown',
          });
        }
        saveExactSession('restarting');
        if (outcome === 'in-place-disconnect') (window as any).__LW_PRESERVING_UPDATE_FIXTURE__ = null;
        onProgress({ phase: 'restarting', acknowledgedBytes: 3, totalBytes: 3 });
      },
      });
    };
  }, { mode, outcome, capabilityShape, cardId: CARD_ID, oldBuild: OLD_BUILD, targetBuild: TARGET_BUILD, head: HEAD, fingerprint: FINGERPRINT, returnHash, grantProbe });
  await page.goto('/#screen=card&section=install', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', {
    name: capabilityShape === 'legacy' ? 'Install Lightweaver' : 'Update Lightweaver',
  })).toBeVisible({ timeout: 15_000 });
}

async function openPreservingUsbWifiFixture(page: any, { eligible = true, wrongCard = false, wrongBuild = false,
  staleBoot = false, noHello = false, wrongRomCard = false, savedAttempt = false, savedUpdate = true,
  savedPhase = 'restarting', bootstrapFailure = false, emptyPriorBoot = false, missedHelloReplies = 0, failedJoinStage = '', rebootOnReopen = false,
  scanBusyReplies = 0, scanAlwaysBusy = false, scanDeadlineMs = 0, httpsStudio = false, reconnectTimeoutMs = 75, romReleaseFails = false, authorizedPort = false, ch340 = false }: { eligible?: boolean, wrongCard?: boolean, wrongBuild?: boolean,
  staleBoot?: boolean, noHello?: boolean, wrongRomCard?: boolean, savedAttempt?: boolean,
  savedUpdate?: boolean, savedPhase?: string, bootstrapFailure?: boolean, emptyPriorBoot?: boolean, missedHelloReplies?: number, failedJoinStage?: string, rebootOnReopen?: boolean,
  scanBusyReplies?: number, scanAlwaysBusy?: boolean, scanDeadlineMs?: number, httpsStudio?: boolean, reconnectTimeoutMs?: number, romReleaseFails?: boolean, authorizedPort?: boolean, ch340?: boolean } = {}) {
  if (httpsStudio) await installHttpsStudio(page, testBaseURL);
  await page.addInitScript(({ cardId, oldBuild, targetBuild, eligible, wrongCard, wrongBuild, staleBoot, noHello, wrongRomCard, savedAttempt, savedUpdate, savedPhase, bootstrapFailure, emptyPriorBoot, missedHelloReplies, failedJoinStage, rebootOnReopen, scanBusyReplies, scanAlwaysBusy, scanDeadlineMs, reconnectTimeoutMs, romReleaseFails, authorizedPort, ch340 }) => {
    (window as any).__LW_PRESERVING_RECONNECT_TIMEOUT_MS__ = reconnectTimeoutMs;
    if (scanDeadlineMs) (window as any).__LW_USB_WIFI_SCAN_DEADLINE_MS_FOR_TEST__ = scanDeadlineMs;
    if (!sessionStorage.getItem('__LW_PRESERVING_USB_WIFI_FIXTURE__')) {
      localStorage.clear();
      sessionStorage.clear();
      sessionStorage.setItem('__LW_PRESERVING_USB_WIFI_FIXTURE__', '1');
      if (savedUpdate) sessionStorage.setItem('lw_firmware_update_session_v1', JSON.stringify({
        version: 1, mode: 'usb', cardId, previousBootId: emptyPriorBoot ? '' : 'boot-old', expectedProjectHead: '',
        expectedProjectFingerprint: '', targetFirmwareVersion: '1.2.0', targetBuildId: targetBuild,
        targetBuildNumber: 1300, ticketSha256: '4'.repeat(64), phase: savedPhase, acknowledgedBytes: 3,
        ...(savedAttempt ? { usbWifiAttempt: { id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', bootId: 'boot-new', generation: null } } : {}),
      }));
    }
    (window as any).__LW_PRESERVING_UPDATE_FIXTURE__ = {
      mode: 'usb', card: { id: cardId, cardId, firmwareVersion: '1.1.1', buildId: oldBuild, buildNumber: 1198,
        source: 'usb-flash', chipName: 'ESP32-S3', flashBytes: 16 * 1024 * 1024 },
      readiness: { cardId, bootId: 'boot-old', firmwareVersion: '1.1.1', buildId: oldBuild,
        runtimePhase: 'factory', configValid: false, knownGoodProject: false, commandReady: false,
        outputReady: false, firmwareUpdateReady: true,
        capabilities: { firmwareUpdate: { version: 1, network: false, softwareGrant: false } } },
    };
    (window as any).__LW_LOAD_UPDATE_RELEASE_FOR_TEST__ = async () => ({
      manifest: { target: 'esp32-s3-n16r8', firmwareVersion: '1.2.0', buildId: targetBuild, buildNumber: 1300 },
      ticket: { schemaVersion: 1, target: 'esp32-s3-n16r8', firmwareVersion: '1.2.0', buildId: targetBuild, buildNumber: 1300,
        image: { size: 3, sha256: '0'.repeat(64) },
        partition: { layout: 'default_16MB.csv', tableSha256: '3'.repeat(64), app0Offset: 0x10000, app1Offset: 0x650000, slotSize: 0x640000 },
        compatibility: { minimumBootstrapBuild: 1198 }, preservation: { dataPartitionsIncluded: false } },
      ticketBytes: new Uint8Array([1]), ticketSha256: '4'.repeat(64), ticketSignature: new Uint8Array(64), imageBytes: new Uint8Array([0xe9, 1, 2]),
    });
    (window as any).__LW_RUN_PRESERVING_USB_BOOTSTRAP_FOR_TEST__ = async ({ onProgress }: any) => {
      state.bootstrapRuns += 1;
      if (bootstrapFailure) {
        onProgress({ phase: 'updating', progress: 1 });
        throw Object.assign(new Error('Invalid head packet 0x45'), { code: 'usb-update-verification-unknown' });
      }
      return { ok: true };
    };
    const state = { opens: 0, closes: 0, requests: [] as any[], provisions: 0, bootstrapRuns: 0, romConnects: 0, samePortConnections: [] as boolean[], resets: 0, portRequests: 0, hellos: 0, scanBusyReplies };
    (window as any).__preservingUsbWifi = state;
    let appReady = !['sending', 'verification-unknown'].includes(savedPhase);
    let controller: ReadableStreamDefaultController<Uint8Array>;
    let requestBuffer = '';
    let requestDecoder = new TextDecoder();
    const initial = JSON.parse(sessionStorage.getItem('lw_firmware_update_session_v1') || 'null')?.usbWifiAttempt;
    let attemptId = initial?.id || '';
    let generation = attemptId ? 1 : 0;
    let bootId = 'boot-new';
    const port: any = {
      readable: null, writable: null,
      open: async () => {
        if (!appReady) throw new Error('Card is still in ROM loader');
        if (rebootOnReopen && state.opens > 0) { bootId = 'boot-reopened'; attemptId = ''; generation = 0; }
        state.opens += 1;
        requestBuffer = '';
        requestDecoder = new TextDecoder();
        port.readable = new ReadableStream({ start(value) { controller = value; } });
        port.writable = new WritableStream({ write(bytes) {
          requestBuffer += requestDecoder.decode(bytes, { stream: true });
          const newline = requestBuffer.indexOf('\n');
          if (newline < 0) return;
          const request = JSON.parse(requestBuffer.slice(0, newline));
          requestBuffer = requestBuffer.slice(newline + 1);
          state.requests.push(request);
          if (request.command === 'hello') state.hellos += 1;
          if (request.command === 'hello' && state.hellos <= missedHelloReplies) return;
          if (noHello && request.command === 'hello') return;
          if (request.command === 'provision') { state.provisions += 1; attemptId = request.id; generation += 1; }
          const scanBusy = request.command === 'scan' && (scanAlwaysBusy || state.scanBusyReplies > 0);
          if (scanBusy && !scanAlwaysBusy) state.scanBusyReplies -= 1;
          const reply = {
            protocol: 'lightweaver-usb-wifi', version: 1, id: request.id, command: request.command,
            ok: !scanBusy, ...(scanBusy ? { error: 'busy' } : {}), cardId: wrongCard ? 'lw-112233445566' : cardId,
            bootId: staleBoot ? 'boot-old' : bootId, firmwareVersion: '1.2.0',
            buildId: wrongBuild ? oldBuild : targetBuild, buildNumber: 1300,
            usbWifiProvisioning: true, freshInstallEligible: eligible, attemptId,
            wifi: { transition: attemptId ? 'handoff-ready' : 'setup-ap', stationIp: attemptId && !failedJoinStage ? '192.168.18.70' : '',
              handoffGeneration: generation, joinFailed: Boolean(failedJoinStage && request.command === 'status'),
              ...(failedJoinStage && request.command === 'status' ? { failureReason: 'connection_failed', failureStage: failedJoinStage,
                driverReason: 0, lastError: 'router did not assign an IP address' } : {}) },
            ...(request.command === 'scan' ? { scanning: false, networks: [{ ssid: 'Gallery network', secure: true, rssi: -43 }] } : {}),
          };
          controller.enqueue(new TextEncoder().encode(`${JSON.stringify(reply)}\n`));
        } });
      },
      close: async () => { state.closes += 1; },
      getInfo: () => ch340 ? { usbVendorId: 0x1a86, usbProductId: 0x7523 }
        : { usbVendorId: 0x303a, usbProductId: 0x1001 },
      connected: true,
    };
    (window as any).__preservingUsbPort = port;
    Object.defineProperty(navigator, 'serial', { configurable: true, value: {
      ...(authorizedPort ? { getPorts: async () => [port] } : {}),
      requestPort: async () => { state.portRequests += 1; return port; },
    } });
    (window as any).__LW_CONNECT_ESP_FOR_TEST__ = async ({ port: suppliedPort }: any = {}) => {
      state.romConnects += 1;
      state.samePortConnections.push(suppliedPort === port);
      return {
        loader: {
          chip: { CHIP_NAME: 'ESP32-S3', readMac: async () => wrongRomCard ? '11:22:33:44:55:66' : '44:1b:f6:81:fe:b0' },
          detectFlashSize: async () => '16MB',
          writeReg: async () => { state.resets += 1; },
        },
        transport: { device: suppliedPort || port, setDTR: async () => {}, disconnect: async () => {
          if (romReleaseFails) throw new Error('mock ROM release failure');
          appReady = true;
        } },
        chip: 'ESP32-S3',
      };
    };
    (window as any).__LW_FIND_INSTALL_CARD_FOR_TEST__ = async () => ({
      connection: { loader: {}, transport: { device: port, disconnect: async () => true } },
      hardware: { cardId, chipName: 'ESP32-S3', flashSize: '16MB', flashBytes: 16 * 1024 * 1024,
        source: 'usb-flash', firmwareVersion: '1.1.1', buildId: oldBuild, buildNumber: 1198 },
    });
  }, { cardId: CARD_ID, oldBuild: OLD_BUILD, targetBuild: TARGET_BUILD, eligible, wrongCard, wrongBuild,
    staleBoot, noHello, wrongRomCard, savedAttempt, savedUpdate, savedPhase, bootstrapFailure, emptyPriorBoot, missedHelloReplies, failedJoinStage, rebootOnReopen,
    scanBusyReplies, scanAlwaysBusy, scanDeadlineMs, reconnectTimeoutMs, romReleaseFails, authorizedPort, ch340 });
  await page.goto(`${httpsStudio ? STUDIO_ORIGIN : ''}/#screen=card&section=install`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('preserving-update-panel')).toBeVisible({ timeout: 15_000 });
}

test('[preserving-usb-wifi] a verified preserving USB write continues through fresh exact-card Wi-Fi setup', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openPreservingUsbWifiFixture(page, { savedUpdate: false, httpsStudio: true });
  await page.getByRole('button', { name: 'Find connected card' }).click();
  const panel = page.getByTestId('preserving-update-panel');
  await panel.getByRole('button', { name: 'Update once over USB' }).click();
  await panel.getByRole('checkbox', { name: /selected USB card.*lw-b0fe81f61b44/i }).check();
  await panel.getByRole('button', { name: 'Start preserving update' }).click();
  const form = page.getByTestId('usb-wifi-setup');
  await expect(form.getByTestId('usb-wifi-status')).toContainText('Exact card and firmware verified');
  await form.scrollIntoViewIfNeeded();
  await page.screenshot({ path: '/tmp/lightweaver-preserving-usb-wifi-narrow.png', fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  await form.getByTestId('usb-wifi-ssid').fill('Gallery network');
  await form.getByTestId('usb-wifi-password').fill('gallerypass123');
  await page.evaluate(() => {
    (window as any).__stationOpenAttempts = [];
    window.open = ((url?: string | URL) => {
      (window as any).__stationOpenAttempts.push(String(url || ''));
      return null;
    }) as typeof window.open;
  });
  await form.getByRole('button', { name: 'Join Wi-Fi over USB' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__preservingUsbWifi.provisions)).toBe(1);
  await expect(page.getByTestId('usb-wifi-setup')).toHaveCount(0);
  await expect(panel.getByRole('button', { name: 'Open card at 192.168.18.70' })).toBeVisible();
  expect(await page.evaluate(() => (window as any).__stationOpenAttempts)).toEqual([]);
  await panel.getByRole('button', { name: 'Open card at 192.168.18.70' }).click();
  expect((await page.evaluate(() => (window as any).__stationOpenAttempts as string[])).filter(url => url.startsWith('http://')))
    .toEqual([expect.stringContaining('http://192.168.18.70/')]);
  await expect(panel.getByRole('button', { name: 'Open card at 192.168.18.70' })).toBeVisible();
  await page.screenshot({ path: '/tmp/setup-flow-gaps-usb-station-retry.png', fullPage: true });
  await page.evaluate(() => {
    window.open = ((url?: string | URL) => {
      (window as any).__stationOpenAttempts.push(String(url || ''));
      return { closed: false, focus() {}, postMessage() {}, location: { href: String(url || '') } } as unknown as Window;
    }) as typeof window.open;
  });
  await panel.getByRole('button', { name: 'Open card at 192.168.18.70' }).click();
  await expect.poll(() => page.evaluate(async () => (await import('/src/lib/cardLink.js')).getCardLinkState().host)).toBe('192.168.18.70');
  expect((await page.evaluate(() => (window as any).__stationOpenAttempts as string[])).filter(url => url.startsWith('http://')))
    .toHaveLength(2);
  expect(await page.evaluate(async () => (await import('/src/lib/cardCommissioningFlow.js')).readCardCommissioning())).toBeNull();
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain('gallerypass123');
});

test('[preserving-usb-wifi-copy] one Wi-Fi heading keeps help available without repeating the firmware step', async ({ page }) => {
  await openPreservingUsbWifiFixture(page);
  await page.getByTestId('preserving-usb-wifi-resume').click();
  const form = page.getByTestId('usb-wifi-setup');
  await expect(form).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Connect to Wi-Fi', exact: true })).toHaveCount(1);
  await expect(form.locator('h2')).toHaveCount(0);
  await expect(page.getByText('Firmware updated', { exact: true })).toBeVisible();
  const details = form.locator('.usb-wifi-help').first();
  await expect(details).not.toHaveAttribute('open');
  await expect(details.getByText(/32 bytes/)).toBeHidden();
  await details.locator('summary').click();
  await expect(details.getByText(/32 bytes/)).toBeVisible();
  await expect(form.getByLabel('Wi-Fi network name')).toBeVisible();
  await expect(form.getByLabel('Wi-Fi password', { exact: true })).toBeVisible();
  await expect(form.getByRole('button', { name: 'Show Wi-Fi password' })).toBeVisible();
  await expect(form.getByRole('checkbox', { name: /open network/ })).toBeVisible();
  await expect(form.getByRole('button', { name: 'Scan nearby networks' })).toBeVisible();
  await expect(form.getByRole('button', { name: 'Use card setup page instead' })).toBeVisible();
  await page.screenshot({ path: '/tmp/lightweaver-preserving-wifi-copy-2107.png', fullPage: true });
});

test('[preserving-usb-wifi-fallback] card-page choice opens Wi-Fi setup and keeps USB resume available', async ({ page }) => {
  await openPreservingUsbWifiFixture(page);
  await page.getByTestId('preserving-usb-wifi-resume').click();
  await expect(page.getByTestId('usb-wifi-setup')).toBeVisible();
  await page.getByLabel('Wi-Fi network name').fill('Gallery network');
  await page.evaluate(() => {
    (window as any).__wifiPageOpens = [];
    window.open = ((url?: string | URL) => {
      (window as any).__wifiPageOpens.push(String(url || ''));
      return { closed: false, focus() {}, postMessage() {}, location: { href: String(url || '') } } as unknown as Window;
    }) as typeof window.open;
  });

  await page.getByRole('button', { name: 'Use card setup page instead', exact: true }).click();

  const opened = await page.evaluate(() => (window as any).__wifiPageOpens as string[]);
  expect(opened).toHaveLength(1);
  expect(opened[0]).toContain('http://192.168.4.1/?wifiSetup=1');
  expect(opened[0]).not.toContain('bridgeUtility=1');
  await expect(page.getByTestId('usb-wifi-setup')).toBeVisible();
  await expect(page.getByLabel('Wi-Fi network name')).toHaveValue('Gallery network');
  await expect(page.getByRole('button', { name: 'Reconnect USB setup', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Update Lightweaver' })).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__preservingUsbWifi.closes)).toBe(0);
  expect(await page.evaluate(() => (window as any).__preservingUsbWifi.provisions)).toBe(0);
});

test('[preserving-usb-wifi-scan] busy scan retries the same session and returns nearby networks', async ({ page }) => {
  await openPreservingUsbWifiFixture(page, { scanBusyReplies: 2 });
  await page.getByTestId('preserving-usb-wifi-resume').click();
  const form = page.getByTestId('usb-wifi-setup');
  await form.getByRole('button', { name: 'Scan nearby networks' }).click();
  await expect(form.getByRole('combobox', { name: 'Nearby Wi-Fi networks' })).toContainText('Gallery network');
  await expect(form.getByTestId('usb-wifi-status')).toContainText('Choose a network below');
  const state = await page.evaluate(() => (window as any).__preservingUsbWifi);
  const scans = state.requests.filter((request: any) => request.command === 'scan');
  expect(scans).toHaveLength(3);
  expect(scans.every((request: any) => request.refresh === true)).toBe(true);
  expect(state.opens).toBe(1);
  expect(state.provisions).toBe(0);
});

test('[preserving-usb-wifi-scan] persistent busy ends with a retry action and sends no credentials', async ({ page }) => {
  await openPreservingUsbWifiFixture(page, { scanAlwaysBusy: true, scanDeadlineMs: 1400 });
  await page.getByTestId('preserving-usb-wifi-resume').click();
  const form = page.getByTestId('usb-wifi-setup');
  await form.getByRole('button', { name: 'Scan nearby networks' }).click();
  await expect(form.getByTestId('usb-wifi-status')).toContainText('Card is busy. Try scanning again');
  await expect(form.getByRole('button', { name: 'Scan nearby networks' })).toBeEnabled();
  const state = await page.evaluate(() => (window as any).__preservingUsbWifi);
  const scans = state.requests.filter((request: any) => request.command === 'scan');
  expect(scans.length).toBeGreaterThan(1);
  expect(scans.every((request: any) => request.refresh === true)).toBe(true);
  expect(state.provisions).toBe(0);
});

test('[preserving-usb-wifi] a configured card is not offered USB Wi-Fi mutation after update', async ({ page }) => {
  await openPreservingUsbWifiFixture(page, { eligible: false });
  await page.getByTestId('preserving-usb-wifi-resume').click();
  await expect(page.getByTestId('preserving-update-panel')).toContainText('already has Wi-Fi or a project');
  await expect(page.getByTestId('usb-wifi-setup')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__preservingUsbWifi.requests.map((request: any) => request.command))).toEqual(['hello']);
});

test('[preserving-usb-wifi] reuses the one previously authorized USB port without another chooser', async ({ page }) => {
  await openPreservingUsbWifiFixture(page, { eligible: false, authorizedPort: true });
  await page.getByTestId('preserving-usb-wifi-resume').click();
  await expect(page.getByTestId('preserving-update-panel')).toContainText('already has Wi-Fi or a project');
  expect(await page.evaluate(() => (window as any).__preservingUsbWifi.portRequests)).toBe(0);
  expect(await page.evaluate(() => (window as any).__preservingUsbWifi.hellos)).toBe(1);
});

test('[preserving-usb-wifi] a different card cannot resume the saved update over USB', async ({ page }) => {
  await openPreservingUsbWifiFixture(page, { wrongCard: true, reconnectTimeoutMs: 500 });
  await page.getByTestId('preserving-usb-wifi-resume').click();
  await expect(page.getByTestId('preserving-update-panel').getByRole('alert')).toContainText('different card or firmware build');
  // The passive LAN recovery deadline must not replace the explicit USB
  // mismatch a moment later under a slower browser or full-suite load.
  await page.waitForTimeout(650);
  await expect(page.getByTestId('preserving-update-panel').getByRole('alert')).toContainText('different card or firmware build');
  await page.screenshot({ path: '/tmp/setup-flow-gaps-wrong-usb-card.png', fullPage: true });
  await expect(page.getByTestId('usb-wifi-setup')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__preservingUsbWifi.provisions)).toBe(0);
});

test('[preserving-usb-wifi] reload resumes the saved exact attempt without resending credentials', async ({ page }) => {
  // The card can mark Wi-Fi proven before Studio gets the provision reply.
  // A read-only status reconciliation must still work when new writes are no
  // longer eligible.
  await openPreservingUsbWifiFixture(page, { savedAttempt: true, eligible: false });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByTestId('preserving-usb-wifi-resume').click();
  await expect.poll(() => page.evaluate(() => (window as any).__preservingUsbWifi.requests.map((request: any) => request.command)))
    .toEqual(['hello', 'status']);
  expect(await page.evaluate(() => (window as any).__preservingUsbWifi.provisions)).toBe(0);
  expect(await page.evaluate(async () => (await import('/src/lib/cardCommissioningFlow.js')).readCardCommissioning())).toBeNull();
});

test('[preserving-usb-wifi] a failed saved attempt shows safe card diagnostics without resending credentials', async ({ page }) => {
  await openPreservingUsbWifiFixture(page, { savedAttempt: true, failedJoinStage: 'ip' });
  await page.getByTestId('preserving-usb-wifi-resume').click();
  const form = page.getByTestId('usb-wifi-setup');
  await expect(form.getByTestId('usb-wifi-status')).toHaveText('The card could not complete the connection. It did not report a specific cause.');
  const details = form.getByTestId('usb-wifi-failure-details');
  await expect(details).toBeVisible();
  await details.locator('summary').click();
  await expect(details).toContainText('Stage: ip');
  await expect(details).toContainText('Driver reason: 0');
  await expect(details).toContainText('Card note: router did not assign an IP address');
  expect(await page.evaluate(() => (window as any).__preservingUsbWifi.provisions)).toBe(0);
});

test('[preserving-usb-wifi] same-form attempt check keeps the live USB session and failure details', async ({ page }) => {
  await openPreservingUsbWifiFixture(page, { failedJoinStage: 'association', rebootOnReopen: true });
  await page.getByTestId('preserving-usb-wifi-resume').click();
  const form = page.getByTestId('usb-wifi-setup');
  await expect(form.getByTestId('usb-wifi-status')).toContainText('Exact card and firmware verified');
  await form.getByTestId('usb-wifi-ssid').fill('Gallery network');
  await form.getByTestId('usb-wifi-password').fill('gallerypass123');
  await form.getByRole('button', { name: 'Join Wi-Fi over USB' }).click();
  await expect(form.getByTestId('usb-wifi-failure-details')).toBeVisible();
  const before = await page.evaluate(() => ({
    opens: (window as any).__preservingUsbWifi.opens,
    closes: (window as any).__preservingUsbWifi.closes,
    provisions: (window as any).__preservingUsbWifi.provisions,
  }));
  await form.getByRole('button', { name: /^(Reconnect USB setup|Check current attempt)$/ }).click();
  await expect(form.getByTestId('usb-wifi-failure-details')).toBeVisible();
  await expect(form.getByTestId('usb-wifi-status')).not.toContainText('another Wi-Fi attempt');
  expect(await page.evaluate(() => ({
    opens: (window as any).__preservingUsbWifi.opens,
    closes: (window as any).__preservingUsbWifi.closes,
    provisions: (window as any).__preservingUsbWifi.provisions,
  }))).toEqual(before);
});

test('[usb-unknown-recovery] legacy sending session with no old boot resets exact ROM card and verifies target runtime without a second write', async ({ page }) => {
  await openPreservingUsbWifiFixture(page, { savedPhase: 'sending', emptyPriorBoot: true });
  await page.reload({ waitUntil: 'domcontentloaded' });
  const panel = page.getByTestId('preserving-update-panel');
  await expect(panel).toContainText('Not verified after USB transfer');
  await expect(panel.getByRole('button', { name: 'Update once over USB' })).toHaveCount(0);
  await expect(page.getByTestId('footer-firmware-status')).toContainText('unknown');
  await panel.getByTestId('preserving-usb-wifi-resume').click();
  await expect(page.getByTestId('usb-wifi-setup')).toBeVisible();
  await expect(page.getByTestId('usb-wifi-status')).toContainText('Exact card and firmware verified');
  await expect(page.getByTestId('footer-firmware-status')).toContainText('USB verified');
  await expect(page.getByTestId('footer-firmware-status')).not.toContainText('unknown');
  await expect(page.getByTestId('card-link-status')).not.toHaveText(/Connected/);
  expect(await page.evaluate(() => (window as any).__preservingUsbWifi.romConnects)).toBe(1);
  expect(await page.evaluate(() => (window as any).__preservingUsbWifi.resets)).toBeGreaterThan(0);
  expect(await page.evaluate(() => (window as any).__preservingUsbWifi.requests.map((request: any) => request.command))).toEqual(['hello']);
  expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('lw_firmware_update_session_v1') || 'null')?.phase)).toBe('restarting');
});

test('[usb-unknown-recovery] retries a lost early hello on the same selected card while startup finishes', async ({ page }) => {
  await openPreservingUsbWifiFixture(page, { savedPhase: 'sending', emptyPriorBoot: true, missedHelloReplies: 1 });
  const panel = page.getByTestId('preserving-update-panel');
  await panel.getByTestId('preserving-usb-wifi-resume').click();
  await expect(panel.getByTestId('preserving-usb-wifi-resume')).toHaveText('Checking card…');
  await expect(page.getByTestId('usb-wifi-status')).toContainText('Exact card and firmware verified', { timeout: 20_000 });
  expect(await page.evaluate(() => (window as any).__preservingUsbWifi.requests.map((request: any) => request.command))).toEqual(['hello', 'hello']);
  expect(await page.evaluate(() => (window as any).__preservingUsbWifi.provisions)).toBe(0);
});

test('[usb-unknown-recovery] failed ROM release blocks Wi-Fi open and preserves recovery', async ({ page }) => {
  await openPreservingUsbWifiFixture(page, { savedPhase: 'sending', romReleaseFails: true });
  const panel = page.getByTestId('preserving-update-panel');
  await panel.getByTestId('preserving-usb-wifi-resume').click();
  await expect(panel.getByRole('alert')).toContainText('could not release the exact card from ROM inspection');
  await expect(page.getByTestId('usb-wifi-setup')).toHaveCount(0);
  const state = await page.evaluate(() => (window as any).__preservingUsbWifi);
  expect(state.requests).toEqual([]);
  expect(state.provisions).toBe(0);
  expect(state.portRequests).toBe(1);
  expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('lw_firmware_update_session_v1') || 'null')?.phase)).toBe('sending');
});

test('[usb-unknown-recovery] saved unverified transfer groups its warning and recovery action', async ({ page }, testInfo) => {
  await openPreservingUsbWifiFixture(page, { savedPhase: 'verification-unknown' });
  const panel = page.getByTestId('preserving-update-panel');
  await expect(panel).toContainText('Not verified after USB transfer');
  await expect(panel.getByRole('button', { name: 'Start preserving update' })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: 'Update once over USB' })).toHaveCount(0);
  await expect(panel.getByTestId('preserving-usb-wifi-resume')).toHaveText('Check running firmware over USB');
  const recovery = panel.getByTestId('preserving-usb-recovery');
  await expect(recovery).toContainText('Not verified after USB transfer');
  await expect(recovery.getByTestId('preserving-usb-wifi-resume')).toBeVisible();
  await expect(recovery).toContainText('Reconnect this exact card');
  await expect(panel.locator(':scope > .install-check-error')).toHaveCount(0);
  await expect(panel.locator(':scope > .preserving-update-notice')).toHaveCount(0);
  await expect(page.locator('.install-intro')).not.toContainText('Safe automatic installer');
  await expect(page.locator('.install-intro .install-release')).toHaveCount(0);
  await expect(panel.getByTestId('preserving-release-status')).toContainText('Verified official update');
  await page.screenshot({ path: testInfo.outputPath('installer-recovery-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(recovery.getByTestId('preserving-usb-wifi-resume')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('installer-recovery-mobile.png'), fullPage: true });
  expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('lw_firmware_update_session_v1') || 'null')?.phase)).toBe('verification-unknown');
  expect(await page.evaluate(() => (window as any).__preservingUsbWifi.provisions)).toBe(0);
});

test('[usb-unknown-recovery] failed readback automatically verifies the same selected card and continues without rewriting', async ({ page }, testInfo) => {
  await openPreservingUsbWifiFixture(page, { savedUpdate: false, bootstrapFailure: true });
  await page.getByRole('button', { name: 'Find connected card' }).click();
  const panel = page.getByTestId('preserving-update-panel');
  await panel.getByRole('button', { name: 'Update once over USB' }).click();
  await panel.getByRole('checkbox', { name: /selected USB card.*lw-b0fe81f61b44/i }).check();
  await panel.getByRole('button', { name: 'Start preserving update' }).click();
  await expect(panel.getByRole('button', { name: 'Start preserving update' })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: 'Update once over USB' })).toHaveCount(0);
  await expect(page.getByTestId('usb-wifi-setup')).toBeVisible();
  await expect(page.getByTestId('usb-wifi-status')).toContainText('Exact card and firmware verified');
  expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('lw_firmware_update_session_v1') || 'null')?.phase)).toBe('restarting');
  expect(await page.evaluate(() => (window as any).__preservingUsbWifi.romConnects)).toBe(1);
  expect(await page.evaluate(() => (window as any).__preservingUsbWifi.samePortConnections)).toEqual([true]);
  expect(await page.evaluate(() => (window as any).__preservingUsbWifi.portRequests)).toBe(0);
  expect(await page.evaluate(() => (window as any).__preservingUsbWifi.bootstrapRuns)).toBe(1);
  expect(await page.evaluate(() => (window as any).__preservingUsbWifi.provisions)).toBe(0);
  await page.screenshot({ path: testInfo.outputPath('automatic-wifi-next-step.png'), fullPage: true });
});

test('[usb-unknown-recovery] automatic recovery with a mismatched running build stays blocked without retrying the write', async ({ page }) => {
  await openPreservingUsbWifiFixture(page, { savedUpdate: false, bootstrapFailure: true, wrongBuild: true });
  await page.getByRole('button', { name: 'Find connected card' }).click();
  const panel = page.getByTestId('preserving-update-panel');
  await panel.getByRole('button', { name: 'Update once over USB' }).click();
  await panel.getByRole('checkbox', { name: /selected USB card.*lw-b0fe81f61b44/i }).check();
  await panel.getByRole('button', { name: 'Start preserving update' }).click();
  await expect(panel).toContainText('USB transfer verification did not finish (Invalid head packet 0x45)');
  await expect(panel).toContainText('Same-card runtime recovery did not verify');
  await expect(panel.getByTestId('usb-wifi-setup')).toHaveCount(0);
  await expect(panel.getByRole('button', { name: 'Start preserving update' })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: 'Update once over USB' })).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__preservingUsbWifi.provisions)).toBe(0);
  expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('lw_firmware_update_session_v1') || 'null')?.phase)).toBe('verification-unknown');
});

test('[usb-unknown-recovery] automatic recovery of a configured card reports the card-page next step', async ({ page }) => {
  await openPreservingUsbWifiFixture(page, { savedUpdate: false, bootstrapFailure: true, eligible: false });
  await page.getByRole('button', { name: 'Find connected card' }).click();
  const panel = page.getByTestId('preserving-update-panel');
  await panel.getByRole('button', { name: 'Update once over USB' }).click();
  await panel.getByRole('checkbox', { name: /selected USB card.*lw-b0fe81f61b44/i }).check();
  await panel.getByRole('button', { name: 'Start preserving update' }).click();
  await expect(panel).toContainText('already has Wi-Fi or a project; reconnect its card page to finish checking setup');
  await expect(page.getByTestId('usb-wifi-setup')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__preservingUsbWifi.bootstrapRuns)).toBe(1);
  expect(await page.evaluate(() => (window as any).__preservingUsbWifi.requests.map((request: any) => request.command))).toEqual(['hello']);
  expect(await page.evaluate(() => (window as any).__preservingUsbWifi.provisions)).toBe(0);
});

for (const scenario of ['wrong-rom-card', 'old-build', 'stale-boot', 'no-hello'] as const) {
  test(`[usb-unknown-recovery] ${scenario} cannot claim update or send credentials`, async ({ page }) => {
    await openPreservingUsbWifiFixture(page, { savedPhase: 'sending',
      wrongRomCard: scenario === 'wrong-rom-card', wrongBuild: scenario === 'old-build',
      staleBoot: scenario === 'stale-boot', noHello: scenario === 'no-hello' });
    await page.reload({ waitUntil: 'domcontentloaded' });
    const panel = page.getByTestId('preserving-update-panel');
    await panel.getByTestId('preserving-usb-wifi-resume').click();
    await expect(panel.getByRole('alert')).toContainText(/unknown|different card/i);
    await expect(page.getByTestId('footer-firmware-status')).not.toContainText('USB verified');
    await expect(panel).toContainText('Not verified after USB transfer');
    await expect(page.getByTestId('usb-wifi-setup')).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).__preservingUsbWifi.provisions)).toBe(0);
    expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('lw_firmware_update_session_v1') || 'null')?.phase)).toBe('sending');
  });
}

test('[usb-unknown-recovery] canceling the USB chooser preserves the LAN fallback and allows a fresh USB check', async ({ page }) => {
  await openPreservingUsbWifiFixture(page, { savedPhase: 'verification-unknown' });
  await page.evaluate(() => {
    const serial = (navigator as any).serial;
    const requestPort = serial.requestPort.bind(serial);
    serial.requestPort = () => {
      serial.requestPort = requestPort;
      return Promise.reject(new DOMException('No port selected', 'NotFoundError'));
    };
  });
  const panel = page.getByTestId('preserving-update-panel');
  const usb = panel.getByRole('button', { name: 'Check running firmware over USB' });
  await usb.click();
  await expect(usb).toBeEnabled();
  await expect(panel.getByRole('button', { name: 'Check running firmware over local network' })).toBeEnabled();
  await expect(panel).toContainText('Not verified after USB transfer');
  expect(await page.evaluate(() => (window as any).__preservingUsbWifi)).toMatchObject({
    romConnects: 0, resets: 0, bootstrapRuns: 0, provisions: 0,
  });

  await usb.click();
  await expect(page.getByTestId('usb-wifi-status')).toContainText('Exact card and firmware verified');
  expect(await page.evaluate(() => (window as any).__preservingUsbWifi)).toMatchObject({
    romConnects: 1, portRequests: 1, bootstrapRuns: 0, provisions: 0,
  });
});

test('[usb-ch340-recovery] a UART adapter explains the LAN option without resetting or rewriting the card', async ({ page }) => {
  await openPreservingUsbWifiFixture(page, { ch340: true, savedPhase: 'verification-unknown' });
  const panel = page.getByTestId('preserving-update-panel');
  await panel.getByRole('button', { name: 'Check running firmware over USB' }).click();
  await expect(panel.getByRole('alert')).toContainText(/CH340/);
  await expect(panel.getByRole('button', { name: 'Check running firmware over local network' })).toBeEnabled();
  await expect(panel).toContainText('Not verified after USB transfer');
  expect(await page.evaluate(() => (window as any).__preservingUsbWifi)).toMatchObject({
    romConnects: 0, resets: 0, bootstrapRuns: 0, provisions: 0,
  });
});

test('[factory-exact-card] factory recovery only offers erase after selecting the intended card', async ({ page }) => {
  await openPreservingUsbWifiFixture(page, { savedUpdate: false });
  await page.evaluate(() => {
    const fixture = window as any;
    const findCard = fixture.__LW_FIND_INSTALL_CARD_FOR_TEST__;
    fixture.__factorySelections = 0;
    fixture.__LW_FIND_INSTALL_CARD_FOR_TEST__ = async () => {
      const result = await findCard();
      if (++fixture.__factorySelections === 1) result.hardware.cardId = 'lw-112233445566';
      return result;
    };
  });
  await page.getByRole('button', { name: 'Factory reset and reinstall', exact: true }).click();
  const find = page.getByRole('button', { name: 'Find connected card', exact: true });
  const erase = page.getByRole('button', { name: 'Erase card and install Lightweaver', exact: true });
  await expect(erase).toHaveCount(0);
  await find.click();
  await expect(page.getByRole('alert')).toContainText(/different card|expected.*lw-b0fe81f61b44/i);
  await expect(erase).toHaveCount(0);
  await find.click();
  await expect(page.getByTestId('install-card-identity')).toContainText(CARD_ID);
  await expect(erase).toBeDisabled();
  await page.getByRole('checkbox', { name: 'I understand this will erase everything currently stored on this card.' }).check();
  await expect(erase).toBeEnabled();
});

test('[usb-lan-recovery] Setup verifies an interrupted USB transfer over the card bridge without touching Tree', async ({ page }, testInfo) => {
  const release = JSON.parse(await readFile(new URL('../public/firmware/release-manifest.json', import.meta.url), 'utf8'));
  const host = '192.168.18.70';
  const { card } = createPracticeCard({
    ...cardState('installed-match'), projectName: 'Tree', projectRevision: 65,
    projectFingerprint: FINGERPRINT, firmwareVersion: release.firmwareVersion,
    buildId: release.buildId, buildNumber: release.buildNumber,
  }, { cardId: CARD_ID, timing: 'real', seed: 65, overrides: { spontaneousSilence: null } });
  card.goOffline();
  let popupCanLoad = false;
  await installHttpsStudio(page, testBaseURL);
  await card.install(page);
  const popup = await installPracticeCardPopup(page, card, { hosts: [host], shouldServe: () => popupCanLoad });
  await page.addInitScript(({ cardId, host, release, fingerprint }) => {
    const { firmwareVersion, buildId, buildNumber } = release;
    localStorage.setItem('lw_autosave_v3', JSON.stringify({
      id: 'tree-draft', version: 3, name: 'Tree draft with unsaved edits',
      layout: { starterPending: false, strips: [] },
      portRoles: [{ pin: 18, role: 'strip', pixelCount: 31 }],
    }));
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({
      version: 1, id: cardId, firmwareVersion: '1.0.0', buildId: '1'.repeat(40),
    }));
    localStorage.setItem('lw_chip_card_host', host);
    sessionStorage.setItem('lw_firmware_update_session_v1', JSON.stringify({
      version: 1, mode: 'usb', cardId, previousBootId: 'boot-before-usb',
      expectedProjectHead: '', expectedProjectFingerprint: fingerprint,
      targetFirmwareVersion: firmwareVersion, targetBuildId: buildId, targetBuildNumber: buildNumber,
      ticketSha256: release.update.ticket.sha256, phase: 'verification-unknown', acknowledgedBytes: 0,
    }));
    let serialOpens = 0;
    Object.defineProperty(window, '__usbRecoverySerialOpens', { get: () => serialOpens });
    Object.defineProperty(navigator, 'serial', { configurable: true, value: {
      requestPort: async () => { serialOpens += 1; throw new Error('Recovery must not open USB'); },
    } });
  }, { cardId: CARD_ID, host, release, fingerprint: FINGERPRINT });

  await page.goto(`${STUDIO_ORIGIN}/#screen=card&section=overview`, { waitUntil: 'domcontentloaded' });
  const footer = page.getByTestId('card-link-status');
  const task = page.getByTestId('setup-active-task');
  await expect(task.getByRole('button', { name: 'Verify firmware' })).toBeVisible();
  await expect(task.getByRole('button', { name: 'Read this card again' })).toHaveCount(0);
  await expect(footer).toHaveAccessibleName('Verify firmware');
  await expect(footer).toContainText('Verify firmware');
  await expect(footer).not.toHaveAttribute('aria-haspopup', 'dialog');
  await page.screenshot({ path: testInfo.outputPath('verify-firmware-footer.png') });
  await footer.click();
  await expect(page.getByRole('dialog', { name: 'Connect Lightweaver' })).toHaveCount(0);
  await expect(page).toHaveURL(/section=install/);
  await expect(footer).toHaveRole('status');
  await expect(footer).toContainText('Firmware verification pending');
  await expect(page.getByRole('group', { name: 'Verify running firmware' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Check running firmware over local network' })).toBeFocused();
  const panel = page.getByTestId('preserving-update-panel');
  await expect(panel).toContainText('Not verified after USB transfer', { timeout: 10_000 });
  await page.screenshot({ path: testInfo.outputPath('usb-lan-recovery-before.png') });
  // Looking at the explicit factory alternative must leave a safe route back.
  await panel.getByRole('button', { name: 'Factory reset and reinstall' }).click();
  await expect(panel).toHaveCount(0);
  await expect(footer).toHaveAccessibleName('Verify firmware');
  await footer.click();
  await expect(footer).toHaveRole('status');
  const networkCheck = panel.getByRole('button', { name: 'Check running firmware over local network' });
  await networkCheck.click();
  await expect.poll(() => popup.navigations.some(navigation => !navigation.served), { timeout: 5000 }).toBe(true);
  await expect(panel.getByRole('alert')).toContainText(/could not verify.*local network/i);
  popupCanLoad = true;
  card.state.buildNumber = release.buildNumber + 1;
  card.goOnline();
  await networkCheck.click();
  await expect.poll(() => popup.navigations.some(navigation => navigation.served), { timeout: 5000 }).toBe(true);
  await expect.poll(() => popup.relays.some(relay => relay.type === 'status'), { timeout: 5500 }).toBe(true);
  await expect(panel.getByRole('alert')).toContainText('different firmware build');
  await expect(panel).toContainText('Not verified after USB transfer');
  expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('lw_firmware_update_session_v1') || 'null')?.phase))
    .toBe('verification-unknown');
  card.state.buildNumber = release.buildNumber;

  // Finding a USB card temporarily puts it into ROM, where LAN is silent.
  // Verification must release that inspection so the running app can answer.
  card.goOffline();
  let releases = 0;
  await page.exposeFunction('__releaseTreeUsbInspection', () => { releases += 1; card.goOnline(); });
  await page.evaluate(cardId => {
    const fixture = window as any;
    fixture.__LW_FIND_INSTALL_CARD_FOR_TEST__ = async () => ({
      connection: { loader: {}, transport: { disconnect: fixture.__releaseTreeUsbInspection } },
      hardware: { cardId, chipName: 'ESP32-S3', flashBytes: 16 * 1024 * 1024 },
    });
  }, CARD_ID);
  await page.getByRole('button', { name: 'Find connected card', exact: true }).click();
  await expect.poll(() => releases, { timeout: 5000 }).toBe(1);
  await expect(panel).toContainText('Not verified after USB transfer');
  const openCardPage = page.context().pages().find(tab => tab.url().startsWith(`http://${host}/`));
  expect(openCardPage).toBeDefined();
  await openCardPage!.close();
  const [reopenedCardPage] = await Promise.all([page.waitForEvent('popup'), networkCheck.click()]);
  await expect(reopenedCardPage).toHaveURL(url => url.protocol === 'http:' && url.hostname === host);
  await expect(panel).toContainText(`Reconnected to Card ${CARD_ID} on firmware ${release.firmwareVersion} · Build ${release.buildNumber}`);
  expect(await page.evaluate(() => sessionStorage.getItem('lw_firmware_update_session_v1'))).toBeNull();
  expect(await page.evaluate(() => (window as any).__usbRecoverySerialOpens)).toBe(0);
  expect(card.requests.some(request => request.path === '/api/status')).toBe(true);
  expect(card.requests.filter(request => request.method !== 'GET')).toEqual([]);
  expect(card.state.projectRevision).toBe(65);
  expect(card.state.projectFingerprint).toBe(FINGERPRINT);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}')))
    .toMatchObject({ id: 'tree-draft', name: 'Tree draft with unsaved edits',
      portRoles: expect.arrayContaining([expect.objectContaining({ pin: 18, role: 'strip', pixelCount: 31 })]) });
  await page.screenshot({ path: testInfo.outputPath('usb-lan-recovery-verified.png') });
  // Finish the Studio proxy's last poll before Playwright disposes its request context.
  await page.unrouteAll({ behavior: 'wait' });
});

test('preserving update: capable card uses Wi-Fi with exact preservation facts and acknowledged phases', async ({ page }, testInfo) => {
  await openPreservingFixture(page, 'wifi');
  const panel = page.getByTestId('preserving-update-panel');
  // simpler-journeys C6: a Wi-Fi update the card can take opens on its start
  // button; "Update over Wi-Fi" only revealed it.
  await expect(panel.getByRole('button', { name: 'Start secure Wi-Fi update' })).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Update over Wi-Fi' })).toHaveCount(0);
  await expect(panel).toContainText(CARD_ID);
  await expect(panel).toContainText('1.1.1 · Build 1198');
  await expect(panel).toContainText('1.2.0 · Build 1300');
  await expect(panel).toContainText(HEAD);
  await expect(panel).toContainText('Keeps Wi-Fi, project, patterns, wiring, and settings');
  await expect(panel).not.toContainText(/SSID|password|flash address|partition/i);
  await expect(page.getByRole('button', { name: 'Find connected card' })).toHaveCount(0);

  await expect(panel.getByTestId('preserving-release-status')).toHaveText('Verified official update');
  await page.screenshot({ path: testInfo.outputPath('installer-ready-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('installer-ready-mobile.png'), fullPage: true });
  await page.setViewportSize({ width: 1280, height: 720 });
  const updateAction = panel.getByRole('button', { name: 'Start secure Wi-Fi update' });
  const targetBuild = panel.getByText('1.2.0 · Build 1300');
  await expect(updateAction).toHaveClass(/btn-lg/);
  const targetBox = await targetBuild.boundingBox();
  const actionBox = await updateAction.boundingBox();
  expect(targetBox).not.toBeNull();
  expect(actionBox).not.toBeNull();
  expect(actionBox!.y).toBeGreaterThan(targetBox!.y + targetBox!.height);
  await expect(panel).toContainText('securely binds this signed update to this exact card');
  await expect(panel.getByRole('checkbox', { name: /physically confirmed/i })).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__LW_UPDATER_ARGUMENTS__), 'nothing starts before the press').toEqual([]);
  await updateAction.click();
  await expect(panel).toContainText('Restarting card');
  expect(await page.evaluate(() => (window as any).__LW_UPDATER_ARGUMENTS__)).toEqual([{
    softwareGrant: { grantPayload: '{"test":"software-update-grant"}', grantSignature: 'A'.repeat(86) },
  }]);
});

test('preserving update: a legacy top-level capability cannot unlock network firmware update', async ({ page }) => {
  await openPreservingFixture(page, 'wifi', 'progress', 'legacy');
  await expect(page.getByRole('button', { name: 'Update over Wi-Fi' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Start secure Wi-Fi update' })).toHaveCount(0);
});

test('preserving update: a card without software grants offers preserving USB without a card press', async ({ page }) => {
  await openPreservingFixture(page, 'wifi', 'progress', 'network-physical');
  const panel = page.getByTestId('preserving-update-panel');
  await expect(panel).not.toContainText(/press BOOT|press RESET|card button/i);
  await expect(panel.getByRole('checkbox', { name: /physically confirmed/i })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: 'Start secure Wi-Fi update' })).toHaveCount(0);
  await expect(panel).toContainText('cannot authorize a Wi-Fi update');
  await expect(panel.getByRole('button', { name: 'Use preserving USB update instead' })).toBeVisible();
  expect(await page.evaluate(() => (window as any).__LW_UPDATER_ARGUMENTS__)).toEqual([]);
});

test('preserving update: a software-capable card never offers a physical authorization fallback', async ({ page }) => {
  await openPreservingFixture(page, 'wifi');
  const panel = page.getByTestId('preserving-update-panel');
  await expect(panel).not.toContainText(/press BOOT|press RESET|card button/i);
  await expect(panel.getByRole('checkbox', { name: /physically confirmed/i })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: 'Start secure Wi-Fi update' })).toBeVisible();
});

// A local or card-hosted Studio origin has no public signer function. It must
// offer the official Studio site or preserving USB without asking for login.
test('preserving update: an origin with no grant service gives a software recovery and preserving USB path', async ({ page }) => {
  await openPreservingFixture(page, 'wifi', 'progress', 'current', { grantProbe: 'blocked' });
  const panel = page.getByTestId('preserving-update-panel');

  await expect(panel).not.toContainText(/press BOOT|press RESET|card button/i);
  await expect(panel.getByRole('button', { name: 'Start preserving update' })).toHaveCount(0);

  // The software path is not offered at all — not as the primary action,
  // and not as a "use it instead" fallback button either.
  await expect(panel.getByRole('button', { name: 'Start secure Wi-Fi update' })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: 'Use secure software authorization' })).toHaveCount(0);

  const blocked = panel.getByTestId('software-grant-blocked');
  await expect(blocked).toBeVisible();
  await expect(blocked).toContainText('no firmware update service');
  await expect(blocked).toContainText('Open led.mandalacodes.com');
  await expect(panel.getByRole('button', { name: 'Use preserving USB update instead' })).toBeVisible();
  await page.screenshot({ path: 'test-results/firmware-update-blocked.png', fullPage: true });
  expect(await page.evaluate(() => (window as any).__LW_UPDATER_ARGUMENTS__)).toEqual([]);
  await expect(blocked).not.toContainText(/sign.in|account/i);
  await expect(blocked.getByRole('button', { name: 'Open owner sign-in' })).toHaveCount(0);
  await expect(blocked.getByRole('button', { name: 'Check again' })).toBeVisible();
});

test('preserving update: unavailable public signer offers retry and USB without account sign-in', async ({ page }) => {
  await openPreservingFixture(page, 'wifi', 'progress', 'current', { grantProbe: 'service-unavailable' });
  const panel = page.getByTestId('preserving-update-panel');
  await expect(panel.getByRole('button', { name: 'Start secure Wi-Fi update' })).toHaveCount(0);
  await expect(panel).toContainText('cannot reach its firmware update service');
  await expect(panel.getByRole('button', { name: 'Check again' })).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Use preserving USB update instead' })).toBeVisible();
  await expect(panel).not.toContainText(/sign.in|account/i);
  await expect(page.getByRole('dialog', { name: 'Projects' })).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__LW_UPDATER_ARGUMENTS__)).toEqual([]);
  await page.route('**/api/firmware/update-grant', route => route.fulfill({
    json: { service: 'firmware-update-grant', ready: true },
  }));
  await panel.getByRole('button', { name: 'Check again' }).click();
  await expect(panel.getByRole('button', { name: 'Start secure Wi-Fi update' })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Projects' })).toHaveCount(0);
});

test('preserving update: Wi-Fi panel surfaces the card response detail for a rejected request', async ({ page }) => {
  await openPreservingFixture(page, 'wifi', 'http-400');
  const panel = page.getByTestId('preserving-update-panel');
  const start = panel.getByRole('button', { name: 'Start secure Wi-Fi update' });
  await start.click();
  await expect(panel.getByRole('alert')).toHaveText('owner binding is incomplete');
  await expect(panel.getByRole('alert')).not.toContainText('Card returned HTTP 400');
  await start.click();
  await expect.poll(() => page.evaluate(() => (window as any).__LW_UPDATER_ARGUMENTS__.length)).toBe(2);
  await expect(panel.getByRole('alert')).toHaveText('owner binding is incomplete');
});

test('preserving update: rollback names the restored build and a redacted reason', async ({ page }) => {
  await openPreservingFixture(page, 'wifi', 'rollback');
  await page.route('http://lightweaver.local/api/status', route => route.fulfill({ json: {
    app: 'Lightweaver', provisioningContractVersion: 1,
    cardId: CARD_ID, bootId: 'boot-after-rollback', projectHead: HEAD, projectFingerprint: FINGERPRINT,
    firmwareVersion: '1.1.1', buildId: OLD_BUILD, buildNumber: 1198,
  } }));
  await page.route('http://lightweaver.local/api/update/status', route => route.fulfill({
    json: { phase: 'rolled-back', restoredBuildNumber: 1198, rollbackReason: 'boot-health-failed' },
  }));
  const panel = page.getByTestId('preserving-update-panel');
  await panel.getByRole('button', { name: 'Start secure Wi-Fi update' }).click();
  await expect(panel).toContainText('Update rolled back');
  await expect(panel).toContainText('restored Build 1198');
  await expect(panel).toContainText('boot-health-failed');
});

async function pendingLookCheck(page) {
  return page.evaluate(async cardId => {
    const { readPendingInstallationVerification } = await import('/src/lib/studioPendingInstallationVerification.js');
    return readPendingInstallationVerification(cardId)?.record || null;
  }, CARD_ID);
}

test('preserving update: reload resumes redacted state and shows valid only after exact correlation', async ({ page }) => {
  await openPreservingFixture(page, 'wifi', 'reload-valid');
  const panel = page.getByTestId('preserving-update-panel');
  await expect(panel).toContainText(`Reconnected to Card ${CARD_ID} on firmware 1.2.0 · Build 1300`);
  await expect(panel.locator('.card-acknowledged-facts dd').first()).toHaveText(CARD_ID);
  await expect(panel.locator('.card-acknowledged-facts dd').nth(1)).toHaveText('1.2.0 · Build 1300');
  await expect.poll(() => pendingLookCheck(page)).toEqual(expect.objectContaining({
    cardId: CARD_ID, buildId: TARGET_BUILD, observedBootId: 'boot-new', projectHead: HEAD,
  }));
});

test('preserving update: a verified blank card continues to light setup', async ({ page }) => {
  await openPreservingFixture(page, 'wifi', 'reload-valid-blank');
  const panel = page.getByTestId('preserving-update-panel');
  await expect(panel).toContainText(`Reconnected to Card ${CARD_ID} on firmware 1.2.0 · Build 1300`);
  const continueButton = panel.getByTestId('preserving-update-continue');
  await expect(continueButton).toHaveText('Set up lights');
  expect(await pendingLookCheck(page)).toBeNull();
  await page.screenshot({ path: '/tmp/setup-flow-gaps-blank-setup-destination.png', fullPage: true });
  await continueButton.click();
  await expect(page).toHaveURL(/#screen=card&section=setup$/);
});

test('preserving USB recovery reaches saved project playback on the same card', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('console', message => { if (message.type() === 'error') pageErrors.push(message.text()); });
  const card = createCardSimulator({
    ...cardState('factory-blank'), firmwareVersion: '1.2.0', buildId: TARGET_BUILD, buildNumber: 1300,
  }, { cardId: CARD_ID });
  card.state.bootId = 'boot-new';
  await installFakeCardBridge(page, card, '192.168.18.70');
  await openPreservingUsbWifiFixture(page, { savedUpdate: false, httpsStudio: true, reconnectTimeoutMs: 8000 });

  await page.getByRole('button', { name: 'Find connected card' }).click();
  const panel = page.getByTestId('preserving-update-panel');
  await panel.getByRole('button', { name: 'Update once over USB' }).click();
  await panel.getByRole('checkbox', { name: /selected USB card.*lw-b0fe81f61b44/i }).check();
  await panel.getByRole('button', { name: 'Start preserving update' }).click();
  const form = page.getByTestId('usb-wifi-setup');
  await expect(form.getByTestId('usb-wifi-status')).toContainText('Exact card and firmware verified');
  await form.getByTestId('usb-wifi-ssid').fill('Gallery network');
  await form.getByTestId('usb-wifi-password').fill('gallerypass123');
  await form.getByRole('button', { name: 'Join Wi-Fi over USB' }).click();
  await expect(page.getByTestId('usb-wifi-setup')).toHaveCount(0);
  await expect(panel.getByRole('button', { name: 'Open card at 192.168.18.70' })).toBeVisible();
  // End the temporary USB fixture when the LAN page becomes the card's real
  // authority. From here, every identity and setup fact comes from the same
  // mutable card simulator via the production bridge transport.
  await page.evaluate(() => { (window as any).__LW_PRESERVING_UPDATE_FIXTURE__ = null; });
  await panel.getByRole('button', { name: 'Open card at 192.168.18.70' }).click();
  await expect(panel.getByRole('button', { name: 'Connect this card' })).toBeVisible();
  await page.screenshot({ path: '/tmp/setup-flow-gaps-pair-after-usb.png', fullPage: true });
  await panel.getByRole('button', { name: 'Connect this card' }).click();
  await expect.poll(() => page.evaluate(async () => {
    const { getCardLinkState } = await import('/src/lib/cardLink.js');
    const link = getCardLinkState();
    return { cardId: link.card?.id, host: link.host, buildId: link.readiness?.buildId };
  })).toEqual({ cardId: CARD_ID, host: '192.168.18.70', buildId: TARGET_BUILD });
  await expect(panel.getByTestId('preserving-update-continue')).toHaveText('Set up lights');
  await panel.getByTestId('preserving-update-continue').click();
  await expect(page).toHaveURL(/#screen=card&section=setup$/);
  await expect(page.getByTestId('setup-journey')).toHaveAttribute('data-journey-task', 'discover-lights');
  await page.getByTestId('setup-lights-action').click();
  await expect(page.getByTestId('strip-discovery')).toBeVisible();
  await page.getByTestId('discovery-probe-18').click();
  await expect.poll(() => card.state.beaconPinned).toBe(18);
  await page.getByTestId('discovery-start').click();
  await expect(page.getByTestId('discovery-color-proof')).toBeVisible();
  await page.getByTestId('discovery-colour-row-rgb').click();
  await stopRunAt(page, 41);
  await settleEndCheck(page, 41);
  await page.getByTestId('discovery-end-yes').click();
  await expect(page.getByTestId('discovery-done')).toBeVisible();
  await page.getByTestId('discovery-continue-layout').click();
  const realProjectId = await page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}').id || '');
  expect(realProjectId).toBeTruthy();
  await page.evaluate(() => { window.location.hash = 'screen=card&section=setup'; });
  await expect(page.getByTestId('setup-journey')).toHaveAttribute('data-journey-task', 'test-and-save');
  await page.getByTestId('setup-verify-action').click();
  // The temporary discovery project is Studio's own, so Save replaces it
  // without a second question (simpler-journeys C4) and the staged light test
  // starts by itself (C2); the owner confirms it.
  await page.getByRole('button', { name: 'The lights look correct' }).click();
  await expect.poll(() => ({ projectId: card.state.projectId, pixels: card.state.pixels }), { timeout: 15_000 })
    .toEqual({ projectId: realProjectId, pixels: 41 });
  await expect(page).toHaveURL(/#screen=pattern$/, { timeout: 15_000 });
  await page.locator('.pm-cards .pmcard[data-pattern-id="aurora"]').click();
  await card.waitForPlaying('aurora', 8000);
  await expect(page.getByTestId('card-link-status')).not.toContainText('Lights off', { timeout: 10_000 });
  await page.screenshot({ path: '/tmp/setup-flow-gaps-usb-to-playback.png', fullPage: true });
  expect(card.unhandled).toEqual([]);
  expect(pageErrors.filter(message => /project.*save|save.*project/i.test(message))).toEqual([]);
});

test('preserving USB recovery refuses to pair a different card at the joined address', async ({ page }) => {
  const otherCardId = 'lw-112233445566';
  const card = createCardSimulator({
    ...cardState('factory-blank'), firmwareVersion: '1.2.0', buildId: TARGET_BUILD, buildNumber: 1300,
  }, { cardId: otherCardId });
  card.state.bootId = 'boot-new';
  await installFakeCardBridge(page, card, '192.168.18.70');
  await openPreservingUsbWifiFixture(page, { savedUpdate: false, httpsStudio: true, reconnectTimeoutMs: 8000 });
  await page.getByRole('button', { name: 'Find connected card' }).click();
  const panel = page.getByTestId('preserving-update-panel');
  await panel.getByRole('button', { name: 'Update once over USB' }).click();
  await panel.getByRole('checkbox', { name: /selected USB card.*lw-b0fe81f61b44/i }).check();
  await panel.getByRole('button', { name: 'Start preserving update' }).click();
  const form = page.getByTestId('usb-wifi-setup');
  await expect(form.getByTestId('usb-wifi-status')).toContainText('Exact card and firmware verified');
  await form.getByTestId('usb-wifi-ssid').fill('Gallery network');
  await form.getByTestId('usb-wifi-password').fill('gallerypass123');
  await form.getByRole('button', { name: 'Join Wi-Fi over USB' }).click();
  await expect(form).toHaveCount(0);
  await page.evaluate(() => { (window as any).__LW_PRESERVING_UPDATE_FIXTURE__ = null; });
  await panel.getByRole('button', { name: 'Open card at 192.168.18.70' }).click();
  await expect(panel.getByText('The card page answered with a different card or firmware build.')).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Connect this card' })).toHaveCount(0);
  await expect(panel.getByTestId('preserving-update-continue')).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('lw_card_identity_v1'))).toBeNull();
});

test('preserving update: the continue button returns the owner to the task an update interrupted', async ({ page }) => {
  // The owner was on Playlist when they entered this update (from the footer
  // chip, Connection Center, or Setup — every one of those callers records
  // this before routing here). Once the card is verified back on the target
  // build, the panel offers exactly one button, and it must go home instead
  // of always defaulting to Patterns.
  await openPreservingFixture(page, 'wifi', 'reload-valid', 'current', { returnHash: '#screen=playlist' });
  const panel = page.getByTestId('preserving-update-panel');
  await expect(panel).toContainText(`Reconnected to Card ${CARD_ID} on firmware 1.2.0 · Build 1300`);
  const continueButton = panel.getByTestId('preserving-update-continue');
  await expect(continueButton).toHaveText('Back to Playlist');
  await continueButton.click();
  await expect(page).toHaveURL(/#screen=playlist$/);
  // Pressed once, spent once: a second visit to this update must not still
  // offer a stale destination from the last interruption.
  expect(await page.evaluate(() => sessionStorage.getItem('lw_card_return_intent_v1'))).toBeNull();
});

test('preserving update: with nothing remembered, the continue button falls back to Patterns', async ({ page }) => {
  await openPreservingFixture(page, 'wifi', 'reload-valid');
  const panel = page.getByTestId('preserving-update-panel');
  const continueButton = panel.getByTestId('preserving-update-continue');
  await expect(continueButton).toHaveText('Open Patterns');
  await continueButton.click();
  await expect(page).toHaveURL(/#screen=pattern$/);
});

test('preserving update: a Wi-Fi reboot self-heals from exact runtime-known-good evidence', async ({ page }) => {
  await openPreservingFixture(page, 'wifi', 'reload-disconnected');
  const panel = page.getByTestId('preserving-update-panel');
  await expect(panel).toContainText(`Reconnected to Card ${CARD_ID} on firmware 1.2.0 · Build 1300`);
  await expect(panel.getByRole('alert')).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem('lw_firmware_update_session_v1'))).toBeNull();
  await expect.poll(() => pendingLookCheck(page)).toEqual(expect.objectContaining({
    cardId: CARD_ID, buildId: TARGET_BUILD, observedBootId: 'boot-new', projectHead: HEAD,
  }));
  const recoveredLink = await page.evaluate(async () => {
    const { getSharedCardLink } = await import('/src/lib/cardLink.js');
    const state = getSharedCardLink().getState();
    return {
      cardId: state.readiness?.cardId,
      bootId: state.validatedBootId || state.readiness?.bootId,
      projectHead: state.readiness?.projectHead,
      projectFingerprint: state.readiness?.projectFingerprint,
      firmwareVersion: state.readiness?.firmwareVersion,
      buildId: state.readiness?.buildId,
    };
  });
  expect(recoveredLink).toEqual({
    cardId: CARD_ID,
    bootId: 'boot-new',
    projectHead: HEAD,
    projectFingerprint: FINGERPRINT,
    firmwareVersion: '1.2.0',
    buildId: TARGET_BUILD,
  });
});

test('preserving update: two queued Wi-Fi activations start one writer', async ({ page }) => {
  await openPreservingFixture(page, 'wifi', 'pause-sending');
  const panel = page.getByTestId('preserving-update-panel');
  const start = panel.getByRole('button', { name: 'Start secure Wi-Fi update' });
  await expect(start).toBeEnabled();
  await start.evaluate((button: HTMLButtonElement) => {
    button.click();
    button.click();
  });
  await expect(panel).toContainText('Sending signed update');
  expect(await page.evaluate(() => (window as any).__LW_UPDATER_ARGUMENTS__.length)).toBe(1);
});

test('preserving update: navigation cannot discard an active update lifecycle or reopen controls', async ({ page }) => {
  await openPreservingFixture(page, 'wifi', 'pause-sending');
  const panel = page.getByTestId('preserving-update-panel');
  await panel.getByRole('button', { name: 'Start secure Wi-Fi update' }).click();
  await expect(panel).toContainText('Sending signed update');
  // A percentage inside a sentence is a number; the rail is the thing an owner
  // can watch move, which is what "is this stuck?" actually asks. It must be a
  // real progressbar carrying the position, and it must still print the byte
  // count it is derived from — the rail never shows a figure Studio was not
  // given.
  const sending = panel.getByTestId('preserving-update-progress');
  await expect(sending.getByRole('progressbar')).toHaveAttribute('aria-valuenow', /^\d+$/);
  await expect(sending).toContainText('acknowledged by the card');

  await page.getByRole('button', { name: 'Layout' }).click();
  await expect(page).toHaveURL(/screen=layout/);
  const footer = page.getByTestId('card-link-status');
  await expect(footer).toHaveAccessibleName(/Updating card/);
  await footer.click();
  await expect(page.getByRole('dialog', { name: /connect lightweaver/i })).toBeVisible();
  await expect(page.getByRole('dialog', { name: /controls/i })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.evaluate(() => { location.hash = '#screen=card&section=install'; });
  await expect(panel).toContainText('The Wi-Fi update is still in progress.');
  await expect(panel.getByRole('button', { name: /retry wi-fi|start secure wi-fi/i })).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__LW_UPDATER_ARGUMENTS__.length)).toBe(1);
});

test('preserving update: an in-place disconnect retains the new session and self-heals through the real coordinator', async ({ page }) => {
  await openPreservingFixture(page, 'wifi', 'in-place-disconnect');
  const panel = page.getByTestId('preserving-update-panel');
  await panel.getByRole('button', { name: 'Start secure Wi-Fi update' }).click();
  await expect(panel).toContainText(`Reconnected to Card ${CARD_ID} on firmware 1.2.0 · Build 1300`);
  await expect(panel.getByRole('alert')).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem('lw_firmware_update_session_v1'))).toBeNull();
});

test('preserving update: a lost Wi-Fi commit reply remains read-only across reload', async ({ page }) => {
  let cardReturned = false;
  const restartedStatus = {
    app: 'Lightweaver', provisioningContractVersion: 1,
    cardId: CARD_ID, bootId: 'boot-after-commit', projectHead: HEAD, projectFingerprint: FINGERPRINT,
    projectId: 'recovered-project', projectRevision: 7,
    firmwareVersion: '1.2.0', buildId: TARGET_BUILD, buildNumber: 1300,
    runtimePhase: 'ready', knownGoodProject: true, commandReady: true,
    outputReady: true, playbackReady: true,
  };
  await page.route('http://lightweaver.local/api/status', route => cardReturned
    ? route.fulfill({ json: restartedStatus }) : route.abort());
  await page.route('http://lightweaver.local/api/update/status', route => route.fulfill({ json: { phase: 'idle' } }));
  await openPreservingFixture(page, 'wifi', 'lost-commit-reply');
  const panel = page.getByTestId('preserving-update-panel');
  await panel.getByRole('button', { name: 'Start secure Wi-Fi update' }).click();
  await expect(panel.getByRole('alert')).toContainText('could not verify the result');
  await page.reload({ waitUntil: 'domcontentloaded' });
  const recheck = panel.getByRole('button', { name: 'Check running firmware' });
  await expect(recheck).toBeVisible();
  await expect(panel).toContainText('1.2.0 · Build 1300');
  await expect(panel.getByRole('button', { name: /start secure|retry wi-fi|use preserving usb|factory reset/i })).toHaveCount(0);
  cardReturned = true;
  await recheck.click();
  await expect(panel).toContainText(`Reconnected to Card ${CARD_ID} on firmware 1.2.0 · Build 1300`);
  expect(await page.evaluate(() => ({
    commits: sessionStorage.getItem('fixture-wifi-commits'),
    session: sessionStorage.getItem('lw_firmware_update_session_v1'),
  }))).toEqual({ commits: '1', session: null });
});

test('preserving update: a legacy fully acknowledged Wi-Fi transfer resumes read-only', async ({ page }) => {
  let cardReturned = false;
  let updateWrites = 0;
  const restartedStatus = {
    app: 'Lightweaver', provisioningContractVersion: 1,
    cardId: CARD_ID, bootId: 'boot-after-commit', projectHead: HEAD, projectFingerprint: FINGERPRINT,
    projectId: 'recovered-project', projectRevision: 7,
    firmwareVersion: '1.2.0', buildId: TARGET_BUILD, buildNumber: 1300,
    runtimePhase: 'ready', knownGoodProject: true, commandReady: true,
    outputReady: true, playbackReady: true,
  };
  await page.route('http://lightweaver.local/api/status', route => cardReturned
    ? route.fulfill({ json: restartedStatus }) : route.abort());
  await page.route('http://lightweaver.local/api/update/**', route => {
    if (route.request().method() === 'POST') updateWrites += 1;
    return route.fulfill({ json: { phase: 'idle' } });
  });

  await openPreservingFixture(page, 'wifi', 'legacy-full-ack');
  const panel = page.getByTestId('preserving-update-panel');
  const recheck = panel.getByRole('button', { name: 'Check running firmware' });
  await expect(recheck).toBeVisible();
  await expect(panel.getByRole('button', { name: /start secure|retry wi-fi|use preserving usb|factory reset/i })).toHaveCount(0);
  expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('lw_firmware_update_session_v1') || 'null')?.phase))
    .toBe('commit-pending');

  cardReturned = true;
  await recheck.click();
  await expect(panel).toContainText(`Reconnected to Card ${CARD_ID} on firmware 1.2.0 · Build 1300`);
  expect(await page.evaluate(() => ({
    attempts: (window as any).__LW_UPDATER_ARGUMENTS__.length,
    session: sessionStorage.getItem('lw_firmware_update_session_v1'),
  }))).toEqual({ attempts: 0, session: null });
  expect(updateWrites).toBe(0);
});

test('preserving update: a legacy transfer with a different ticket stays outside commit recovery', async ({ page }) => {
  await openPreservingFixture(page, 'wifi', 'legacy-mismatched-ticket');
  const panel = page.getByTestId('preserving-update-panel');
  await expect(panel.getByRole('button', { name: 'Start secure Wi-Fi update' })).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Check running firmware' })).toHaveCount(0);
  expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('lw_firmware_update_session_v1') || 'null')?.phase))
    .toBe('sending');
});

test('preserving update: retry requires the exact card to prove its commit failed', async ({ page }) => {
  await openPreservingFixture(page, 'wifi', 'lost-commit-reply');
  const oldStatus = {
    app: 'Lightweaver', provisioningContractVersion: 1,
    cardId: CARD_ID, bootId: 'boot-old', projectHead: HEAD, projectFingerprint: FINGERPRINT,
    firmwareVersion: '1.1.1', buildId: OLD_BUILD, buildNumber: 1198,
    projectId: 'preserved-project', projectRevision: 1,
    runtimePhase: 'ready', knownGoodProject: true, commandReady: true,
    outputReady: true, playbackReady: true,
  };
  const failedCommit = {
    phase: 'failed', expectedBuildId: TARGET_BUILD, lastError: 'update lease expired',
    receivedBytes: 0, pendingSlot: '',
  };
  let updateStatus: Record<string, unknown> = failedCommit;
  const replyLog: Array<Record<string, unknown>> = [];
  await page.route('http://lightweaver.local/api/status', route => route.fulfill({ json: oldStatus }));
  await page.route('http://lightweaver.local/api/update/status', route => {
    replyLog.push(updateStatus);
    return route.fulfill({ json: updateStatus });
  });

  const panel = page.getByTestId('preserving-update-panel');
  await panel.getByRole('button', { name: 'Start secure Wi-Fi update' }).click();
  const recheck = panel.getByRole('button', { name: 'Check running firmware' });
  await expect(recheck).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Retry Wi-Fi update' })).toHaveCount(0);

  updateStatus = { ...failedCommit, rebootCorrelation: '' };
  await recheck.click();
  await expect.poll(() => replyLog).toContainEqual(updateStatus);
  await expect(panel.getByRole('alert')).toContainText('update lease expired');
  await expect(panel.getByRole('button', { name: 'Retry Wi-Fi update' })).toBeVisible();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(panel.getByRole('button', { name: 'Retry Wi-Fi update' })).toBeVisible();
  expect(await page.evaluate(() => ({
    commits: sessionStorage.getItem('fixture-wifi-commits'),
    phase: JSON.parse(sessionStorage.getItem('lw_firmware_update_session_v1') || 'null')?.phase,
  }))).toEqual({ commits: '1', phase: 'commit-rejected' });
});

test('preserving update: a silent card leaves a visible, durable transfer interruption at 27%', async ({ page }) => {
  const { card, timing } = createPracticeCard(cardState('playing'), { timing: 'real' });
  let leases = 0;
  let chunks = 0;
  let commits = 0;
  let endLostReply: () => void;
  const lostReply = new Promise<void>(resolve => { endLostReply = resolve; });
  await card.install(page);
  await page.route('http://lightweaver.local/api/update/**', async route => {
    const request = route.request();
    const endpoint = new URL(request.url()).pathname;
    if (endpoint === '/api/update/preflight') return route.fulfill({ json: { ok: true, updateCapability: 'fixture' } });
    if (endpoint === '/api/update/begin') return route.fulfill({ json: { ok: true, leaseId: `fixture-${++leases}` } });
    if (endpoint === '/api/update/chunk') {
      chunks += 1;
      if (chunks === 1) {
        timing.wifiDrop();
        return route.fulfill({ json: { ok: true, receivedBytes: 32_768 } });
      }
      if (chunks === 2) {
        // A reply lost during the Wi-Fi gap stays unanswered after the card returns.
        // Studio must reach its own deadline before the test releases the socket.
        await lostReply;
      }
      return route.abort().catch(() => {});
    }
    if (endpoint === '/api/update/commit') commits += 1;
    return route.fulfill({ json: { ok: true, phase: 'failed', lastError: 'update lease expired' } });
  });
  await openPreservingFixture(page, 'wifi', 'silent-transfer');
  const panel = page.getByTestId('preserving-update-panel');
  await panel.getByRole('button', { name: 'Start secure Wi-Fi update' }).click();
  await expect(panel.getByTestId('preserving-update-progress')).toContainText('27%');
  await expect(panel.getByRole('alert')).toContainText('27%');
  await expect(panel.getByRole('alert')).toContainText('stopped responding');
  endLostReply!();
  expect(chunks).toBe(2);
  expect(commits).toBe(0);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(panel.getByRole('alert')).toContainText('27%');
  await expect(panel.getByRole('alert')).toContainText('stopped responding');
  await expect.poll(() => timing.state().silent).toBe(false);
  const nextChunk = page.waitForRequest(request => request.url().endsWith('/api/update/chunk')
    && request.method() === 'POST' && request.postDataJSON()?.leaseId === 'fixture-2');
  await panel.getByRole('button', { name: 'Retry Wi-Fi update' }).click();
  expect((await nextChunk).postDataJSON()).toMatchObject({ offset: 0, sequence: 1 });
  expect(leases).toBe(2);
  expect(commits).toBe(0);
});

test('preserving update: an already healthy exact card clears stale restart evidence outside the update route', async ({ page }) => {
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  const status = await page.evaluate(async ({ cardId, targetBuild }) => {
    const { createDefaultProject, migrateProject } = await import('/src/lib/projectModel.js');
    const { cardProjectFingerprint } = await import('/src/lib/cardProjectResolver.js');
    const project = createDefaultProject();
    project.id = 'stale-session-project';
    project.name = 'Stale session project';
    const migratedProject = migrateProject(project);
    const fingerprint = cardProjectFingerprint(migratedProject);
    localStorage.clear();
    sessionStorage.clear();
    localStorage.setItem('lw_autosave_v3', JSON.stringify(migratedProject));
    localStorage.setItem('lw_autosave_v3_backup', JSON.stringify(migratedProject));
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({
      version: 1, id: cardId, firmwareVersion: '1.1.13', buildId: targetBuild,
    }));
    localStorage.setItem('lw_chip_card_host', 'lightweaver.local');
    sessionStorage.setItem('lw_firmware_update_session_v1', JSON.stringify({
      version: 1, cardId, previousBootId: 'boot-before-update',
      expectedProjectHead: '', expectedProjectFingerprint: fingerprint,
      targetFirmwareVersion: '1.1.13', targetBuildId: targetBuild,
      targetBuildNumber: 1286, ticketSha256: '4'.repeat(64),
      phase: 'pending-reboot', acknowledgedBytes: 3,
    }));
    return {
      app: 'Lightweaver', provisioningContractVersion: 1, cardId,
      bootId: 'boot-after-update', firmwareVersion: '1.1.13', buildId: targetBuild, buildNumber: 1286,
      projectId: project.id, projectRevision: 0, projectHead: '', projectFingerprint: fingerprint,
      runtimePhase: 'ready', knownGoodProject: true, commandReady: true,
      outputReady: true, playbackReady: true, provisionalSetup: false,
      firmwareUpdate: { phase: 'idle' },
    };
  }, { cardId: CARD_ID, targetBuild: TARGET_BUILD });
  await page.route('http://lightweaver.local/api/status', route => route.fulfill({ json: status }));
  await page.route('http://lightweaver.local/api/firmware-info', route => route.fulfill({ json: status }));
  // The query change forces a new document so the app boots from the project
  // and recovery session written above instead of retaining the first mount.
  await page.goto('/?stale-recovery=1#screen=card&section=support', { waitUntil: 'domcontentloaded' });
  await page.evaluate(async freshStatus => {
    const { getSharedCardLink } = await import('/src/lib/cardLink.js');
    const event = {
      type: 'card-verified', via: 'direct', host: 'lightweaver.local',
      card: { id: freshStatus.cardId, firmwareVersion: freshStatus.firmwareVersion, buildId: freshStatus.buildId },
      expectedCard: { id: freshStatus.cardId, firmwareVersion: freshStatus.firmwareVersion, buildId: freshStatus.buildId },
      readiness: freshStatus,
    };
    getSharedCardLink().dispatch(event);
    getSharedCardLink().dispatch(event);
  }, status);

  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('lw_firmware_update_session_v1'))).toBeNull();
  await expect(page.getByTestId('card-link-status')).toHaveAccessibleName(/Connected/);
});

test('preserving update: older card offers one USB bootstrap and separates factory reset', async ({ page }) => {
  await openPreservingFixture(page, 'usb');
  const panel = page.getByTestId('preserving-update-panel');
  await expect(panel.getByTestId('preserving-usb-inspection-required')).toContainText('Select and verify this exact USB card');
  await expect(panel.getByRole('button', { name: 'Update once over USB' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Find connected card' }).click();
  await expect(panel.getByRole('button', { name: 'Update once over USB' })).toBeVisible();
  await expect(panel).toContainText('Future updates use Wi-Fi');
  await expect(panel).not.toContainText(/erase all|flash address|choose.*file/i);
  const recovery = page.getByText('Factory reset and reinstall', { exact: true });
  await expect(recovery).toBeVisible();
  await recovery.click();
  await expect(page.getByText(/permanently removes Wi-Fi, projects, patterns, wiring, and settings/i)).toBeVisible();
});

test('preserving update: completed USB send visibly acknowledges readback verification', async ({ page }) => {
  await openPreservingFixture(page, 'usb', 'usb-verifying');
  const panel = page.getByTestId('preserving-update-panel');
  await page.getByRole('button', { name: 'Find connected card' }).click();
  await panel.getByRole('button', { name: 'Update once over USB' }).click();
  await expect(panel).not.toContainText('Briefly press BOOT');
  await panel.getByRole('checkbox', { name: /selected USB card.*lw-b0fe81f61b44/i }).check();
  await panel.getByRole('button', { name: 'Start preserving update' }).click();
  const phaseStatus = panel.locator('.install-release.ready[role="status"]');
  await expect(phaseStatus).toHaveText('Upload complete · checking the saved update');
  await expect(phaseStatus).not.toContainText('Sending signed update');
});

test('preserving update: USB reset ends with an actionable bounded reconnect failure', async ({ page }) => {
  await openPreservingFixture(page, 'usb', 'usb-timeout');
  const panel = page.getByTestId('preserving-update-panel');
  await page.getByRole('button', { name: 'Find connected card' }).click();
  await panel.getByRole('button', { name: 'Update once over USB' }).click();
  await panel.getByRole('checkbox', { name: /selected USB card.*lw-b0fe81f61b44/i }).check();
  await panel.getByRole('button', { name: 'Start preserving update' }).click();
  await expect(panel.getByRole('alert')).toContainText(/could not verify the restarted card/i);
  await expect(panel).not.toContainText('Restarting card');
  expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('lw_firmware_update_session_v1') || 'null')?.phase)).toBe('restarting');
});


test('preserving update: a blank card with explicit update readiness can start without a project', async ({ page }) => {
  await openPreservingFixture(page, 'wifi', 'blank-ready');
  const panel = page.getByTestId('preserving-update-panel');
  await panel.getByRole('button', { name: 'Start secure Wi-Fi update' }).click();
  await expect(panel).toContainText('Restarting card');
  await expect(panel.getByRole('alert')).toHaveCount(0);
});

// ---------------------------------------------------------------------------
// F34/F35 — Adrian, live site, 2026-09-09, Studio build 1777, card
// lw-b0fe81f61b44 firmware 1548. The identity row and the footer chip both
// read Connected with an exact "1548 → 1759" build diff, and pressing
// "Update card" still opened on "Studio can't reach the Lightweaver card it
// remembers" stacked above the destructive USB eraser — never the preserving
// Wi-Fi panel. "This is the problem. I'm often on the wrong doors... When I
// open it up and click card, I should always be on the right door."
//
// Root cause, confirmed against the real card with `curl` (both direct-read
// and, separately, through the app): `cardSupportsNetworkFirmwareUpdate`
// (firmwareUpdatePlan.js) additionally requires the live
// `readiness.firmwareUpdateReady !== false` bit — the real card answers this
// false while otherwise `runtimePhase: 'ready'`, `commandReady: true`,
// `knownGoodProject: true` and fully commissioned, so the preserving door
// never resolved and the timeout gate further down eventually printed a
// false "can't reach" over a card the footer, at the same instant, correctly
// called Connected. No fixture had this shape — every existing card
// simulator response omits `firmwareUpdateReady` entirely (reads as `true`)
// — so this suite's own default left the gap invisible.
//
// This runs on the https lane (same technique as journey-continuity.spec.ts's
// J33/J33b) so `canPushDirectlyToCard()` is genuinely false and the only way
// the screen can resolve without a false "can't reach" is by reading the
// SAME connectedness the footer chip reads, over the SAME direct link.
// ---------------------------------------------------------------------------
async function seedKnownRealCard(page: import('@playwright/test').Page) {
  await page.addInitScript(({ id }) => {
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({
      version: 1, id, firmwareVersion: '1.1.32', buildId: 'f'.repeat(40),
    }));
    localStorage.setItem('lw_chip_card_host', 'lightweaver.local');
  }, { id: CARD_ID });
}

/** Models the real lw-b0fe81f61b44 exactly as it answered live on 2026-09-09:
 * fully ready and commissioned, but `firmwareUpdateReady: false`. */
function realCardOlderBuildSpec(): CardStateSpec & { firmwareUpdateReady: boolean } {
  return {
    ...cardState('installed-match'),
    firmwareUpdateReady: false,
  };
}

test('[factory-ota-door] an exact factory AP card ready for firmware update opens the preserving panel', async ({ page }) => {
  await stubWebSerialSupport(page);
  const spec = {
    ...cardState('factory-blank'),
    runtimePhase: 'factory', commandReady: false, firmwareUpdateReady: true,
  };
  const card = createCardSimulator(spec, { cardId: CARD_ID });
  await card.install(page);
  await installHttpsStudio(page, testBaseURL);
  await page.addInitScript(({ id }) => {
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({
      version: 1, id, firmwareVersion: '1.1.1', buildId: '1'.repeat(40),
    }));
    localStorage.setItem('lw_chip_card_host', '192.168.4.1');
  }, { id: CARD_ID });

  await page.goto(`${STUDIO_ORIGIN}/#screen=card&section=install`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('preserving-update-panel')).toBeVisible({ timeout: 15000 });
  await expect(page.getByRole('heading', { name: 'Update Lightweaver' })).toBeVisible();
  await expect(page.getByText('Erase card and install Lightweaver')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Find connected card' })).toHaveCount(0);

  let preflightCalls = 0;
  await page.route('http://192.168.4.1/api/owner/capability', route => route.fulfill({ json: {
    capability: 'simulated-owner-capability', cardId: CARD_ID, bootId: card.state.bootId,
    expiresInMs: 60000,
  } }));
  await page.route('http://192.168.4.1/api/update/preflight', route => {
    preflightCalls += 1;
    return route.fulfill({ status: 409, json: { error: 'simulated-stop-before-write' } });
  });
  const statusReadsBeforeStart = card.requests.filter(request => request.method === 'GET' && request.path === '/api/status').length;
  const panel = page.getByTestId('preserving-update-panel');
  await expect(panel).toContainText('no firmware update service');
  await expect(panel.getByRole('button', { name: 'Start preserving update' })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: 'Use preserving USB update instead' })).toBeVisible();
  expect(preflightCalls).toBe(0);
  expect(card.requests.filter(request => request.method === 'GET' && request.path === '/api/status').length)
    .toBeGreaterThanOrEqual(statusReadsBeforeStart);
});

test('[factory-card-home-update] Update card opens the preserving step while ordinary install keeps unfinished Wi-Fi', async ({ page }) => {
  await stubWebSerialSupport(page);
  const card = createCardSimulator({
    ...cardState('factory-blank'), runtimePhase: 'factory', commandReady: false, firmwareUpdateReady: true,
  }, { cardId: CARD_ID });
  await card.install(page);
  await page.addInitScript(({ id }) => {
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({ version: 1, id, firmwareVersion: '1.1.1', buildId: '1'.repeat(40) }));
    localStorage.setItem('lw_chip_card_host', '192.168.4.1');
  }, { id: CARD_ID });
  await page.goto('/#screen=card&section=overview', { waitUntil: 'domcontentloaded' });
  await page.evaluate(async ({ id }) => {
    const api = await import('/src/lib/cardCommissioningFlow.js');
    const projectRecord = { id: 'factory-home-project', project: { id: 'factory-home-project', name: 'Factory home project' } };
    const flow = api.completeCardInstall(api.beginCardCommissioning({
      source: 'web-serial', operation: 'install-current-release', strategy: 'clean-recovery',
      projectRecord, projectRevision: 1, flowId: 'flow-factory-home-123456789', now: Date.now() - 1000,
    }), { operation: 'install-current-release', cardId: id, firmwareVersion: '1.1.1', buildId: '1'.repeat(40) });
    await api.writeCardCommissioning(flow, { locks: null });
  }, { id: CARD_ID });
  const release = page.getByTestId('fact-release');
  await expect(release.getByRole('button', { name: 'Update card' })).toBeVisible({ timeout: 15000 });
  await release.getByRole('button', { name: 'Update card' }).click();
  await expect(page.getByTestId('preserving-update-panel')).toBeVisible({ timeout: 15000 });
  await expect(page.getByRole('heading', { name: 'Update Lightweaver' })).toBeVisible();
  expect(await page.evaluate(async () => (await import('/src/lib/cardCommissioningFlow.js')).readCardCommissioning()?.stage)).toBe('set-up-card');
  await page.evaluate(() => { window.location.hash = '#screen=card&section=overview'; });
  await expect(page.getByTestId('fact-release')).toBeVisible();
  await expect(page).not.toHaveURL(/intent=update-card/);
  await page.evaluate(() => { window.location.hash = '#screen=card&section=install'; });
  await expect(page.getByRole('heading', { name: 'Set up card' })).toBeVisible();
});

test('[factory-ota-direct-unavailable] a bridge-proven factory card keeps the preserving USB exit when direct update transport fails', async ({ page }) => {
  await stubWebSerialSupport(page);
  const card = createCardSimulator({
    ...cardState('factory-blank'), runtimePhase: 'factory', commandReady: false, firmwareUpdateReady: true,
  }, { cardId: CARD_ID });
  await card.install(page);
  await installHttpsStudio(page, testBaseURL);
  await page.addInitScript(() => {
    (window as any).__LW_GRANT_PROBE_RESULT_FOR_TEST__ = { state: 'ready', reason: '' };
  });
  await page.addInitScript(({ id }) => {
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({ version: 1, id }));
    localStorage.setItem('lw_chip_card_host', '192.168.4.1');
  }, { id: CARD_ID });
  await page.goto(`${STUDIO_ORIGIN}/#screen=card&section=install`, { waitUntil: 'domcontentloaded' });
  const panel = page.getByTestId('preserving-update-panel');
  await expect(panel).toBeVisible({ timeout: 15000 });
  await expect(panel.getByRole('button', { name: 'Start secure Wi-Fi update' })).toBeVisible();
  await page.route('http://192.168.4.1/api/status', route => route.abort());
  await panel.getByRole('button', { name: 'Start secure Wi-Fi update' }).click();
  await expect(panel.getByRole('alert')).toContainText('cannot reach this card directly');
  expect(card.requests.some(request => request.path.startsWith('/api/update/'))).toBe(false);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(panel.getByTestId('preserving-update-usb-after-error')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  await panel.getByTestId('preserving-update-usb-after-error').scrollIntoViewIfNeeded();
  await panel.getByTestId('preserving-update-usb-after-error').click();
  await expect(panel.getByTestId('preserving-usb-inspection-required')).toContainText('Select and verify this exact USB card');
  await expect(page.getByRole('button', { name: 'Find connected card' })).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Update once over USB' })).toHaveCount(0);
});

test('[F34-one-door] a connected, capable card opens straight on the preserving Wi-Fi update panel, never the USB eraser', async ({ page }) => {
  const crashes: string[] = [];
  page.on('pageerror', error => crashes.push(String(error.message)));

  const spec = realCardOlderBuildSpec();
  const card = createCardSimulator(spec, { cardId: CARD_ID });
  await card.install(page);
  await installHttpsStudio(page, testBaseURL);
  await seedKnownRealCard(page);

  await page.goto(`${STUDIO_ORIGIN}/#screen=card&section=install`, { waitUntil: 'domcontentloaded' });
  expect(page.url().startsWith(STUDIO_ORIGIN), 'the page did not actually land on the https origin').toBe(true);

  const panel = page.getByTestId('preserving-update-panel');
  await expect(
    panel,
    'a connected, capable card must open straight on the preserving Wi-Fi panel, not the destructive USB installer',
  ).toBeVisible({ timeout: 15000 });
  await expect(panel.getByRole('heading', { name: 'On this card' })).toBeVisible();

  await expect(
    page.getByRole('button', { name: 'Find connected card' }),
    'the erase installer must not be rendered at all on this path',
  ).toHaveCount(0);
  await expect(page.getByText('Erase card and install Lightweaver')).toHaveCount(0);
  await expect(page.getByTestId('install-remembered-card-unreachable')).toHaveCount(0);

  expect(crashes, 'the screen crashed').toEqual([]);
});

test('[same-build-door] a connected configured card stays safe when the signed release resolves to its installed build', async ({ page }, info) => {
  const manifest = JSON.parse(await readFile(new URL('../public/firmware/release-manifest.json', import.meta.url), 'utf8'));
  const { buildId, buildNumber, firmwareVersion } = manifest;
  const spec = { ...realCardOlderBuildSpec(), buildId, buildNumber, firmwareVersion };
  const card = createCardSimulator(spec, { cardId: CARD_ID });
  await card.install(page);
  await installHttpsStudio(page, testBaseURL);
  await seedKnownRealCard(page);
  await page.addInitScript(releaseManifest => {
    (window as any).__LW_LOAD_UPDATE_RELEASE_FOR_TEST__ = async () => {
      await new Promise(resolve => setTimeout(resolve, 250));
      return { manifest: releaseManifest };
    };
  }, manifest);

  await page.goto(`${STUDIO_ORIGIN}/#screen=card&section=install`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('preserving-update-panel')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('heading', { name: 'Firmware is up to date' })).toBeVisible();
  const panel = page.getByTestId('preserving-update-panel');
  await expect(panel.getByText(`${firmwareVersion} · Build ${buildNumber}`, { exact: true })).toHaveCount(1);
  await expect(panel.getByRole('button', { name: 'Factory reset and reinstall' })).toHaveCount(0);
  await expect(page.getByTestId('footer-firmware-status')).toHaveAttribute('data-state', 'current');
  await page.screenshot({ path: info.outputPath('firmware-current.png') });
  await panel.getByRole('link', { name: 'Back to Card' }).click();
  await expect(page).toHaveURL(/section=overview/);
  await page.goto(`${STUDIO_ORIGIN}/#screen=card&section=install`);
  await expect(page.getByRole('heading', { name: 'Firmware is up to date' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Update over Wi-Fi' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Install Lightweaver' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Find connected card' })).toHaveCount(0);
  await expect(page.getByText('Erase card and install Lightweaver')).toHaveCount(0);
  await page.getByText('Need another way?').click();
  await expect(panel.getByRole('button', { name: 'Factory reset and reinstall' })).toBeVisible();
  await page.getByRole('button', { name: 'Reinstall this build over USB while keeping card data' }).click();
  await expect(page.getByTestId('preserving-update-panel')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Update Lightweaver' })).toBeVisible();
  await expect(page.getByText('Erase card and install Lightweaver')).toHaveCount(0);
});

test('[F35-reach] a card the footer calls Connected is never reported unreachable on the install screen', async ({ page }) => {
  const spec = realCardOlderBuildSpec();
  const card = createCardSimulator(spec, { cardId: CARD_ID });
  await card.install(page);
  await installHttpsStudio(page, testBaseURL);
  await seedKnownRealCard(page);

  await page.goto(`${STUDIO_ORIGIN}/#screen=card&section=install`, { waitUntil: 'domcontentloaded' });

  await expect(page.getByTestId('preserving-update-panel')).toBeVisible({ timeout: 15000 });

  await expect(
    page.getByTestId('install-remembered-card-unreachable'),
    'no "can\'t reach" copy while the link this screen holds is genuinely connected',
  ).toHaveCount(0);
  await expect(page.getByText(/can.t reach the Lightweaver card/i)).toHaveCount(0);
  await expect(page.getByTestId('install-checking-card')).toHaveCount(0);

  // The screen's own read of this card's status must have gone out over the
  // direct route this link actually holds — proof the underlying connect/poll
  // never fell back to guessing a bridge tab that was never opened.
  await expect
    .poll(() => card.requests.some(entry => entry.method === 'GET' && entry.path === '/api/status'), {
      message: 'the install screen\'s status read must reach the card via the direct route it holds, not a bridge with nothing to answer it',
      timeout: 15000,
    })
    .toBe(true);
});

// ---------------------------------------------------------------------------
// F40 — Adrian, verbatim: "I tried to look for where you're talking about, I
// don't quite see it." He was told to use the one-time USB update (keeps
// Wi-Fi, project, settings) for the F34/F35 card, which answers
// `firmwareUpdateReady: false` and so cannot take a network write yet. The
// preserving panel correctly still opens on the Wi-Fi door (F34: the card CAN
// take a network update once the bit clears), but that door was a dead end —
// there was no way out to the USB path that actually works today. This runs
// on the same https/direct-link rig as F34/F35: a genuine, reached, capable
// card, not the DEV-only `__LW_PRESERVING_UPDATE_FIXTURE__` shortcut.
// ---------------------------------------------------------------------------

/** Chromium ships navigator.serial; this pins it so the USB door's
 * availability never depends on the runner's own Web Serial support. */
async function stubWebSerialSupport(page: import('@playwright/test').Page) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'serial', {
      configurable: true,
      value: { requestPort: async () => ({}) },
    });
  });
}

test('[F40-usb-door] a card that cannot take a Wi-Fi update yet leads with the one-time USB door', async ({ page }) => {
  await stubWebSerialSupport(page);
  const spec = realCardOlderBuildSpec();
  const card = createCardSimulator(spec, { cardId: CARD_ID });
  await card.install(page);
  await installHttpsStudio(page, testBaseURL);
  await seedKnownRealCard(page);

  await page.goto(`${STUDIO_ORIGIN}/#screen=card&section=install`, { waitUntil: 'domcontentloaded' });

  const panel = page.getByTestId('preserving-update-panel');
  await expect(panel).toBeVisible({ timeout: 15000 });
  await expect(panel.getByRole('heading', { name: 'On this card' })).toBeVisible();
  await expect(page.locator('.install-intro .install-release')).toHaveCount(0);
  await expect(panel.getByTestId('preserving-release-status')).toHaveText('Verified official update');
  await expect(page.locator('.install-intro')).not.toContainText('Build');

  await expect(
    panel.getByTestId('preserving-update-usb-required-notice'),
    'a card answering firmwareUpdateReady: false must say so before offering either action',
  ).toHaveText('This card needs USB for this update. Future updates can use Wi-Fi.');

  const primary = panel.getByTestId('preserving-update-primary-action');
  await expect(primary).toHaveText('Continue with USB');
  await expect(primary).toHaveClass(/btn-lg/);
  const secondary = panel.getByTestId('preserving-update-secondary-action');
  await expect(secondary).toHaveCount(0);

  await primary.click();
  await expect(panel.getByRole('heading', { name: 'On this card' })).toBeVisible();
  await expect(panel.getByTestId('preserving-usb-inspection-required')).toContainText('Select and verify this exact USB card');
  await expect(page.getByRole('button', { name: 'Find connected card' })).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Update once over USB' })).toHaveCount(0);
});

test('[F40-wifi-ready] a card that CAN take a Wi-Fi update leads with Wi-Fi and still offers the USB door', async ({ page }) => {
  await stubWebSerialSupport(page);
  const spec = cardState('installed-match');
  const card = createCardSimulator(spec, { cardId: CARD_ID });
  await card.install(page);
  await installHttpsStudio(page, testBaseURL);
  await seedKnownRealCard(page);

  await page.goto(`${STUDIO_ORIGIN}/#screen=card&section=install`, { waitUntil: 'domcontentloaded' });

  const panel = page.getByTestId('preserving-update-panel');
  await expect(panel).toBeVisible({ timeout: 15000 });
  await expect(panel.getByRole('heading', { name: 'On this card' })).toBeVisible();

  await expect(
    panel.getByTestId('preserving-update-usb-required-notice'),
    'a card that can take a Wi-Fi update right now must not be told otherwise',
  ).toHaveCount(0);

  // Wi-Fi leads (simpler-journeys C6): its start button, or straight away the
  // reason it cannot start yet (here: this Studio has no grant service). The
  // USB door stays beside it as an ordinary button.
  await expect(panel.getByRole('button', { name: 'Start secure Wi-Fi update' }).or(panel.getByTestId('software-grant-blocked'))).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Update over Wi-Fi' })).toHaveCount(0);
  const usb = panel.getByRole('button', { name: 'Use preserving USB update instead' });
  await expect(usb).toBeVisible();
  await expect(usb).not.toHaveClass(/btn-lg/);
});

test('Card Home retains an unchecked saved-look notice after shell-only recovery and reload', async ({ page }, testInfo) => {
  const status = {
    app: 'Lightweaver', provisioningContractVersion: 1, cardId: CARD_ID, cardName: 'Gallery card',
    bootId: 'boot-new', firmwareVersion: '1.2.0', buildId: TARGET_BUILD, buildNumber: 1300,
    projectId: 'installed-piece', projectRevision: 7, projectHead: HEAD, projectFingerprint: FINGERPRINT,
    runtimePhase: 'ready', knownGoodProject: true, commandReady: true,
    outputReady: true, playbackReady: true, provisionalSetup: false, firmwareUpdate: { phase: 'idle' },
  };
  let writes = 0;
  await page.route('http://192.168.4.1/**', route => route.abort());
  await page.route('http://lightweaver.local/**', route => {
    if (route.request().method() !== 'GET') {
      writes++;
      return route.abort();
    }
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/status' || pathname === '/api/firmware-info') return route.fulfill({ json: status });
    return route.fulfill({ status: 404, json: { ok: false } });
  });
  await page.addInitScript(({ status, previousBootId }) => {
    if (localStorage.getItem('lw_autosave_v3')) return;
    localStorage.setItem('lw_autosave_v3', JSON.stringify({
      id: 'draft-piece', version: 3, name: 'Keep this draft',
      layout: { starterPending: false, strips: [] },
      portRoles: [{ pin: 18, role: 'strip', pixelCount: 31 }],
    }));
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({
      version: 1, id: status.cardId, firmwareVersion: status.firmwareVersion, buildId: status.buildId,
    }));
    localStorage.setItem('lw_chip_card_host', 'lightweaver.local');
    sessionStorage.setItem('lw_firmware_update_session_v1', JSON.stringify({
      version: 1, cardId: status.cardId, previousBootId,
      expectedProjectHead: status.projectHead, expectedProjectFingerprint: status.projectFingerprint,
      targetFirmwareVersion: status.firmwareVersion, targetBuildId: status.buildId,
      targetBuildNumber: status.buildNumber, ticketSha256: '4'.repeat(64),
      phase: 'pending-reboot', acknowledgedBytes: 3,
    }));
  }, { status, previousBootId: 'boot-old' });
  const connect = async () => page.evaluate(async readiness => {
    const { getSharedCardLink } = await import('/src/lib/cardLink.js');
    const card = { id: readiness.cardId, name: readiness.cardName, firmwareVersion: readiness.firmwareVersion,
      buildId: readiness.buildId, buildNumber: readiness.buildNumber };
    const event = { type: 'card-verified', via: 'direct', host: 'lightweaver.local', card, expectedCard: card, readiness };
    getSharedCardLink().dispatch(event);
    getSharedCardLink().dispatch(event);
  }, status);

  await page.goto('/#screen=card&section=overview', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('card-workspace-heading')).toBeVisible();
  await connect();
  const notice = page.getByTestId('fact-post-update-verification');
  await expect(notice).toContainText('Playback on the lights has yet to be checked.');
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('lw_firmware_update_session_v1'))).toBeNull();
  expect(await pendingLookCheck(page)).toEqual(expect.objectContaining({ observedBootId: 'boot-new', projectHead: HEAD }));

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('card-workspace-heading')).toBeVisible();
  await connect();
  const review = notice.getByRole('button', { name: 'Review saved looks' });
  await expect(review).toBeVisible();
  if (process.env.LW_ARRIVAL_SCREENSHOTS) {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await notice.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath('card-saved-looks-after-update-desktop.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    await notice.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath('card-saved-looks-after-update-phone.png') });
  }
  await review.click();
  await expect(page.getByRole('dialog', { name: /controls/i })).toBeVisible();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}').id)).toBe('draft-piece');
  expect(writes).toBe(0);
});

test('a new Studio tab retains the exact interrupted USB verification warning', async ({ context, page }) => {
  const release = JSON.parse(await readFile(new URL('../public/firmware/release-manifest.json', import.meta.url), 'utf8'));
  const cardId = 'lw-usb-reopen-test';
  const overview = '/#screen=card&section=overview';
  await page.goto(overview, { waitUntil: 'domcontentloaded' });
  await page.evaluate(async ({ release, cardId }) => {
    const { persistCardIdentity } = await import('/src/lib/cardIdentity.js');
    const { beginUsbFirmwareUpdateSession, saveFirmwareUpdateSession, withUsbFirmwareRecoveryLock } = await import('/src/lib/cardFirmwareUpdater.js');
    persistCardIdentity({ id: cardId, firmwareVersion: '1.0.0', buildId: '1'.repeat(40) });
    await withUsbFirmwareRecoveryLock(cardId, lock => {
      const started = beginUsbFirmwareUpdateSession({
        cardId, previousBootId: 'boot-before-usb', expectedProjectHead: '',
        targetFirmwareVersion: release.firmwareVersion, targetBuildId: release.buildId,
        targetBuildNumber: release.buildNumber, ticketSha256: release.update.ticket.sha256,
      }, { lock });
      saveFirmwareUpdateSession({ ...started, phase: 'verification-unknown' });
    });
  }, { release, cardId });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('card-link-status')).toHaveAccessibleName('Verify firmware');
  await page.close();

  const reopened = await context.newPage();
  await reopened.goto(overview, { waitUntil: 'domcontentloaded' });
  await expect(reopened.getByTestId('card-link-status')).toHaveAccessibleName('Verify firmware');
  const recovery = await reopened.evaluate(async () => {
    const { FIRMWARE_UPDATE_SESSION_KEY, readFirmwareUpdateSession } = await import('/src/lib/cardFirmwareUpdater.js');
    const session = readFirmwareUpdateSession();
    return {
      cardId: session?.cardId, buildId: session?.targetBuildId, phase: session?.phase,
      hasWifiAttempt: Boolean(session?.usbWifiAttempt), hasTabSession: Boolean(sessionStorage.getItem(FIRMWARE_UPDATE_SESSION_KEY)),
    };
  });
  expect(recovery).toEqual({
    cardId, buildId: release.buildId, phase: 'verification-unknown', hasWifiAttempt: false, hasTabSession: false,
  });
  await reopened.getByTestId('card-link-status').click();
  await expect(reopened.getByTestId('preserving-usb-recovery')).toContainText('Not verified after USB transfer');
  await expect(reopened.getByRole('button', { name: 'Check running firmware over local network' })).toBeVisible();
  await expect(reopened.getByRole('button', { name: 'Start preserving update' })).toHaveCount(0);
});

test('a retired USB target needs exclusive, fresh evidence before keeping different running firmware', async ({ context, page }) => {
  test.setTimeout(60_000);
  const cardId = 'lw-usb-reopen-test';
  const host = '192.168.18.70';
  const fingerprint = 'a'.repeat(64);
  const overview = '/#screen=card&section=overview';
  const card = createCardSimulator({
    ...cardState('installed-match'), projectFingerprint: fingerprint, firmwareVersion: '1.1.8',
    buildId: '8'.repeat(40), buildNumber: 1286,
  }, { cardId });
  const originalBootId = card.state.bootId;
  await card.install(page);
  await page.goto(overview, { waitUntil: 'domcontentloaded' });
  await page.evaluate(async ({ cardId, host, fingerprint, oldBoot }) => {
    const { persistCardIdentity } = await import('/src/lib/cardIdentity.js');
    const { beginUsbFirmwareUpdateSession, withUsbFirmwareRecoveryLock } = await import('/src/lib/cardFirmwareUpdater.js');
    persistCardIdentity({ id: cardId, address: host, firmwareVersion: '1.1.8', buildId: '8'.repeat(40) });
    await new Promise<void>((resolve, reject) => {
      void withUsbFirmwareRecoveryLock(cardId, async lock => {
        beginUsbFirmwareUpdateSession({
          cardId, previousBootId: oldBoot, expectedProjectHead: '', expectedProjectFingerprint: fingerprint,
          targetFirmwareVersion: '1.1.9', targetBuildId: '9'.repeat(40), targetBuildNumber: 1287,
          ticketSha256: 'd'.repeat(64),
        }, { lock });
        await new Promise<void>(release => {
          (window as any).__endSimulatedUsbWrite = release;
          resolve();
        });
      }).catch(reject);
    });
  }, { cardId, host, fingerprint, oldBoot: originalBootId });

  const reopened = await context.newPage();
  await card.install(reopened);
  await reopened.goto(overview, { waitUntil: 'domcontentloaded' });
  const footer = reopened.getByTestId('card-link-status');
  await expect(footer).toHaveAccessibleName('Verify firmware');
  await footer.click();
  const panel = reopened.getByTestId('preserving-update-panel');
  const check = panel.getByRole('button', { name: 'Check running firmware over local network' });
  const keep = panel.getByRole('button', { name: 'Keep running firmware' });
  await expect(panel).toContainText('USB transfer target');
  await expect(panel).toContainText('Build 1287');
  await expect(panel.getByRole('button', { name: 'Start preserving update' })).toHaveCount(0);

  await check.click();
  await expect(panel.getByRole('alert')).toContainText('Another Studio tab');
  await expect(keep).toHaveCount(0);
  await page.evaluate(() => (window as any).__endSimulatedUsbWrite());
  await expect.poll(() => page.evaluate(async cardId => {
    const { held } = await navigator.locks.query();
    return held.some(lock => lock.name === `lightweaver-usb-firmware:${cardId}`);
  }, cardId)).toBe(false);
  card.state.projectFingerprint = 'b'.repeat(64);
  await check.click();
  await expect(panel.getByRole('alert')).toContainText('different saved project');
  await expect(keep).toHaveCount(0);
  card.state.projectFingerprint = fingerprint;
  await check.click();
  await expect(panel).toContainText('The card is running 1.1.8 · Build 1286');
  await expect(keep).toBeVisible();
  expect(await reopened.evaluate(async () => (await import('/src/lib/cardFirmwareUpdater.js')).readFirmwareUpdateSession()?.phase))
    .toBe('verification-unknown');

  card.state.projectFingerprint = 'b'.repeat(64);
  await keep.click();
  await expect(panel.getByRole('alert')).toContainText('running firmware or project readback changed');
  await expect(panel).toContainText('Not verified after USB transfer');
  card.state.projectFingerprint = fingerprint;
  await check.click();
  await expect(keep).toBeVisible();
  const readsBeforeConfirm = card.requests.filter(request => request.path === '/api/status').length;
  await keep.click();
  await expect(panel).toContainText('Kept running firmware. The original USB transfer remains unverified.');
  expect(await reopened.evaluate(async () => (await import('/src/lib/cardFirmwareUpdater.js')).readFirmwareUpdateSession())).toBeNull();
  await expect.poll(() => page.evaluate(async () => (await import('/src/lib/cardFirmwareUpdater.js')).readFirmwareUpdateSession())).toBeNull();
  expect(card.requests.filter(request => request.path === '/api/status').length).toBeGreaterThan(readsBeforeConfirm);
  expect(card.state.bootId).toBe(originalBootId);
  expect(card.requests.filter(request => !['GET', 'OPTIONS'].includes(request.method))).toEqual([]);
});
