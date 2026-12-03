import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { installFakeCardBridge, installHttpsStudio, installPracticeCardPopup, STUDIO_ORIGIN } from './harness/bridgeTransport';
import { isLoopbackHost, isPrivateHost } from './harness/networkGuard';
import { projectAction } from './harness/projectActions';

const signedRelease = JSON.parse(await readFile(new URL('../public/firmware/release-manifest.json', import.meta.url), 'utf8'));

test.beforeEach(async ({ page }) => {
  await page.route('http://lightweaver.local/**', route => route.abort());
  await page.route('http://192.168.4.1/**', route => route.abort());
  await page.route('http://192.168.18.70/**', route => route.abort());
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });
});

async function dispatchCardLinkEvent(page, event: Record<string, unknown>) {
  await page.evaluate(async linkEvent => {
    const { getSharedCardLink } = await import('/src/lib/cardLink.js');
    const link = getSharedCardLink();
    const priorBootId = link.getState().validatedBootId;
    link.dispatch(linkEvent);
    // A trusted-card fixture represents the two matching full status reads
    // required after a miss or lifecycle transition. A changed boot remains
    // at its first envelope so restart/revalidation behavior stays observable.
    if (linkEvent.type === 'card-verified' && linkEvent.readiness?.bootId
      && (!priorBootId || priorBootId === linkEvent.readiness.bootId)) link.dispatch(linkEvent);
  }, event);
}

function readyStatus(cardId: string, overrides = {}) {
  return {
    app: 'Lightweaver', provisioningContractVersion: 1,
    cardId, firmwareVersion: '1.4.0', buildId: 'a'.repeat(40),
    bootId: 'boot-quality-1', runtimePhase: 'ready', knownGoodProject: true,
    commandReady: true, outputReady: true, playbackReady: true,
    ...overrides,
  };
}

async function currentProjectEvidence(page) {
  await expect.poll(() => page.evaluate(() => localStorage.getItem('lw_autosave_v3'))).not.toBeNull();
  return page.evaluate(async () => {
    const { cardProjectFingerprint } = await import('/src/lib/cardProjectResolver.js');
    const project = JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null');
    return { projectId: project.id, projectRevision: 0, projectFingerprint: cardProjectFingerprint(project) };
  });
}

async function prepareVerifiedBridge(page: Page, firmware = {}) {
  const readiness = readyStatus('lw-quality', {
    ...(await currentProjectEvidence(page)),
    bridgeVersion: 6,
    cardName: 'Gallery card',
    pixelCount: 440,
    ...firmware,
  });
  // Keep an answering card-page window behind the link. Injecting a single
  // reducer event leaves the bridge lifecycle without a real reply source.
  await installFakeCardBridge(page, {
    async relayBridge(type) {
      if (type === 'status' || type === 'firmware-info') return { ok: true, response: readiness };
      return { ok: false, reason: 'invalid-payload', error: 'Unexpected card request in connection test' };
    },
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('card-link-status')).toBeVisible();
  return () => page.evaluate(async identity => {
    const { connectCardLink } = await import('/src/lib/cardLink.js');
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({ version: 1, ...identity }));
    connectCardLink('lightweaver.local');
  }, { id: readiness.cardId, firmwareVersion: readiness.firmwareVersion, buildId: readiness.buildId });
}

function finalStationStatus(cardId: string, overrides = {}) {
  return readyStatus(cardId, {
    wifi: {
      transport: 'station', transition: 'station', transitionPending: false,
      stationIp: '192.168.18.90', ip: '192.168.18.90', handoffGeneration: 7,
    },
    ...overrides,
  });
}

async function installOpenSpy(page) {
  await page.context().route(url => isPrivateHost(url.hostname) && !isLoopbackHost(url.hostname), route => route.abort('connectionrefused'));
  await page.addInitScript(() => {
    (window as any).__openedUrls = [];
    (window as any).__cardFetchCalls = [];
    const originalFetch = window.fetch.bind(window);
    window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (/^http:\/\/(?:lightweaver\.local|192\.168\.4\.1)/.test(url)) {
        (window as any).__cardFetchCalls.push(url);
      }
      return originalFetch(input, init);
    }) as typeof window.fetch;
    (window as any).__openedWindows = [];
    window.open = ((url?: string | URL, target?: string, features?: string) => {
      const opened = { url: String(url || ''), target, features };
      const recordNavigation = (next: string) => {
        opened.url = next;
        (window as any).__openedUrls.push(next);
      };
      (window as any).__openedWindows.push(opened);
      if (url) recordNavigation(String(url));
      const tab = {
        closed: false,
        postMessage() {},
        close() { tab.closed = true; },
        focus() {},
        location: {
          get href() { return opened.url || 'about:blank'; },
          set href(next: string) { recordNavigation(next); },
        },
      };
      return tab as unknown as Window;
    }) as typeof window.open;
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
}

function actionRegion(page) {
  return page.locator('.card-connection-action');
}

// The installation door ("Inspect card over USB", which sets the
// blank-card intent and hands off to installationRoute).
//
// It used to hang off the LED-condition quiz that opened the panel. 40c08165
// retired the quiz for a single "Connect this card", and the first-run panel
// that replaced it deliberately offers exactly ONE next action after a failed
// connect, chosen by capability — see connect-simple.spec.ts, 'a failed
// first-run connect keeps retry and one next action, not five doors'. On a
// browser without Web Serial that one door is the setup-network door, so the
// installation door is not reachable from a first run there any more.
//
// It is still reachable, uncapped by capability, on the ordinary local-card
// recovery verdict — the owner whose known card stopped answering saying "this
// card is new or needs firmware". That is the route these installation
// journeys take now, so it is the route the fixtures take.
async function seedRememberedCard(page) {
  await page.evaluate(() => {
    localStorage.setItem('lw_chip_card_host', '192.168.18.70');
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({
      version: 1,
      id: 'lw-441bf681feb0',
      name: 'Gallery card',
      hostname: 'gallery-card.local',
      address: '192.168.18.70',
    }));
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
}

test('a remembered card offers read-only USB address recovery beside Wi-Fi reconnect', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'serial', { configurable: true, value: { requestPort: async () => ({}) } });
  });
  await seedRememberedCard(page);
  await installOpenSpy(page);
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  const dialog = page.getByRole('dialog', { name: 'Connect Lightweaver' });
  await expect(dialog.getByRole('button', { name: 'Find this card over USB' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Look for the card again' })).toBeVisible();
});

const USB_HELLO = { cardId: 'lw-441bf681feb0', bootId: 'boot-1', firmwareVersion: '1.2.21', buildId: 'b', buildNumber: 1400,
  hasProject: true, projectName: 'Gallery', freshInstallEligible: false, wifi: { stationIp: '', transition: '', apActive: true } };

async function openWithFakeHello(page, hello) {
  await page.addInitScript(h => {
    Object.defineProperty(navigator, 'serial', { configurable: true, value: { requestPort: async () => ({}) } });
    (window as any).__LW_HELLO_USB_CARD_FOR_TEST__ = async () => h;
  }, hello);
  await seedRememberedCard(page);
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  const dialog = page.getByRole('dialog', { name: 'Connect Lightweaver' });
  await dialog.getByRole('button', { name: 'Find this card over USB' }).click();
  await expect(dialog.getByTestId('usb-hello-result')).toBeVisible();
  return dialog;
}

test('a USB hello with usbWifiChange offers Change Wi-Fi over USB', async ({ page }) => {
  const dialog = await openWithFakeHello(page, { ...USB_HELLO, usbWifiChange: true });
  const entry = dialog.getByRole('button', { name: 'Change Wi-Fi over USB' });
  await expect(entry).toBeVisible();
  await expect(entry).toHaveAttribute('title', 'Choose the Wi-Fi for this card. Your project stays on it.');
  await entry.click();
  await expect(page).toHaveURL(/#screen=flash&mode=install/);
});

test('a USB hello without usbWifiChange does not offer Change Wi-Fi over USB', async ({ page }) => {
  const dialog = await openWithFakeHello(page, { ...USB_HELLO, usbWifiChange: false });
  await expect(dialog.getByRole('button', { name: 'Change Wi-Fi over USB' })).toHaveCount(0);
});

test('a browser without Web Serial says USB needs Chrome or Edge, with a known card', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'serial', { configurable: true, value: undefined }));
  await seedRememberedCard(page);
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  const dialog = page.getByRole('dialog', { name: 'Connect Lightweaver' });
  await expect(dialog.getByTestId('usb-needs-chrome')).toHaveText('USB needs Chrome or Edge on a computer. This browser can still reach the card over Wi-Fi.');
  await expect(dialog.getByRole('button', { name: 'Find this card over USB' })).toHaveCount(0);
});

test('an unresolved paired local name reconnects through its remembered station IP', async ({ page, baseURL }) => {
  const stationIp = '192.168.18.70';
  const cardId = 'lw-441bf681feb0';
  await page.context().route(url => isPrivateHost(url.hostname) && !isLoopbackHost(url.hostname), route => route.abort('connectionrefused'));
  await installHttpsStudio(page, baseURL!);
  const bridge = await installPracticeCardPopup(page, {
    async relayBridge(type) {
      if (type === 'status' || type === 'firmware-info') {
        return { ok: true, response: readyStatus(cardId, { cardName: 'Gallery card', bridgeVersion: 6 }) };
      }
      if (type === 'zones') return { ok: true, response: { zones: [] } };
      return { ok: false, reason: 'invalid-payload', error: 'Reconnect should only request read-only evidence' };
    },
  }, { hosts: [stationIp] });
  await page.goto(`${STUDIO_ORIGIN}/#screen=layout`, { waitUntil: 'domcontentloaded' });
  await seedRememberedCard(page);
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  await dispatchCardLinkEvent(page, { type: 'bridge-lost', reason: 'no-answer', host: 'gallery-card.local' });
  const dialog = page.getByRole('dialog', { name: 'Connect Lightweaver' });
  const retry = dialog.getByRole('button', { name: 'Look for the card again' });
  await expect(retry).toBeVisible();

  const [popup] = await Promise.all([page.waitForEvent('popup'), retry.click()]);
  await expect(popup).toHaveURL(url => url.origin === `http://${stationIp}` && url.pathname === '/');
  expect(await popup.evaluate(() => window.name)).toBe('lightweaver-card-bridge');
  expect(bridge.navigations[0]).toMatchObject({ host: stationIp, served: true });
  await expect.poll(() => page.evaluate(async () => {
    const { getSharedCardLink } = await import('/src/lib/cardLink.js');
    const { state, host, card } = getSharedCardLink().getState();
    return { state, host, cardId: card?.id };
  })).toEqual({ state: 'connected-bridge', host: stationIp, cardId });
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('lw_card_identity_v1') || 'null')))
    .toMatchObject({ id: cardId, address: stationIp, hostname: 'gallery-card.local' });
  expect(bridge.relays.map(({ type }) => type)).toEqual(expect.arrayContaining(['firmware-info', 'status']));
  expect(bridge.relays.filter(({ type }) => !['firmware-info', 'status', 'zones'].includes(type))).toEqual([]);
});

async function openInstallationDoor(page) {
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  // Fail at the DEFAULT card host, not the remembered address. cardLink drops
  // any later card-verified whose host differs from the one pinned here
  // ('card-verified' returns prev when prev.host !== event.host), so a door
  // opened at 192.168.18.70 would silently swallow every commissioning
  // verification that follows at lightweaver.local. The remembered card still
  // resolves to gallery-card.local, so this stays the ordinary local-card
  // recovery verdict rather than the setup-network one.
  await dispatchCardLinkEvent(page, { type: 'bridge-lost', reason: 'no-answer', host: 'lightweaver.local' });
  await expect(actionRegion(page)).toHaveAttribute('data-action-id', 'recoverable-failure');
  await page.getByRole('button', { name: 'Inspect card over USB' }).click();
}

// The remembered card is scaffolding to reach the installation door, nothing
// more: the door sets the blank-card intent, and an intent alone keeps the
// panel off the first-run path. An install journey whose whole subject is
// which card comes back must not carry a pinned identity into that check —
// the link would reject a foreign card before the commissioning panel could
// report which one answered, silently skipping the assertion.
async function forgetRememberedCard(page) {
  await page.evaluate(() => {
    localStorage.removeItem('lw_card_identity_v1');
    localStorage.removeItem('lw_chip_card_host');
  });
}

async function activeCommissioning(page) {
  return page.evaluate(() => {
    const registry = JSON.parse(localStorage.getItem('lw_card_commissioning_registry_v2') || '{"flows":{}}');
    const flowId = sessionStorage.getItem('lw_card_commissioning_active_v2') || '';
    return registry.flows?.[flowId]?.flow || null;
  });
}

async function deliverBridgeResult(page, overrides: Record<string, unknown> = {}) {
  // The launch click persists the project (library record + lifecycle record +
  // commissioning registry) BEFORE the pending-launch record is written, so on
  // slow runners the key may not exist the instant the click resolves. Wait for
  // it instead of sampling once — the launch is already in flight.
  await page.waitForFunction(
    () => Object.keys(localStorage).some(key => key.startsWith('lightweaver.bridge.pending.v1.')),
    undefined,
    { timeout: 8000 },
  );
  await page.evaluate(extra => {
    return (async () => {
      const pendingKey = Object.keys(localStorage).find(key => key.startsWith('lightweaver.bridge.pending.v1.'));
      if (!pendingKey) throw new Error('No pending Bridge launch');
      const pending = JSON.parse(localStorage.getItem(pendingKey) || '{}');
      const values = {
      status: 'awaiting-card-acknowledgement',
      code: 'flash-verified',
      cardId: 'lw-441bf681feb0',
      firmwareVersion: '1.2.3',
      buildId: 'a'.repeat(40),
      target: 'lightweaver-controller-esp32s3',
      verification: 'flash-verified',
      physicalOutput: 'unconfirmed',
      ...extra,
      };
      const receipt = 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE';
      const params = new URLSearchParams([
        ['status', String(values.status)], ['code', String(values.code)],
        ['cardId', String(values.cardId)], ['firmwareVersion', String(values.firmwareVersion)],
        ['buildId', String(values.buildId)], ['target', String(values.target)],
        ['verification', String(values.verification)], ['physicalOutput', String(values.physicalOutput)],
        ['nonce', pending.nonce], ['receipt', receipt], ['version', '1'],
      ]);
      const { consumeBridgeCallback } = await import('/src/lib/bridgeProtocol.js');
      const { createBridgeResultChannel } = await import('/src/lib/bridgeLaunch.js');
      const result = await consumeBridgeCallback(`https://led.mandalacodes.com/#bridge-result?${params.toString()}`, {
        currentOrigin: 'https://led.mandalacodes.com',
        history: { replaceState() {} },
      });
      const producer = createBridgeResultChannel();
      try { await producer.publish(result); }
      finally { producer.close(); }
    })();
  }, overrides);
}

test('announces asynchronous connection states without repeating card metadata', async ({ page }) => {
  const connect = await prepareVerifiedBridge(page);
  const announcement = page.locator('.card-status-announcement');

  await dispatchCardLinkEvent(page, { type: 'connecting', via: 'bridge', host: 'lightweaver.local' });
  await expect(announcement).toHaveText('Connecting');

  await dispatchCardLinkEvent(page, { type: 'operation-recovering' });
  await expect(announcement).toHaveText('Recovering');

  await dispatchCardLinkEvent(page, { type: 'operation-failed' });
  await expect(announcement).toHaveText('Review card recovery');
  await expect(page.getByTestId('card-link-status')).toHaveAccessibleName('Review card recovery · Needs attention');

  await dispatchCardLinkEvent(page, { type: 'operation-confirmed' });
  await connect();
  await expect(announcement).toHaveText('Connected');
  await expect(announcement).not.toContainText(/Gallery card|440 pixels|firmware/i);
});

test('normalizes a bare local card name before validation and storage', async ({ page }) => {
  await page.evaluate(() => localStorage.setItem('lw_chip_card_host', '192.168.4.1'));
  await page.getByTestId('card-link-status').click();
  await page.getByText('Connection details', { exact: true }).click();
  const host = page.getByLabel('Card hostname');

  await host.fill('lightweaver');
  await page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click();
  await expect(host).toHaveValue('lightweaver.local');
  await expect.poll(() => page.evaluate(() => localStorage.getItem('lw_chip_card_host'))).toBe('lightweaver.local');
  await expect(page.getByRole('alert')).toHaveCount(0);

  await host.fill('example.com');
  await page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('local Lightweaver hostname');
  await expect.poll(() => page.evaluate(() => localStorage.getItem('lw_chip_card_host'))).toBe('lightweaver.local');
});

test('renders verified card behavior through the new orchestrator state', async ({ page }) => {
  const connect = await prepareVerifiedBridge(page);
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  await connect();

  const dialog = page.getByRole('dialog', { name: 'Connect Lightweaver' });
  await expect(dialog.getByRole('button', { name: 'Done', exact: true })).toBeVisible();
  await expect(dialog).toContainText('Gallery card');
  await expect(dialog).toContainText('440');
});

test('a connect-intent panel closes itself when the link becomes established while open', async ({ page }) => {
  const connect = await prepareVerifiedBridge(page);
  // Screens open the panel through the connect-panel event (openCardFlow),
  // never the footer chip. That opening carries the connect intent.
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('lw-open-connect-panel', { detail: { connectIntent: 'connect-card' } }));
  });
  const dialog = page.getByRole('dialog', { name: 'Connect Lightweaver' });
  await expect(dialog).toBeVisible();

  await connect();
  // Connecting completed the intent: the panel closes and the owner lands
  // where they were — no "Done" resting state to dismiss.
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(/#screen=layout$/);
  await expect(page.getByTestId('card-link-status')).toContainText('Connected');

  // Opened again while already connected, there is nothing to complete: the
  // panel shows the connected state and stays until the owner closes it.
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('lw-open-connect-panel', { detail: { connectIntent: 'connect-card' } }));
  });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Done', exact: true })).toBeVisible();
});

test('a blank connected card renders one route-out line to Card Home, not a strips remedy', async ({ page }) => {
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  await dispatchCardLinkEvent(page, {
    type: 'card-verified', via: 'bridge', host: 'lightweaver.local',
    card: { id: 'lw-blank-card', firmwareVersion: '1.4.0', buildId: 'a'.repeat(40) },
    readiness: {
      app: 'Lightweaver', provisioningContractVersion: 1,
      cardId: 'lw-blank-card', firmwareVersion: '1.4.0', buildId: 'a'.repeat(40),
      bootId: 'boot-blank-1', runtimePhase: 'factory', knownGoodProject: false,
      commandReady: false, outputReady: true, mode: 'factory-flash', source: 'defaults',
    },
  });

  await expect(actionRegion(page)).toHaveAttribute('data-action-id', 'card-needs-project');
  await expect(actionRegion(page)).toContainText('Connected — this card has no project. Set one up from Card Home.');
  // The strip-discovery and layout remedies live on Card Home now.
  await expect(page.getByTestId('connection-find-strips')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Start layout' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Continue on Card Home' }).click();
  await expect(page).toHaveURL(/#screen=card&section=setup&task=/);
  await expect(page.getByRole('dialog', { name: 'Connect Lightweaver' })).toHaveCount(0);
});

test('connected outdated firmware routes the update out to the install section without starting hardware work', async ({ page }) => {
  const connect = await prepareVerifiedBridge(page, { buildNumber: signedRelease.buildNumber - 1 });
  await page.evaluate(() => {
    (window as any).__hardwareOperations = 0;
    window.addEventListener('lw-hardware-operation-active', () => { (window as any).__hardwareOperations += 1; });
  });
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  await connect();

  const dialog = page.getByRole('dialog', { name: 'Connect Lightweaver' });
  // The panel renders no update remedy of its own (no build comparison, no
  // deferral offer) — one route-out line and one button to the install section.
  await expect(dialog.getByText('Update this card before setup continues.')).toBeVisible();
  await expect(dialog.getByText('Your card firmware is out of date.')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Not now' })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Done', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Update firmware' }).click();
  await expect(page).toHaveURL(/#screen=card&section=install$/);
  expect(await page.evaluate(() => (window as any).__hardwareOperations)).toBe(0);
});

test('connected outdated firmware can be deferred without losing the verified card', async ({ page }) => {
  const connect = await prepareVerifiedBridge(page, { buildNumber: signedRelease.buildNumber - 1 });
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  await connect();

  const dialog = page.getByRole('dialog', { name: 'Connect Lightweaver' });
  // Deferring is closing the panel — there is no separate "Not now" remedy.
  await expect(dialog.getByText('Update this card before setup continues.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Close connection center' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId('card-link-status')).toContainText('Connected');
});

test('connected current firmware does not show an update prompt', async ({ page }) => {
  const connect = await prepareVerifiedBridge(page, {
    firmwareVersion: signedRelease.firmwareVersion,
    buildNumber: signedRelease.buildNumber,
    buildId: signedRelease.buildId,
  });
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  await connect();

  const dialog = page.getByRole('dialog', { name: 'Connect Lightweaver' });
  await expect(dialog.getByText('Your card firmware is out of date.')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Done', exact: true })).toBeVisible();
});

async function pairFoundDirectCard(page: Page) {
  const dialog = page.getByRole('dialog', { name: 'Connect Lightweaver' });
  const pair = dialog.getByRole('button', { name: 'Connect this card', exact: true });
  await expect(pair).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('lw_card_identity_v1'))).toBeNull();
  await pair.click();
}

test('direct older firmware routes the update out beneath the right-aligned build values', async ({ page }) => {
  const status = {
    app: 'Lightweaver', provisioningContractVersion: 1,
    cardId: 'lw-b0fe81f61b44', firmwareVersion: '1.1.3',
    buildNumber: signedRelease.buildNumber - 10, buildId: 'a'.repeat(40),
    bootId: 'boot-direct-older', runtimePhase: 'ready', knownGoodProject: true,
    commandReady: true, playbackReady: true, outputReady: true,
  };
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  const dialog = page.getByRole('dialog', { name: 'Connect Lightweaver' });
  await expect(dialog.getByRole('button', { name: 'Find card already on Wi-Fi' })).toBeVisible();
  await page.route('http://lightweaver.local/api/status', route => route.fulfill({ json: status }));
  await dialog.getByRole('button', { name: 'Find card already on Wi-Fi' }).click();
  await pairFoundDirectCard(page);

  const identity = dialog.getByTestId('direct-card-identity');
  await expect(identity).toContainText('lw-b0fe81f61b44');
  await expect(identity.locator('.card-firmware-version')).toHaveCount(2);
  await expect(identity.locator('.card-firmware-version').first()).toHaveCSS('text-align', 'right');
  await expect(identity.locator('.card-firmware-version').last()).toHaveCSS('text-align', 'right');
  // The update is no longer an inline remedy inside the identity facts — it
  // is the same one-line route-out to the install section the bridge case
  // renders, below the facts.
  await expect(identity.getByRole('button', { name: 'Update firmware' })).toHaveCount(0);
  await expect(dialog.getByText('Update this card before setup continues.')).toBeVisible();
  const update = dialog.getByRole('button', { name: 'Update firmware' });
  await expect(update).toBeVisible();
  const identityBox = await identity.boundingBox();
  const updateBox = await update.boundingBox();
  expect(identityBox).not.toBeNull();
  expect(updateBox).not.toBeNull();
  expect(updateBox!.y).toBeGreaterThan(identityBox!.y + identityBox!.height - 1);
  await update.click();
  await expect(page).toHaveURL(/#screen=card&section=install$/);
});

test('direct current firmware keeps the inline update action hidden', async ({ page }) => {
  const status = {
    app: 'Lightweaver', provisioningContractVersion: 1,
    cardId: 'lw-b0fe81f61b44', firmwareVersion: signedRelease.firmwareVersion,
    buildNumber: signedRelease.buildNumber, buildId: signedRelease.buildId,
    bootId: 'boot-direct-current', runtimePhase: 'ready', knownGoodProject: true,
    commandReady: true, playbackReady: true, outputReady: true,
  };
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  const dialog = page.getByRole('dialog', { name: 'Connect Lightweaver' });
  await expect(dialog.getByRole('button', { name: 'Find card already on Wi-Fi' })).toBeVisible();
  await page.route('http://lightweaver.local/api/status', route => route.fulfill({ json: status }));
  await dialog.getByRole('button', { name: 'Find card already on Wi-Fi' }).click();
  await pairFoundDirectCard(page);

  const identity = dialog.getByTestId('direct-card-identity');
  await expect(identity).toContainText(`v${signedRelease.firmwareVersion} · Build ${signedRelease.buildNumber}`);
  await expect(identity.getByRole('button', { name: 'Update firmware' })).toHaveCount(0);
});

// F25: the direct-connect identity panel said "Card verified" beside "This
// exact card answered, but Studio is still verifying its installed project"
// for EVERY non-ready state, including a decided project-mismatch — a card
// that had already answered and would never move off that verdict on its
// own. These two tests pin the honest verdict for the decided state and
// prove the genuinely in-flight state keeps the waiting copy it earned.
test('F25: a direct-connect project mismatch names the verdict, never "still verifying"', async ({ page }) => {
  const installedProject = await currentProjectEvidence(page);
  const status = {
    app: 'Lightweaver', provisioningContractVersion: 1,
    cardId: 'lw-b0fe81f61b44', firmwareVersion: signedRelease.firmwareVersion,
    buildNumber: signedRelease.buildNumber, buildId: signedRelease.buildId,
    bootId: 'boot-direct-mismatch', runtimePhase: 'ready', knownGoodProject: true,
    commandReady: true, playbackReady: true, outputReady: true,
    projectId: installedProject.projectId,
    projectRevision: (installedProject.projectRevision || 0) + 3,
    // Same project id, a different save: the card is healthy and holds this
    // exact project, just not this exact revision — the ticket's "same
    // project at a different revision" scenario.
    projectFingerprint: 'f'.repeat(64),
  };
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  const dialog = page.getByRole('dialog', { name: 'Connect Lightweaver' });
  await expect(dialog.getByRole('button', { name: 'Find card already on Wi-Fi' })).toBeVisible();
  await page.route('http://lightweaver.local/api/status', route => route.fulfill({ json: status }));
  await dialog.getByRole('button', { name: 'Find card already on Wi-Fi' }).click();
  await pairFoundDirectCard(page);

  const panel = dialog.getByTestId('windowless-card-connect');
  await expect(panel.getByRole('heading', { name: 'Card connected' })).toBeVisible();
  await expect(panel).not.toContainText('Card verified');
  await expect(panel).not.toContainText('still verifying');
  await expect(panel).toContainText('This card holds the same project at a different revision');
  await expect(dialog.getByRole('button', { name: 'Continue in Setup' })).toBeVisible();
});

test('F25: a direct-connect card still confirming readiness keeps the waiting copy', async ({ page }) => {
  const status = {
    app: 'Lightweaver', provisioningContractVersion: 1,
    cardId: 'lw-b0fe81f61b44', firmwareVersion: signedRelease.firmwareVersion,
    buildNumber: signedRelease.buildNumber, buildId: signedRelease.buildId,
    bootId: 'boot-direct-confirming', runtimePhase: 'ready',
    // commandReady/outputReady/knownGoodProject deliberately omitted: the
    // card answered but has not yet said whether it is ready. Evidence
    // incomplete, not a decided verdict — the copy must stay honest that
    // Studio is still checking.
  };
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  const dialog = page.getByRole('dialog', { name: 'Connect Lightweaver' });
  await expect(dialog.getByRole('button', { name: 'Find card already on Wi-Fi' })).toBeVisible();
  await page.route('http://lightweaver.local/api/status', route => route.fulfill({ json: status }));
  await dialog.getByRole('button', { name: 'Find card already on Wi-Fi' }).click();
  await pairFoundDirectCard(page);

  const panel = dialog.getByTestId('windowless-card-connect');
  await expect(panel.getByRole('heading', { name: 'Card verified' })).toBeVisible();
  await expect(panel).toContainText('still verifying its installed project');
});

test('identified incompatible firmware shows the found card, installed versus current release, and the update route', async ({ page }) => {
  const status = {
    app: 'Lightweaver', provisioningContractVersion: 0,
    cardId: 'lw-b0fe81f61b44', firmwareVersion: '1.1.1',
    buildNumber: 1198, buildId: 'a'.repeat(40),
    bootId: 'boot-old-contract',
    runtimePhase: 'ready', knownGoodProject: true, commandReady: true, outputReady: true,
  };
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  const dialog = page.getByRole('dialog', { name: 'Connect Lightweaver' });
  await expect(dialog.getByRole('button', { name: 'Find card already on Wi-Fi' })).toBeVisible();
  await page.route('http://lightweaver.local/api/status', route => route.fulfill({ json: status }));
  await page.clock.install();
  const observed = page.waitForResponse(response => response.url() === 'http://lightweaver.local/api/status' && response.ok());
  await dialog.getByRole('button', { name: 'Find card already on Wi-Fi' }).click();
  await observed;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  await page.clock.fastForward(46_000);

  const identity = dialog.getByTestId('direct-card-identity');
  await expect(identity).toContainText('lw-b0fe81f61b44');
  await expect(identity).toContainText('v1.1.1 · Build 1198');
  await expect(identity).toContainText(`v${signedRelease.firmwareVersion} · Build ${signedRelease.buildNumber}`);
  await expect(dialog.getByRole('alert')).toContainText('cannot provide the exact safety evidence');
  await dialog.getByRole('button', { name: 'Install current firmware' }).click();
  await expect(page).toHaveURL(/#screen=card&section=install$/);
});

test('an unreachable card stays a network or permission failure and does not guess its firmware', async ({ page }) => {
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  const dialog = page.getByRole('dialog', { name: 'Connect Lightweaver' });
  await page.clock.install();
  await dialog.getByRole('button', { name: 'Find card already on Wi-Fi' }).click();
  await expect(dialog).toContainText('Looking for your card');
  await page.clock.fastForward(46_000);

  const alert = dialog.getByRole('alert');
  await expect(alert).toContainText('No reply from the card');
  await expect(alert).not.toContainText(/firmware is (?:old|out of date)|firmware needs an update/i);
  await expect(dialog.getByRole('button', { name: 'Install current firmware' })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Try again' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Open local Studio' })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Check or update firmware' })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Update card' })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Open the card’s own page' })).toHaveCount(0);
});

test('ready-browser-usb opens the fixed local install screen', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'serial', { configurable: true, value: {} });
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  await page.getByRole('button', { name: 'Inspect card over USB' }).click();

  await expect(page).toHaveURL(/#screen=flash&mode=install$/);
  await expect(page.url()).not.toMatch(/callback|target|url=/i);
});

test('secure iframe escapes to the fixed canonical installer in a new top-level tab', async ({ page, context }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'serial', { configurable: true, value: {} });
  });
  // Same origin as the embedded Studio, so seeding here seeds the frame.
  await page.evaluate(() => {
    localStorage.setItem('lw_chip_card_host', '192.168.18.70');
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({
      version: 1,
      id: 'lw-441bf681feb0',
      name: 'Gallery card',
      hostname: 'gallery-card.local',
      address: '192.168.18.70',
    }));
    const frame = document.createElement('iframe');
    frame.id = 'embedded-studio';
    frame.src = `${location.origin}/#screen=layout`;
    document.body.append(frame);
  });
  const studio = page.frameLocator('#embedded-studio');
  await studio.getByRole('button', { name: 'Connect Lightweaver' }).click();
  // The installation door, reached the way it is reachable now — see
  // openInstallationDoor. The frame has its own card link, so the recovery
  // verdict has to be dispatched inside it.
  const studioFrame = page.frames().find(frame => frame !== page.mainFrame() && frame.url().includes('screen=layout'));
  await studioFrame!.evaluate(async linkEvent => {
    const { getSharedCardLink } = await import('/src/lib/cardLink.js');
    getSharedCardLink().dispatch(linkEvent);
  }, { type: 'bridge-lost', reason: 'no-answer', host: '192.168.18.70' });
  await studio.locator('.card-connection-action').waitFor();
  await studio.getByRole('button', { name: 'Inspect card over USB' }).click();
  const escape = studio.getByRole('link', { name: 'Open secure installer' });
  await expect(escape).toHaveAttribute('href', 'https://led.mandalacodes.com/#screen=flash&mode=install');
  await expect(escape).toHaveAttribute('target', 'lightweaver-studio');

  // Serve the canonical installer origin from a hermetic stub so the
  // navigation commits regardless of external network availability — the
  // assertion is about WHERE the escape goes, not the live site.
  await context.route('https://led.mandalacodes.com/**', route => route.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><title>Lightweaver installer</title>',
  }));
  const opened = context.waitForEvent('page');
  await escape.click();
  const installer = await opened;
  await expect.poll(() => installer.url()).toBe('https://led.mandalacodes.com/#screen=flash&mode=install');
  await installer.close();
});

test('desktop Bridge launch persists the project and commissioning flow without inferring failure from elapsed time', async ({ page, context }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'serial', { configurable: true, value: undefined });
    (window as any).__lwBridgeUrls = [];
    (window as any).__LW_BRIDGE_NAVIGATE_FOR_TEST__ = (url: string) => (window as any).__lwBridgeUrls.push(url);
  });
  await seedRememberedCard(page);
  await projectAction(page, 'New project');
  await openInstallationDoor(page);
  await expect(actionRegion(page)).toHaveAttribute('data-action-id', 'launch-native-bridge');
  await page.getByRole('button', { name: 'Open Lightweaver Bridge' }).click();
  await expect(actionRegion(page)).toContainText('Waiting for Lightweaver Bridge');
  await expect.poll(() => page.evaluate(() => Boolean(localStorage.getItem('lw_autosave_v3')))).toBe(true);
  await expect.poll(async () => (await activeCommissioning(page))?.stage).toBe('install-safely');
  const urls = await page.evaluate(() => (window as any).__lwBridgeUrls);
  expect(urls).toHaveLength(1);
  expect(urls[0]).toMatch(/^lightweaver:\/\/run\?operation=install-current-release&nonce=[A-Za-z0-9_-]{43}&version=1$/);
  await page.waitForTimeout(4100);
  await expect(actionRegion(page)).toHaveAttribute('data-action-id', 'launch-native-bridge');
  await expect(actionRegion(page)).toContainText('Waiting for Lightweaver Bridge');

  const peer = await context.newPage();
  await peer.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  const writeRace = target => target.evaluate(async () => {
    const { beginCardCommissioning, writeCardCommissioning } = await import('/src/lib/cardCommissioningFlow.js');
    const suffix = window.name || (window.name = crypto.randomUUID().replaceAll('-', '').slice(0, 16));
    const flowId = `flow-race-${suffix}`;
    const flow = (await import('/src/lib/cardCommissioningFlow.js')).readCardCommissioning({ flowId }) || beginCardCommissioning({
      source: 'web-serial', operation: 'install-current-release', projectRevision: 1,
      flowId,
      projectRecord: { id: `record-${suffix}`, updatedAt: Date.now(), project: { version: 3, id: `project-${suffix}`, name: 'Race', layout: { strips: [], patchBoard: null, wiring: null }, devices: { standaloneController: {} } } },
    });
    return writeCardCommissioning(flow, { locks: null });
  });
  for (let iteration = 0; iteration < 10; iteration += 1) {
    await Promise.all([writeRace(page), writeRace(peer)]);
  }
  const raceFlows = await page.evaluate(() => {
    const registry = JSON.parse(localStorage.getItem('lw_card_commissioning_registry_v2') || '{"flows":{}}');
    return Object.keys(registry.flows).filter(id => id.startsWith('flow-race-'));
  });
  expect(raceFlows).toHaveLength(2);
  for (const mode of ['canonical', 'staged']) {
    const flowId = await page.evaluate(async completionMode => {
      const api = await import('/src/lib/cardCommissioningFlow.js');
      const id = `flow-real-stale-${completionMode}`;
      const projectRecord = { id: `record-${completionMode}`, updatedAt: Date.now(), project: { version: 3, id: `project-${completionMode}`, name: 'Stale', layout: { strips: [], patchBoard: null, wiring: null }, devices: { standaloneController: {} } } };
      let flow = api.beginCardCommissioning({ source: 'web-serial', operation: 'install-current-release', projectRevision: 1, flowId: id, projectRecord });
      flow = api.completeCardInstall(flow, { cardId: 'lw-aabbccddeeff', firmwareVersion: '1.2.3', buildId: 'a'.repeat(40) });
      flow = api.acknowledgeCommissionedCard(flow, { id: 'lw-aabbccddeeff', firmwareVersion: '1.2.3', buildId: 'a'.repeat(40) }).flow;
      await api.writeCardCommissioning(flow, { locks: null });
      return id;
    }, mode);
    const stale = await peer.evaluate(async id => {
      const { readCardCommissioning } = await import('/src/lib/cardCommissioningFlow.js');
      return readCardCommissioning({ flowId: id });
    }, flowId);
    await page.evaluate(async ({ id, completionMode }) => {
      const api = await import('/src/lib/cardCommissioningFlow.js');
      const current = api.readCardCommissioning({ flowId: id });
      let completed;
      if (completionMode === 'canonical') {
        const evidence = api.adaptCardRestorationReadback({ method: 'GET', endpoint: '/api/firmware-info', response: { cardId: current.expectedCard.id, firmwareVersion: current.expectedCard.firmwareVersion, buildId: current.expectedCard.buildId, projectRevision: current.project.revision, projectFingerprint: current.project.fingerprint, productionJobDigest: '' } });
        completed = api.markCardProjectRestored(current, evidence);
      } else {
        const wiring = await import('/src/lib/cardWiringSafety.js');
        const status = wiring.normalizeCardWiringStatus({ ok: true, state: 'staged', activationId: 'candidate-real-stale', outputs: [] });
        const candidate = await wiring.getCardWiringStatus({ transport: 'bridge', bridgeRequestImpl: async () => ({
          ok: true,
          state: 'staged',
          activationId: 'candidate-real-stale',
          outputs: [],
          candidateOutputs: [{
            id: 'out-a',
            pin: 16,
            pixels: 1,
            segments: [{ id: 'pixel-a', count: 1, direction: 'forward' }],
          }],
          wiringRevision: 1,
          wiringDigest: 'd'.repeat(64),
          ledType: 'WS2815',
          colorOrder: 'RGB',
          maxMilliamps: 100,
          cardId: current.expectedCard.id,
          firmwareVersion: current.expectedCard.firmwareVersion,
          buildId: current.expectedCard.buildId,
          projectRevision: current.project.revision,
          projectFingerprint: current.project.fingerprint,
        }) });
        completed = api.stageCardProjectForPhysicalCheck(current, api.bindCardWiringActivationEvidence(status, candidate));
      }
      await api.writeCardCommissioning(completed, { locks: null });
    }, { id: flowId, completionMode: mode });
    const staleResult = await peer.evaluate(async staleFlow => {
      const { claimCardRestoration } = await import('/src/lib/cardCommissioningFlow.js');
      return claimCardRestoration(staleFlow, { locks: null });
    }, stale);
    expect(staleResult).toEqual({ ok: false, reason: 'stale-flow' });
  }
  await peer.close();
});

test('Bridge launch stops when the commissioning recovery record cannot be saved', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'serial', { configurable: true, value: undefined });
    (window as any).__lwBridgeUrls = [];
    (window as any).__denyCommissioningStorage = false;
    (window as any).__armCommissioningStorageFailure = false;
    const realStorage = window.localStorage;
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get: () => {
        if (!(window as any).__denyCommissioningStorage) return realStorage;
        // Fail only the commissioning write. Bridge launch storage recovers
        // immediately after this single lookup so the RED test distinguishes
        // the ignored false result from a general storage outage.
        (window as any).__denyCommissioningStorage = false;
        return { getItem: (key: string) => realStorage.getItem(key), removeItem: (key: string) => realStorage.removeItem(key) };
      },
    });
    const originalSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      originalSetItem.call(this, key, value);
      if ((window as any).__armCommissioningStorageFailure && key === 'lw_project_active_record_v1') {
        (window as any).__denyCommissioningStorage = true;
        (window as any).__armCommissioningStorageFailure = false;
      }
    };
    (window as any).__LW_BRIDGE_NAVIGATE_FOR_TEST__ = (url: string) => (window as any).__lwBridgeUrls.push(url);
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await seedRememberedCard(page);
  await openInstallationDoor(page);
  await page.evaluate(() => { (window as any).__armCommissioningStorageFailure = true; });
  await page.getByRole('button', { name: 'Open Lightweaver Bridge' }).click();

  await expect.poll(() => page.evaluate(() => (window as any).__lwBridgeUrls.length)).toBe(0);
  await expect(page.getByRole('alert')).toContainText('card recovery state');
  await expect(page.getByRole('alert')).toContainText('Bridge was not opened');
  expect(await page.evaluate(() => (window as any).__lwBridgeUrls)).toHaveLength(0);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('lw_autosave_v3'))).not.toBeNull();
  await page.screenshot({ path: '/tmp/lightweaver-extra-hour/bridge-commissioning-save-blocked.png' });
  await page.getByRole('button', { name: 'Open Lightweaver Bridge' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__lwBridgeUrls.length)).toBe(1);
  await expect.poll(() => page.evaluate(() => Boolean(sessionStorage.getItem('lw_card_commissioning_active_v2')))).toBe(true);
});

test('mobile handoff stays passive', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'serial', { configurable: true, value: undefined });
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Mozilla/5.0 (Linux; Android 14) Mobile' });
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Linux armv8l' });
  });
  await seedRememberedCard(page);
  await openInstallationDoor(page);
  await expect(actionRegion(page)).toHaveAttribute('data-action-id', 'handoff-supported-device');
  await expect(actionRegion(page).locator('.card-connection-actions').getByRole('button')).toHaveCount(0);
});

test('missing native Bridge does not expose an unsigned download', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'serial', { configurable: true, value: undefined });
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  await dispatchCardLinkEvent(page, { type: 'bridge-lost', reason: 'native-bridge-missing' });
  await expect(actionRegion(page)).toHaveAttribute('data-action-id', 'install-native-bridge');
  await expect(actionRegion(page)).toContainText(/signed installer is not yet available/i);
  await expect(actionRegion(page).getByRole('link')).toHaveCount(0);
});

test('Bridge return does not call a successful POST independent restoration proof', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'serial', { configurable: true, value: undefined });
    (window as any).__LW_BRIDGE_NAVIGATE_FOR_TEST__ = () => {};
    (window as any).__commissioningPushes = [];
    (window as any).__LW_PUSH_COMMISSIONING_PROJECT_FOR_TEST__ = async (runtimePackage: unknown, options: unknown) => {
      (window as any).__commissioningPushes.push({ runtimePackage, options });
      return { ok: true, saved: true };
    };
  });
  await seedRememberedCard(page);
  await openInstallationDoor(page);
  await forgetRememberedCard(page);
  await page.getByRole('button', { name: 'Open Lightweaver Bridge' }).click();

  await deliverBridgeResult(page);
  await expect(page.getByRole('heading', { name: 'Set up card' })).toBeVisible();
  for (const label of ['Connect card', 'Install safely', 'Set up card', 'Check lights']) {
    await expect(page.getByRole('listitem').filter({ hasText: label })).toBeVisible();
  }
  await page.waitForTimeout(4100);
  await expect(page.getByRole('heading', { name: 'Set up card' })).toBeVisible();
  await page.getByRole('button', { name: 'I’ve joined Lightweaver-FEB0', exact: true }).click();

  // The join click persists networkState 'setup-joined' asynchronously, and the
  // commissioning panel only computes its identity check once that has landed.
  // Dispatching a card into the gap loses the verification silently, which is a
  // flake under host load rather than a failure. Wait for the write.
  await expect.poll(async () => (await activeCommissioning(page))?.networkState).toBe('setup-joined');
  await dispatchCardLinkEvent(page, {
    type: 'card-verified', via: 'bridge', host: 'lightweaver.local',
    card: { id: 'lw-222222222222', firmwareVersion: '1.2.3', buildId: 'a'.repeat(40) },
    readiness: readyStatus('lw-222222222222', { firmwareVersion: '1.2.3' }),
  });
  await expect(page.getByRole('dialog')).toContainText(/expected lw-441bf681feb0, but lw-222222222222 answered/i);

  await dispatchCardLinkEvent(page, {
    type: 'card-verified', via: 'bridge', host: 'lightweaver.local',
    card: { id: 'lw-441bf681feb0', firmwareVersion: '1.2.2', buildId: 'a'.repeat(40) },
    readiness: readyStatus('lw-441bf681feb0', { firmwareVersion: '1.2.2' }),
  });
  await expect(page.getByRole('dialog')).toContainText(/expected firmware 1.2.3/i);

  await dispatchCardLinkEvent(page, {
    type: 'card-verified', via: 'bridge', host: 'lightweaver.local',
    card: { id: 'lw-441bf681feb0', firmwareVersion: '1.2.3', buildId: 'b'.repeat(40) },
    readiness: readyStatus('lw-441bf681feb0', { firmwareVersion: '1.2.3', buildId: 'b'.repeat(40) }),
  });
  await expect(page.getByRole('dialog')).toContainText(/build does not match/i);

  // A direct verification may begin its fresh status read as soon as the link
  // event arrives. Install that response before dispatching the valid card.
  await page.route('**/api/status', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(finalStationStatus('lw-441bf681feb0', { firmwareVersion: '1.2.3' })),
  }));
  await dispatchCardLinkEvent(page, {
    type: 'card-verified', via: 'direct', host: 'lightweaver.local',
    card: { id: 'lw-441bf681feb0', firmwareVersion: '1.2.3', buildId: 'a'.repeat(40) },
    readiness: finalStationStatus('lw-441bf681feb0', { firmwareVersion: '1.2.3' }),
  });
  await expect(page.getByRole('button', { name: 'Restore saved project' })).toBeEnabled();
  await page.getByRole('button', { name: 'Restore saved project' }).click();
  await expect(page.getByRole('heading', { name: 'Set up card' })).toBeVisible();
  await expect.poll(
    () => page.evaluate(() => (window as any).__commissioningPushes.length),
    { timeout: 15_000 },
  ).toBe(1);
  await expect(page.getByRole('alert')).toContainText(/independent.*(?:read-back|firmware and project evidence|evidence is inconclusive)|not marked.*restored/i);
  const pushedIdentity = await page.evaluate(() => {
    const config = (window as any).__commissioningPushes[0].runtimePackage.config;
    return {
      projectRevision: config.projectRevision,
      projectFingerprint: config.projectFingerprint,
      productionJobId: config.productionJobId,
      productionJobDigest: config.productionJobDigest,
      wiringRevision: config.wiringRevision,
      wiringDigest: config.wiringDigest,
    };
  });
  const active = await activeCommissioning(page);
  expect(pushedIdentity).toEqual({
    projectRevision: active?.project?.revision,
    projectFingerprint: active?.project?.fingerprint,
    productionJobId: undefined,
    productionJobDigest: undefined,
    wiringRevision: 1,
    wiringDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
  });

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.setItem('lw_card_identity_v1', JSON.stringify({
    version: 1, id: 'lw-441bf681feb0', firmwareVersion: '1.2.3', buildId: 'a'.repeat(40),
  })));
  await expect.poll(() => page.evaluate(() => (window as any).__commissioningPushes.length)).toBe(0);
  await expect(page.getByRole('heading', { name: 'Set up card' })).toBeVisible();
  await dispatchCardLinkEvent(page, {
    type: 'card-verified', via: 'direct', host: 'lightweaver.local',
    card: { id: 'lw-441bf681feb0', firmwareVersion: '1.2.3', buildId: 'a'.repeat(40) },
    readiness: finalStationStatus('lw-441bf681feb0', { firmwareVersion: '1.2.3' }),
  });
  await page.evaluate(() => {
    (window as any).__LW_READ_COMMISSIONING_EVIDENCE_FOR_TEST__ = async () => {
      const registry = JSON.parse(localStorage.getItem('lw_card_commissioning_registry_v2') || '{"flows":{}}');
      const flowId = sessionStorage.getItem('lw_card_commissioning_active_v2') || '';
      const flow = registry.flows?.[flowId]?.flow;
      return { cardId: flow.expectedCard.id, firmwareVersion: flow.expectedCard.firmwareVersion, buildId: flow.expectedCard.buildId, projectRevision: flow.project.revision, projectFingerprint: flow.project.fingerprint, productionJobDigest: flow.project.productionJobDigest };
    };
  });
  await page.getByRole('button', { name: 'Restore saved project' }).click();
  await expect(page.getByRole('heading', { name: 'Check lights' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as any).__commissioningPushes.length)).toBe(0);
});

test('a staged GPIO restoration stops at the Check lights handoff without legacy full-white output', async ({ page }) => {
  await page.route('http://lightweaver.local/api/wiring/status', async route => {
    const flow = await activeCommissioning(page);
    const prepared = await page.evaluate(() => (window as any).__preparedCommissioningConfig);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
      app: 'Lightweaver', ok: true, state: 'staged', activationId: 'candidate-safe-7', outputs: [{ pin: 18, pixels: 44 }],
      candidateOutputs: prepared.led.outputs,
      cardId: 'lw-441bf681feb0', firmwareVersion: '1.2.3', buildId: 'a'.repeat(40),
      projectRevision: flow?.project?.revision, projectFingerprint: flow?.project?.fingerprint,
      wiringRevision: prepared.wiringRevision, wiringDigest: prepared.wiringDigest,
      ledType: prepared.led.type, colorOrder: prepared.led.colorOrder, maxMilliamps: prepared.led.maxMilliamps,
    }) });
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'serial', { configurable: true, value: undefined });
    (window as any).__LW_BRIDGE_NAVIGATE_FOR_TEST__ = () => {};
    (window as any).__LW_PUSH_COMMISSIONING_PROJECT_FOR_TEST__ = async (runtimePackage: any) => {
      (window as any).__preparedCommissioningConfig = runtimePackage.config;
      const { normalizeCardWiringStatus } = await import('/src/lib/cardWiringSafety.js');
      return normalizeCardWiringStatus({
        state: 'staged',
        activationId: 'candidate-safe-7',
        currentOutputs: [{ pin: 18, pixels: 44 }],
      });
    };
    (window as any).__LW_READ_COMMISSIONING_EVIDENCE_FOR_TEST__ = async () => {
      throw new Error('The fresh card returned an invalid project fingerprint');
    };
  });
  await seedRememberedCard(page);
  await openInstallationDoor(page);
  await forgetRememberedCard(page);
  await page.getByRole('button', { name: 'Open Lightweaver Bridge' }).click();
  await deliverBridgeResult(page);
  await page.getByRole('button', { name: 'I’ve joined Lightweaver-FEB0', exact: true }).click();
  await dispatchCardLinkEvent(page, {
    type: 'card-verified', via: 'direct', host: 'lightweaver.local',
    card: { id: 'lw-441bf681feb0', firmwareVersion: '1.2.3', buildId: 'a'.repeat(40) },
    readiness: finalStationStatus('lw-441bf681feb0', { firmwareVersion: '1.2.3' }),
  });
  await page.route('**/api/status', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(finalStationStatus('lw-441bf681feb0', { firmwareVersion: '1.2.3' })),
  }));
  await page.getByRole('button', { name: 'Restore saved project' }).click();
  await expect(page.getByRole('heading', { name: 'Check lights' })).toBeVisible();
  await expect(page.getByText(/staged on this exact card/i)).toBeVisible();
  await expect(page.getByText(/test its GPIO wiring before making it permanent/i)).toBeVisible();
  await expect(page.getByRole('button', { name: /Run light check|warm white/i })).toHaveCount(0);
  await expect.poll(async () => (await activeCommissioning(page))?.project?.pendingActivationId).toBe('candidate-safe-7');
  const prepared = await page.evaluate(() => (window as any).__preparedCommissioningConfig);
  await expect.poll(async () => (await activeCommissioning(page))?.project?.pendingWiring).toEqual({
    wiringRevision: prepared.wiringRevision,
    wiringDigest: prepared.wiringDigest,
    ledType: prepared.led.type,
    colorOrder: prepared.led.colorOrder,
    maxMilliamps: prepared.led.maxMilliamps,
    outputs: prepared.led.outputs.map((output: any) => ({
      id: output.id, pin: output.pin, pixels: output.pixels,
      segments: output.segments.map((segment: any) => ({ id: segment.id, count: segment.count, direction: segment.direction })),
    })),
  });
});

test('wrong-card and ordinary no-answer recovery alternate the paired IP and local name before setup-network continuation', async ({ page }) => {
  // On browsers without Web Serial, the bounded Wi-Fi search offers setup
  // Wi-Fi as its recovery route when it cannot reach the paired card.
  await page.addInitScript(() => Object.defineProperty(navigator, 'serial', { configurable: true, value: undefined }));
  await installOpenSpy(page);
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  await dispatchCardLinkEvent(page, { type: 'bridge-lost', reason: 'wrong-card' });
  await expect(actionRegion(page)).toHaveAttribute('data-action-id', 'wrong-card');
  await expect(page.getByRole('button', { name: 'Use this card instead' })).toBeVisible();
  await page.getByRole('button', { name: 'Reconnect expected card' }).click();
  await expect.poll(() => page.evaluate(() => (
    (window as any).__openedUrls.length + (window as any).__cardFetchCalls.length
  ))).toBeGreaterThan(0);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.evaluate(() => {
    localStorage.setItem('lw_chip_card_host', '192.168.18.70');
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({
      version: 1,
      id: 'lw-gallery-card',
      name: 'Gallery card',
      hostname: 'gallery-card.local',
      address: '192.168.18.70',
    }));
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  await dispatchCardLinkEvent(page, { type: 'bridge-lost', reason: 'no-answer', host: '192.168.18.70' });
  await expect(actionRegion(page)).toHaveAttribute('data-action-id', 'recoverable-failure');
  await page.clock.install();
  await page.getByRole('button', { name: 'Look for the card again' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__openedWindows.at(-1))).toMatchObject({
    url: expect.stringContaining('http://gallery-card.local/'),
    target: 'lightweaver-card-bridge',
  });
  await expect.poll(() => page.evaluate(() => localStorage.getItem('lw_chip_card_host'))).toBe('192.168.18.70');

  // An injected link event cannot end the active search. Let its bounded
  // Wi-Fi handoff deadline expire before exercising the next recovery action.
  await page.clock.fastForward(241_000);
  await expect(page.getByRole('alert').filter({ hasText: 'No reply from the card' })).toBeVisible();
  await dispatchCardLinkEvent(page, { type: 'bridge-lost', reason: 'no-answer', host: 'gallery-card.local' });
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
  await page.getByRole('button', { name: 'Join the setup network' }).click();
  await expect(actionRegion(page)).toContainText('name starts with');
  await expect(page.getByRole('button', { name: 'Continue after joining' })).toBeVisible();
  // The "I am not on the setup hotspot, look on the home network" escape. It
  // was labelled 'Try local network again' until 67ebba23, which renamed it and
  // taught it to aim at the commissioning / remembered host instead of one
  // fixed guess. Same affordance, better target — assert the testid too so a
  // future copy pass cannot quietly delete the escape and stay green.
  await expect(page.getByTestId('setup-network-already-on-wifi')).toBeVisible();
  await expect(page.getByRole('button', { name: 'The card is already on my Wi-Fi' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => (
    (window as any).__openedUrls.some((url: string) => url.includes('192.168.4.1'))
  ))).toBe(false);

  await page.getByTestId('setup-network-already-on-wifi').click();
  await expect.poll(() => page.evaluate(() => (window as any).__openedWindows.at(-1))).toMatchObject({
    url: expect.stringContaining('http://192.168.18.70/'),
    target: 'lightweaver-card-bridge',
  });
  await page.clock.fastForward(241_000);
  await expect(page.getByRole('alert').filter({ hasText: 'No reply from the card' })).toBeVisible();
  await dispatchCardLinkEvent(page, { type: 'bridge-lost', reason: 'no-answer', host: 'gallery-card.local' });

  await page.getByRole('button', { name: 'Continue after joining' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__openedWindows.at(-1))).toMatchObject({
    url: expect.stringContaining('http://192.168.4.1/'),
    target: 'lightweaver-card-bridge',
  });
});

test('every unreachable-card state escapes a stale IP through the paired local name', async ({ page }) => {
  await installOpenSpy(page);
  const reasons = ['never-connected', 'card-unreachable', 'bridge-missing', 'card-page-closed', 'card-stopped-answering'];

  for (const reason of reasons) {
    await page.evaluate(() => {
      localStorage.setItem('lw_chip_card_host', '192.168.18.70');
      localStorage.setItem('lw_card_identity_v1', JSON.stringify({
        version: 1,
        id: 'lw-gallery-card',
        name: 'Gallery card',
        hostname: 'gallery-card.local',
        address: '192.168.18.70',
      }));
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
    await dispatchCardLinkEvent(page, { type: 'bridge-lost', reason, host: '192.168.18.70' });
    await page.getByRole('button', { name: /Try again|Look for the card again/ }).click();
    await expect.poll(() => page.evaluate(() => (window as any).__openedWindows.at(-1))).toMatchObject({
      url: expect.stringContaining('http://gallery-card.local/'),
      target: 'lightweaver-card-bridge',
    });
  }
});

test('the observed eight-pixel double flash bypasses stale LAN addresses for customer setup', async ({ page }) => {
  await installOpenSpy(page);
  await page.evaluate(() => {
    localStorage.setItem('lw_chip_card_host', '192.168.18.70');
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({
      version: 1,
      id: 'lw-gallery-card',
      name: 'Gallery card',
      hostname: 'gallery-card.local',
      address: '192.168.18.70',
    }));
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();

  await page.getByRole('button', { name: 'Use Lightweaver setup Wi-Fi' }).click();

  const action = actionRegion(page);
  await expect(action).toContainText('Join the Lightweaver setup network');
  await expect(action).not.toContainText('Lightweaver-XXXX');
  await expect(action).toContainText('name starts with');
  expect(await page.evaluate(() => (window as any).__openedWindows)).toHaveLength(0);

  await page.getByRole('button', { name: 'Continue' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__openedWindows.at(-1))).toMatchObject({
    url: expect.stringContaining('http://192.168.4.1/'),
    target: 'lightweaver-card-bridge',
  });
});

test('setup-network instructions stay in one full-width vertical column', async ({ page }) => {
  for (const width of [320, 390, 900]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => {
      localStorage.clear();
      localStorage.setItem('lw_card_identity_v1', JSON.stringify({
        version: 1,
        id: 'lw-layout-card',
        hostname: 'layout-card.local',
        address: '192.168.18.70',
      }));
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
    await page.getByRole('button', { name: 'Use Lightweaver setup Wi-Fi' }).click();

    const list = actionRegion(page).getByRole('list');
    const geometry = await list.evaluate(element => {
      const listRect = element.getBoundingClientRect();
      const items = [...element.querySelectorAll('li')].map(item => item.getBoundingClientRect());
      return {
        listWidth: listRect.width,
        items: items.map(rect => ({ x: rect.x, y: rect.y, width: rect.width, height: rect.height })),
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      };
    });

    expect(geometry.items).toHaveLength(3);
    for (const item of geometry.items) expect(item.width).toBeGreaterThan(geometry.listWidth - 40);
    expect(geometry.items[1].y).toBeGreaterThanOrEqual(geometry.items[0].y + geometry.items[0].height - 1);
    expect(geometry.items[2].y).toBeGreaterThanOrEqual(geometry.items[1].y + geometry.items[1].height - 1);
    expect(geometry.scrollWidth).toBe(geometry.clientWidth);
  }
});

test('card update uses install when browser USB is usable; safe recovery routes out to Card Home', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'serial', { configurable: true, value: {} });
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  await dispatchCardLinkEvent(page, { type: 'bridge-lost', reason: 'firmware-too-old' });
  await expect(actionRegion(page)).toHaveAttribute('data-action-id', 'needs-card-update');
  await page.getByRole('button', { name: 'Update card' }).click();
  await expect(page).toHaveURL(/#screen=flash&mode=install$/);

  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  // The first scenario deliberately leaves the shared card link in an
  // attention state. Reload before exercising the independent recovery case;
  // otherwise the fused footer correctly routes straight to Setup instead of
  // opening the connection dialog this assertion is about.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  await dispatchCardLinkEvent(page, { type: 'bridge-lost', reason: 'recovery-unconfirmed' });
  await expect(actionRegion(page)).toHaveAttribute('data-action-id', 'needs-safe-recovery');
  // An uncertain operation is a lifecycle question: the panel renders one
  // route-out line and one button to Card Home's recover task — never its own
  // recovery body, browser USB or not.
  await expect(actionRegion(page)).toContainText('Recover the unfinished card operation safely.');
  await expect(page.getByRole('button', { name: 'Start safe recovery' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Continue on Card Home' }).click();
  await expect(page).toHaveURL(/#screen=card&section=setup&task=recover-operation$/);
  await expect(page.getByRole('dialog', { name: 'Connect Lightweaver' })).toHaveCount(0);
});

test('safe recovery without browser USB is the same route-out, never a Bridge remedy', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'serial', { configurable: true, value: undefined });
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  await dispatchCardLinkEvent(page, { type: 'bridge-lost', reason: 'recovery-unconfirmed' });

  await expect(actionRegion(page)).toHaveAttribute('data-action-id', 'needs-safe-recovery');
  await expect(actionRegion(page)).toContainText('Recover the unfinished card operation safely.');
  await expect(page.getByRole('button', { name: 'Open Lightweaver Bridge' })).toHaveCount(0);
  await expect(actionRegion(page)).not.toContainText(/keep the card powered/i);
  await expect(page.getByLabel('Return code from Bridge')).toHaveCount(0);
  await page.getByRole('button', { name: 'Continue on Card Home' }).click();
  await expect(page).toHaveURL(/#screen=card&section=setup&task=recover-operation$/);
});

test('old firmware without browser USB offers the real Bridge update path', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'serial', { configurable: true, value: undefined });
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  await dispatchCardLinkEvent(page, { type: 'bridge-lost', reason: 'firmware-too-old' });

  await expect(actionRegion(page)).toHaveAttribute('data-action-id', 'needs-card-update');
  await expect(actionRegion(page)).toContainText(/Bridge installs the current release/i);
  await expect(page.getByRole('button', { name: 'Open Lightweaver Bridge' })).toBeVisible();
});

test('working setup card gives concise AP guidance and continues through 192.168.4.1', async ({ page }) => {
  await installOpenSpy(page);
  await page.evaluate(() => localStorage.setItem('lw_chip_card_host', '192.168.4.1'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();

  await expect(actionRegion(page)).toHaveAttribute('data-action-id', 'recoverable-failure');
  await expect(actionRegion(page)).not.toContainText('Lightweaver-XXXX');
  await expect(actionRegion(page)).toContainText('name starts with');
  await expect(actionRegion(page)).toContainText(/Power the card, join .*finish Wi-Fi setup on the card page, then return to Studio\./i);
  await expect(actionRegion(page).locator('.card-connection-setup-steps')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'The card is already on my Wi-Fi' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as any).__openedUrls.length)).toBe(0);
  await page.getByRole('button', { name: 'Continue after setup' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__openedUrls[0] || '')).toContain('192.168.4.1');
  await expect.poll(() => page.evaluate(() => (window as any).__openedWindows[0])).toMatchObject({
    target: 'lightweaver-card-bridge',
  });
  expect(await page.evaluate(() => (window as any).__openedWindows[0]?.features || '')).not.toContain('noopener');
});
