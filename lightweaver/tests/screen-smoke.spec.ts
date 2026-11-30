import { test, expect, type Page } from '@playwright/test';
import { blockMainFrameServiceWorkers } from './harness/mainFrameServiceWorkerBlock';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createDefaultProject } from '../src/lib/projectModel.js';
import { cardProjectFingerprint } from '../src/lib/cardProjectResolver.js';
import { MIN_TAP } from './harness/tapSize';
import { installHttpsStudio, installPracticeCardPopup, STUDIO_ORIGIN } from './harness/bridgeTransport';
import { cardState } from './harness/cardStates';
import { createPracticeCard } from './harness/practiceTiming';

// Every primary Studio destination must retain the shared shell controls.
// 'Card' is the single card destination — the old 'Setup' and 'Hardware' rail
// items merged into it (Card Home), so it stands in for both here.
// Pattern Lab is routable at #screen=pattern-lab but not a rail item (same
// shape as Discovery). Do not put a fake rail label here.
const SCREENS = ['Patterns', 'Playlist', 'Layout', 'Show', 'Card'];
const STUDIO_SOURCE_REVISION = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const STUDIO_BUILD_NUMBER = Number(
  execFileSync('git', ['rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim(),
);

function studioMarker(sourceRevision = STUDIO_SOURCE_REVISION, buildNumber = STUDIO_BUILD_NUMBER) {
  return {
    schemaVersion: 1,
    sourceRevision,
    buildId: sourceRevision.slice(0, 12),
    buildNumber,
  };
}

function studioBuildGraph(marker: ReturnType<typeof studioMarker>) {
  const markerText = `${JSON.stringify(marker)}\n`;
  return {
    schemaVersion: 1,
    files: [
      { path: 'assets/freshness-ready.js', bytes: 1, sha256: '1'.repeat(64) },
      { path: 'index.html', bytes: 1, sha256: '2'.repeat(64) },
      {
        path: 'studio-release.json',
        bytes: Buffer.byteLength(markerText),
        sha256: createHash('sha256').update(markerText).digest('hex'),
      },
    ],
  };
}

test.beforeEach(async ({ page }) => {
  await page.route('http://lightweaver.local/**', route => route.abort());
  await page.route('http://192.168.4.1/**', route => route.abort());
});

async function installMatchingProject(page) {
  const project = createDefaultProject();
  const projectFingerprint = cardProjectFingerprint(project);
  await page.addInitScript(savedProject => {
    localStorage.setItem('lw_autosave_v3', JSON.stringify(savedProject));
  }, project);
  return {
    playbackReady: true,
    projectId: project.id,
    projectRevision: 0,
    projectFingerprint,
    piece: { id: project.id },
  };
}

async function installCardPopupMock(page, cardId) {
  const readyProject = await installMatchingProject(page);
  await page.addInitScript(({ id, projectEvidence }) => {
    const cardHost = 'lightweaver.local';
    const originalOpen = window.open.bind(window);
    window.open = ((_url?: string | URL, name?: string) => {
      const popup = originalOpen('about:blank', name);
      if (!popup) return popup;
      Object.defineProperty(popup, 'postMessage', {
        configurable: true,
        value(message: any, targetOrigin: string) {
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
                  ? {
                      cardId: id,
                      cardName: 'Gallery card',
                      firmwareVersion: '1.4.0',
                      buildId: 'a'.repeat(40),
                      projectId: projectEvidence.projectId,
                      projectRevision: projectEvidence.projectRevision,
                      projectFingerprint: projectEvidence.projectFingerprint,
                      outputs: [{ gpio: 16, count: 44 }],
                    }
                  : message.type === 'status' || message.type === 'ping'
                    ? {
                        app: 'Lightweaver', provisioningContractVersion: 1,
                        cardId: id, cardName: 'Gallery card', firmwareVersion: '1.4.0',
                        buildId: 'a'.repeat(40), bootId: 'boot-popup-test', runtimePhase: 'ready',
                        knownGoodProject: true, commandReady: true, outputReady: true,
                        ...projectEvidence,
                        led: { pixels: 44 },
                      }
                  : { ok: true },
              },
            }));
          });
        },
      });
      queueMicrotask(() => {
        window.dispatchEvent(new MessageEvent('message', {
          origin: `http://${cardHost}`,
          source: popup,
          data: {
            app: 'LightweaverCardBridge',
            type: 'ready',
            host: cardHost,
            version: 1,
          },
        }));
      });
      return popup;
    }) as typeof window.open;
  }, { id: cardId, projectEvidence: readyProject });
}

async function dispatchCardLinkEvents(page, events: Record<string, unknown>[]) {
  await page.evaluate(async linkEvents => {
    const { getSharedCardLink } = await import('/src/lib/cardLink.js');
    const link = getSharedCardLink();
    for (const event of linkEvents) {
      const priorBootId = link.getState().validatedBootId;
      link.dispatch(event);
      if (event.type === 'card-verified' && event.readiness?.bootId
        && (!priorBootId || priorBootId === event.readiness.bootId)) link.dispatch(event);
    }
  }, events);
}

function readyStatus(cardId: string, overrides = {}) {
  return {
    app: 'Lightweaver', provisioningContractVersion: 1,
    cardId, firmwareVersion: '1.4.0', buildId: 'a'.repeat(40),
    bootId: 'boot-screen-1', runtimePhase: 'ready', knownGoodProject: true,
    commandReady: true, outputReady: true,
    ...overrides,
  };
}

test('every primary screen exposes the Lightweaver connection control', async ({ page }) => {
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });

  for (const label of SCREENS) {
    await page.locator('.rail-item', { hasText: label }).click();
    await expect(page.getByRole('button', { name: 'Connect Lightweaver' })).toBeVisible();
  }
});

test('footer shows the current Studio build on desktop and phone', async ({ page }) => {
  let markerRequests = 0;
  const pageErrors: string[] = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.route('**/studio-release.json', route => {
    markerRequests += 1;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'cache-control': 'no-store' },
      body: `${JSON.stringify(studioMarker())}\n`,
    });
  });
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(100);
  expect(pageErrors).toEqual([]);
  expect(await page.evaluate(() => navigator.onLine)).toBe(true);
  await expect.poll(() => markerRequests).toBe(1);

  const beacon = page.getByTestId('studio-freshness');
  await expect(beacon).toHaveText(`Studio ${STUDIO_BUILD_NUMBER}`);
  await expect(beacon).toHaveAttribute('title', new RegExp(`revision ${STUDIO_SOURCE_REVISION.slice(0, 12)}`));

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(beacon).toBeVisible();
  const metrics = await page.locator('.status-bar').evaluate(element => ({
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
  }));
  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth);
});

test('new production waits for installer and destructive card operations, flushes autosave, then reloads once', async ({ page }) => {
  let marker = studioMarker();
  let markerRequests = 0;
  await page.route('**/studio-release.json', route => {
    markerRequests += 1;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'cache-control': 'private, no-store' },
      body: `${JSON.stringify(marker)}\n`,
    });
  });
  await page.route('**/studio-build-graph.json', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    headers: { 'cache-control': 'private, no-store' },
    body: `${JSON.stringify(studioBuildGraph(marker))}\n`,
  }));
  await page.route('**/assets/freshness-ready.js', route => route.fulfill({ status: 200, body: 'x' }));
  await page.addInitScript(() => {
    (window as any).__lwFreshnessReloads = [];
    (window as any).__LW_STUDIO_RELOAD_FOR_TEST__ = () => {
      (window as any).__lwFreshnessReloads.push(localStorage.getItem('lw_autosave_v3'));
    };
  });
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('studio-freshness')).toHaveText(`Studio ${STUDIO_BUILD_NUMBER}`);
  await expect.poll(() => markerRequests).toBe(1);
  await page.evaluate(() => {
    localStorage.removeItem('lw_autosave_v3');
    window.dispatchEvent(new CustomEvent('lw-install-active', { detail: { active: true } }));
    window.dispatchEvent(new CustomEvent('lw-hardware-operation-active', { detail: { active: true, operation: 'install-project' } }));
  });

  // The visible identity remains the Studio build that is actually open; the
  // newer target stays in the focusable diagnostic until reload is safe.
  marker = studioMarker('b'.repeat(40), STUDIO_BUILD_NUMBER + 1);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByTestId('studio-freshness')).toHaveText(`Studio ${STUDIO_BUILD_NUMBER}`);
  await expect(page.getByTestId('studio-freshness')).toHaveAttribute(
    'title',
    new RegExp(`Update ready: Build ${STUDIO_BUILD_NUMBER + 1}`),
  );
  expect(await page.evaluate(() => (window as any).__lwFreshnessReloads.length)).toBe(0);

  await page.evaluate(() => window.dispatchEvent(new CustomEvent('lw-install-active', { detail: { active: false } })));
  await page.waitForTimeout(50);
  expect(await page.evaluate(() => (window as any).__lwFreshnessReloads.length)).toBe(0);

  await page.evaluate(() => window.dispatchEvent(new CustomEvent('lw-hardware-operation-active', { detail: { active: false, operation: 'install-project' } })));
  await expect.poll(() => page.evaluate(() => (window as any).__lwFreshnessReloads.length)).toBe(1);
  const saved = await page.evaluate(() => (window as any).__lwFreshnessReloads[0]);
  expect(saved).toBeTruthy();
});

test('invalid or cacheable Studio markers show bounded unknown state without reload', async ({ page }) => {
  await page.route('**/studio-release.json', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: '{broken',
  }));
  await page.addInitScript(() => {
    (window as any).__lwFreshnessReloads = 0;
    (window as any).__LW_STUDIO_RELOAD_FOR_TEST__ = () => { (window as any).__lwFreshnessReloads += 1; };
  });
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('studio-freshness')).toHaveText(`Studio ${STUDIO_BUILD_NUMBER}`);
  await expect(page.getByTestId('studio-freshness')).toHaveAttribute('title', /freshness could not be verified/i);
  expect(await page.evaluate(() => (window as any).__lwFreshnessReloads)).toBe(0);
});

test('connection center starts with one guided card-state question, not an LED quiz', async ({ page }) => {
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });

  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  const dialog = page.getByRole('dialog', { name: 'Connect Lightweaver' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Use Lightweaver setup Wi-Fi' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Find card already on Wi-Fi' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Inspect card over USB' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'My card already lights up' })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Blank or not responding' })).toHaveCount(0);
});

test('an unreachable paired card without a remembered address opens setup-network recovery', async ({ page }) => {
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => {
    localStorage.clear();
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({
      version: 1,
      id: 'lw-remembered-card',
      name: 'Remembered gallery card',
    }));
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('card-link-status')).toContainText('Not connected');

  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  const dialog = page.getByRole('dialog', { name: 'Connect Lightweaver' });
  await expect(dialog).not.toContainText('Lightweaver-XXXX');
  await expect(dialog).toContainText('name starts with');
  await expect(dialog.getByRole('button', { name: 'Continue after joining' })).toBeVisible();
  // The "I am not on the setup hotspot, look on the home network" escape. It
  // was labelled 'Try local network again' until 67ebba23, which renamed it and
  // taught it to aim at the commissioning / remembered host instead of one
  // fixed guess. Same affordance, better target — assert the testid too so a
  // future copy pass cannot quietly delete the escape and stay green.
  await expect(dialog.getByTestId('setup-network-already-on-wifi')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'The card is already on my Wi-Fi' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'My card already lights up' })).toHaveCount(0);
  await expect(dialog).not.toContainText('lw-remembered-card');
});

test('opening while connecting renders the busy flow action directly', async ({ page }) => {
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('button', { name: 'Connect Lightweaver' })).toBeVisible();
  await dispatchCardLinkEvents(page, [{ type: 'connecting', via: 'bridge', host: 'lightweaver.local' }]);

  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  const dialog = page.getByRole('dialog', { name: 'Connect Lightweaver' });
  await expect(dialog.getByRole('heading', { name: 'Connecting to the Lightweaver card' })).toBeVisible();
  await expect(dialog).toContainText('Keep the card powered and leave its page open while Studio checks it.');
  await expect(dialog.getByRole('button', { name: 'Connecting…' })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: 'My card already lights up' })).toHaveCount(0);
});

test('opening after a blocked popup renders the retry action directly', async ({ page }) => {
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('card-link-status')).toBeVisible();
  await dispatchCardLinkEvents(page, [{ type: 'bridge-lost', reason: 'popup-blocked', host: 'lightweaver.local' }]);
  await page.evaluate(async () => {
    const { getSharedCardLink } = await import('/src/lib/cardLink.js');
    getSharedCardLink().dispatch({ type: 'operation-failed' });
  });
  await expect(page.getByTestId('card-link-status')).toHaveAccessibleName(/Needs attention|Save to card/);
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  await expect(page).toHaveURL(/#screen=card&section=setup/);
  await expect(page.getByTestId('card-workspace-heading')).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Connect Lightweaver' })).toHaveCount(0);
});

test('stale pairing offers to take over the card connection', async ({ page }) => {
  await installCardPopupMock(page, 'lw-stale-pairing');
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  const dialog = page.getByRole('dialog', { name: 'Connect Lightweaver' });
  await dispatchCardLinkEvents(page, [{
    type: 'bridge-discovered',
    host: 'lightweaver.local',
    card: { id: 'lw-stale-pairing', name: 'Workshop card' },
    bridgeLifecycle: 4,
  }]);

  await dialog.getByRole('button', { name: 'Connect this card', exact: true }).click();

  await expect(dialog).toContainText('Take over that connection to use the card in this Studio.');
  await expect(dialog.getByRole('button', { name: 'Take over connection' })).toBeVisible();
  await expect(dialog).not.toContainText('belongs to an older bridge host');

  await dialog.getByRole('button', { name: 'Take over connection' }).click();
  await expect.poll(() => page.evaluate(() => (
    JSON.parse(localStorage.getItem('lw_card_identity_v1') || 'null')?.id
  ))).toBe('lw-stale-pairing');
  await expect(page.getByTestId('card-link-status')).toHaveAccessibleName(/Connected/);
});

test('opening with old firmware renders the card update directly', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'serial', { configurable: true, value: {} });
  });
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('button', { name: 'Connect Lightweaver' })).toBeVisible();
  await dispatchCardLinkEvents(page, [{ type: 'bridge-lost', reason: 'firmware-too-old', host: 'lightweaver.local' }]);
  await expect(page.getByTestId('card-link-status')).toHaveAccessibleName(/Needs attention/);
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  await expect(page).toHaveURL(/#screen=card&section=install&intent=update-card$/);
  await expect(page.getByRole('heading', { name: 'Install or update', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Find connected card', exact: true })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Connect Lightweaver' })).toHaveCount(0);
});

test('opening while the card is recovering renders the busy recovery action directly', async ({ page }) => {
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('button', { name: 'Connect Lightweaver' })).toBeVisible();
  await dispatchCardLinkEvents(page, [
    {
      type: 'card-verified',
      via: 'direct',
      host: 'lightweaver.local',
      card: { id: 'lw-recovering-card', name: 'Gallery card', firmwareVersion: '1.4.0', buildId: 'a'.repeat(40) },
      readiness: readyStatus('lw-recovering-card'),
    },
    { type: 'operation-recovering' },
  ]);
  await expect(page.getByTestId('card-link-status')).toContainText('Recovering');
  await page.getByTestId('card-link-status').click();
  await expect(page.getByRole('button', { name: 'Continue in Setup' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'My card already lights up' })).toHaveCount(0);
});

async function openStoredSetupNetwork(page: Page, baseURL: string, screen: 'layout' | 'patterns') {
  const host = '192.168.4.1';
  const cardId = 'lw-aabbccddeeff';
  const card = createPracticeCard(cardState('playing'), { timing: 'fast', cardId }).card;
  await installHttpsStudio(page, baseURL);
  await page.context().route(`http://${host}/api/**`, route => route.abort('connectionrefused'));
  const popup = await installPracticeCardPopup(page, card, { hosts: [host] });
  await page.addInitScript(host => localStorage.setItem('lw_chip_card_host', host), host);
  await page.goto(`${STUDIO_ORIGIN}/#screen=${screen}`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  return { host, cardId, card, popup, dialog: page.getByRole('dialog', { name: 'Connect Lightweaver' }) };
}

test('working setup card gives one concise AP path before continuing through the setup host', async ({ page, baseURL }) => {
  const { host, cardId, card, popup, dialog } = await openStoredSetupNetwork(page, baseURL!, 'layout');
  await expect(dialog).not.toContainText('Lightweaver-XXXX');
  await expect(dialog).toContainText('name starts with');
  await expect(dialog).toContainText(/Power the card, join .*finish Wi-Fi setup on the card page, then return to Studio\./i);
  await expect(dialog.locator('.card-connection-setup-steps')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'The card is already on my Wi-Fi' })).toBeVisible();
  expect(page.context().pages()).toEqual([page]);
  expect(popup.navigations).toEqual([]);

  const [cardPage] = await Promise.all([
    page.waitForEvent('popup'),
    dialog.getByRole('button', { name: 'Continue after setup', exact: true }).click(),
  ]);
  await expect(cardPage).toHaveURL(/^http:\/\/192\.168\.4\.1\//);
  await expect.poll(() => popup.navigations[0]?.host).toBe(host);
  await expect.poll(() => popup.relays.some(relay => relay.type === 'status')).toBe(true);
  await expect(dialog.getByText(cardId, { exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Connect this card', exact: true })).toBeVisible();
  expect(page.context().pages()).toEqual([page, cardPage]);
  expect(popup.navigations.every(navigation => navigation.host === host)).toBe(true);
  expect(await page.evaluate(() => localStorage.getItem('lw_card_identity_v1'))).toBeNull();
  expect(card.requests.filter(request => !['GET', 'OPTIONS'].includes(request.method))).toEqual([]);
});

test('working-card search uses the direct route and waits for explicit pairing', async ({ page }) => {
  const readyProject = await installMatchingProject(page);
  const card = createPracticeCard(cardState('playing'), { timing: 'fast' }).card;
  const popup = await installPracticeCardPopup(page, card, { shouldServe: () => false });
  let allowDirect = false;
  const directRequests: string[] = [];
  const directCard = {
    ...readyStatus('lw-direct-card', { bootId: 'boot-direct-card', ...readyProject }),
    cardName: 'Direct card', led: { pixels: 44 }, source: 'internal-flash',
    wiringRevision: 4, wiringDigest: 'deadbeef',
  };
  for (const endpoint of ['status', 'firmware-info']) {
    await page.route(`http://lightweaver.local/api/${endpoint}`, route => {
      if (!allowDirect) return route.abort();
      directRequests.push(route.request().method());
      return route.fulfill({ json: directCard });
    });
  }
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });

  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  const dialog = page.getByRole('dialog', { name: 'Connect Lightweaver' });
  const find = dialog.getByRole('button', { name: 'Find card already on Wi-Fi' });
  await expect(find).toBeVisible();
  allowDirect = true;
  await find.click();
  await expect(dialog.getByText(directCard.cardId, { exact: true })).toBeVisible();
  const pair = dialog.getByRole('button', { name: 'Connect this card', exact: true });
  await expect(pair).toBeVisible();
  expect(directRequests).toContain('GET');
  expect(popup.navigations).toEqual([]);
  expect(await page.evaluate(() => localStorage.getItem('lw_card_identity_v1'))).toBeNull();
  await expect(page.getByTestId('card-link-status')).not.toHaveAccessibleName(/Connected/);

  await pair.click();
  await expect(dialog.getByRole('button', { name: 'Done', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(page.getByRole('button', { name: /Direct card.*Connected/i })).toBeVisible();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('lw_card_identity_v1') || 'null')?.id)).toBe(directCard.cardId);
  expect(directRequests.every(method => method === 'GET')).toBe(true);
  expect(popup.navigations).toEqual([]);
});

test('background direct discovery stays unpaired until an explicit one-tap pair', async ({ page }) => {
  const readyProject = await installMatchingProject(page);
  // Establish the unpaired origin before its first document starts. Clearing
  // after navigation races the initial mocked status probe, which can finish
  // against the outgoing page and repopulate identity before the reload.
  await page.addInitScript(() => localStorage.removeItem('lw_card_identity_v1'));
  const passiveCard = {
    ...readyStatus('lw-passive-card', { bootId: 'boot-passive-card', ...readyProject }),
    cardName: 'Passive card', led: { pixels: 44 }, source: 'internal-flash',
    wiringRevision: 4, wiringDigest: 'deadbeef',
  };
  await page.route('http://lightweaver.local/api/status', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(passiveCard),
  }));
  await page.route('http://lightweaver.local/api/firmware-info', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(passiveCard),
  }));
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });

  await expect.poll(() => page.evaluate(() => localStorage.getItem('lw_card_identity_v1'))).toBeNull();
  // A reachable-but-unpaired card is actionable, never green "Connected".
  await expect(page.getByTestId('card-link-status')).not.toHaveAccessibleName(/Connected/);
  await expect(page.getByTestId('card-link-status')).toHaveAccessibleName(/Found . pair/);

  // The owner's one tap on "Found — pair" is the explicit pair
  // (simpler-journeys C5): no dialog, no "Use this card instead".
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('lw_card_identity_v1') || 'null')?.id)).toBe('lw-passive-card');
  await expect(page.getByRole('dialog', { name: 'Connect Lightweaver' })).toHaveCount(0);
  await expect(page.getByTestId('card-link-status')).toHaveAccessibleName(/Connected/);
});

test('direct wrong-card adoption is explicit and reverifies before Connected', async ({ page }) => {
  const readyProject = await installMatchingProject(page);
  const expectedId = 'lw-direct-expected';
  const discovered = {
    ...readyStatus('lw-direct-found', { bootId: 'boot-direct-found', ...readyProject }),
    cardName: 'Found direct card', source: 'internal-flash',
    wiringRevision: 4, wiringDigest: 'deadbeef',
  };
  await page.addInitScript(cardId => localStorage.setItem('lw_card_identity_v1', JSON.stringify({
    version: 1, id: cardId, name: 'Expected direct card', hostname: 'lightweaver',
  })), expectedId);
  let releaseRead!: () => void;
  const heldVerification = new Promise<void>(resolve => { releaseRead = resolve; });
  let holdVerification = false;
  let verificationReads = 0;
  const writes: string[] = [];
  await page.route('http://lightweaver.local/api/**', async route => {
    const request = route.request();
    if (request.method() !== 'GET' && request.method() !== 'OPTIONS') writes.push(request.method());
    const isStatus = new URL(request.url()).pathname === '/api/status';
    if (holdVerification && isStatus) {
      verificationReads += 1;
      await heldVerification;
    }
    return route.fulfill({ json: discovered });
  });
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });

  const storedCardId = () => page.evaluate(() => JSON.parse(localStorage.getItem('lw_card_identity_v1') || 'null')?.id);
  const status = page.getByTestId('card-link-status');
  await expect(status).toHaveAccessibleName(/Wrong card/);
  await status.click();
  const dialog = page.getByRole('dialog', { name: 'Connect Lightweaver' });
  await expect(dialog).toContainText('Found direct card');
  expect(await storedCardId()).toBe(expectedId);

  holdVerification = true;
  try {
    await dialog.getByRole('button', { name: 'Use this card instead' }).click();
    await expect.poll(() => verificationReads).toBeGreaterThan(0);
    expect(await storedCardId()).toBe(expectedId);
    await expect(status).not.toHaveAccessibleName(/Connected/);
    expect(writes).toEqual([]);
  } finally {
    releaseRead();
  }
  await expect.poll(storedCardId).toBe(discovered.cardId);
  await expect.poll(() => verificationReads).toBeGreaterThanOrEqual(2);
  await expect(status).toHaveAccessibleName(/Connected/);
  expect(writes).toEqual([]);
});

test('a paired card reporting a factory status surfaces "Needs project", not green', async ({ page }) => {
  // The card is paired (identity persisted) and reachable — so the write guard
  // would pass — but it answers with a factory/blank status. The footer must
  // say "Needs project" and route the user to install, never plain "Connected".
  await page.route('http://lightweaver.local/api/status', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      app: 'Lightweaver', provisioningContractVersion: 1,
      cardId: 'lw-blank-card', cardName: 'Blank card', firmwareVersion: '1.4.0',
      buildId: 'a'.repeat(40), bootId: 'boot-blank', runtimePhase: 'factory',
      knownGoodProject: false, commandReady: false, outputReady: false,
      mode: 'factory-flash', source: 'defaults', wiringRevision: 0, wiringDigest: '',
    }),
  }));
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => {
    localStorage.clear();
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({
      version: 1, id: 'lw-blank-card', name: 'Blank card', hostname: 'lightweaver',
    }));
  });
  await page.reload({ waitUntil: 'domcontentloaded' });

  const status = page.getByTestId('card-link-status');
  await expect(status).toHaveAccessibleName(/Needs project/);
  await expect(status).not.toHaveAccessibleName(/· Connected/);

  await status.click();
  await expect(page).toHaveURL(/#screen=card&section=setup/);
  await expect(page.getByTestId('card-workspace-heading')).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Connect Lightweaver' })).toHaveCount(0);
});

test('card status control distinguishes verifying, blank, and command-ready states', async ({ page }) => {
  const readyProject = await installMatchingProject(page);
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  const card = { id: 'lw-status-card', name: 'Status card' };
  await page.unroute('http://lightweaver.local/**');
  await page.route('http://lightweaver.local/**', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ cardId: card.id, cardName: card.name }),
  }));
  await page.evaluate(pairedCard => {
    localStorage.clear();
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({
      version: 1,
      ...pairedCard,
      hostname: 'lightweaver',
    }));
    localStorage.setItem('lw_chip_card_host', 'lightweaver.local');
  }, card);
  await page.reload({ waitUntil: 'domcontentloaded' });

  const status = page.getByTestId('card-link-status');
  await expect(status).toHaveAttribute('data-lifecycle-state', 'verifying');
  await expect(status).toHaveAccessibleName(/Checking card/);
  await expect(status).not.toHaveClass(/is-connected/);

  await dispatchCardLinkEvents(page, [{
    type: 'card-verified', via: 'bridge', host: 'lightweaver.local', card,
    blank: true,
    readiness: {
      app: 'Lightweaver', provisioningContractVersion: 1,
      cardId: card.id, firmwareVersion: '1.4.0', buildId: 'a'.repeat(40),
      bootId: 'boot-factory', runtimePhase: 'factory', knownGoodProject: false,
      commandReady: false, outputReady: false, mode: 'factory-flash', source: 'defaults',
    },
  }]);
  await expect(status).toHaveAccessibleName(/Needs project/);
  await expect(status).not.toHaveClass(/is-connected/);

  const readyEvent = {
    type: 'card-verified', via: 'bridge', host: 'lightweaver.local', card,
    blank: false,
    readiness: readyStatus(card.id, { bootId: 'boot-ready', ...readyProject }),
  };
  await dispatchCardLinkEvents(page, [readyEvent, readyEvent]);
  await expect(status).toHaveAccessibleName(/Status card.*Connected/);
  await expect(status).toHaveClass(/is-connected/);
});

test('blank-card choice reaches Flash install when Web Serial is supported', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'serial', { configurable: true, value: {} });
  });
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });

  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  await page.getByRole('button', { name: 'Inspect card over USB' }).click();
  await expect(page).toHaveURL(/#screen=flash&mode=install$/);
  await expect(page.getByRole('dialog', { name: 'Connect Lightweaver' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Install Lightweaver' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Find connected card' })).toBeVisible();
});

test('connection details reject public hosts and resync before reopening', async ({ page }) => {
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });

  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  await page.getByText('Connection details', { exact: true }).click();
  const host = page.getByLabel('Card hostname');
  await host.fill('example.com');
  await page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('local Lightweaver hostname');
  await expect.poll(() => page.evaluate(() => localStorage.getItem('lw_chip_card_host'))).not.toBe('example.com');
  expect(page.context().pages()).toEqual([page]);

  await page.getByRole('button', { name: 'Close connection center' }).click();
  await page.evaluate(() => {
    localStorage.setItem('lw_chip_card_host', '192.168.4.1');
    window.dispatchEvent(new CustomEvent('lightweaver-card-host-changed'));
  });
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  await page.getByText('Connection details', { exact: true }).click();
  await expect(page.getByLabel('Card hostname')).toHaveValue('192.168.4.1');
});

test('status control announces state and dialog expansion', async ({ page }) => {
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });
  const status = page.getByTestId('card-link-status');
  await expect(status).toHaveAccessibleName(/Not connected/);
  await expect(status).toHaveAttribute('aria-expanded', 'false');
  await expect(status).toHaveAttribute('aria-controls', 'card-connection-center');
  await status.click();
  await expect(status).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');
  await expect(status).toHaveAttribute('aria-expanded', 'false');

  await dispatchCardLinkEvents(page, [{ type: 'connecting', via: 'bridge', host: 'lightweaver.local' }]);
  await expect(status).toHaveAccessibleName(/Connecting/);
  await dispatchCardLinkEvents(page, [{ type: 'bridge-lost', reason: 'popup-blocked', host: 'lightweaver.local' }]);
  await expect(status).toHaveAccessibleName(/Needs attention/);
});

for (const width of [641, 768, 900]) {
  test(`connected footer remains usable without overflow at ${width}px`, async ({ page }) => {
    const project = createDefaultProject();
    const projectFingerprint = cardProjectFingerprint(project);
    await page.addInitScript(savedProject => {
      localStorage.setItem('lw_autosave_v3', JSON.stringify(savedProject));
    }, project);
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => localStorage.clear());
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('card-link-status')).toBeVisible();
    await dispatchCardLinkEvents(page, [{
      type: 'card-verified',
      via: 'bridge',
      host: 'lightweaver.local',
      card: {
        id: 'lw-responsive-card',
        name: 'Responsive gallery card',
        pixelCount: 440,
        gpioSummary: 'GPIO 16 · 220, GPIO 17 · 220',
        firmwareVersion: '1.4.0',
        buildId: 'responsive-build',
      },
      readiness: readyStatus('lw-responsive-card', {
        buildId: 'responsive-build',
        playbackReady: true,
        projectId: project.id,
        projectRevision: 0,
        projectFingerprint,
        piece: { id: project.id },
      }),
    }]);
    await expect(page.getByTestId('card-link-status')).toHaveAccessibleName(/Connected/);
    await expect(page.locator('.card-status-summary')).toHaveCount(0);
    await expect(page.locator('.status-bar')).not.toContainText(/GPIO|firmware 1\.4\.0|440 pixels/);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}

// Was 'blank-card choice explains the supported-device handoff when install is
// unsupported', written against the LED-condition quiz that always offered
// "Blank or not responding". 40c08165 retired the quiz and gated the USB door
// on Web Serial, so on a device that cannot flash, the blank-card choice is no
// longer offered at all — connect-simple.spec.ts holds the rule that exactly
// ONE next action appears here. What that test was really protecting is that
// such an owner is not dead-ended, so that is what this asserts now.
test('a device that cannot install firmware is routed to the setup network, not a dead end', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'serial', { configurable: true, value: undefined });
  });
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });

  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  const dialog = page.getByRole('dialog', { name: 'Connect Lightweaver' });
  await dialog.getByRole('button', { name: 'Use Lightweaver setup Wi-Fi' }).click();

  // The one offered door has to actually open onto steps the owner can follow.
  await expect(dialog.getByRole('heading', { name: 'Join the Lightweaver setup network' })).toBeVisible();
  await expect(dialog).toContainText('name starts with');
  await expect(dialog.getByRole('button', { name: 'Continue after joining' })).toBeVisible();
  await expect(dialog.getByTestId('setup-network-already-on-wifi')).toBeVisible();
});

test('Escape closes the connection center and restores focus', async ({ page }) => {
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });

  const trigger = page.getByRole('button', { name: 'Connect Lightweaver' });
  await trigger.click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Connect Lightweaver' })).toHaveCount(0);
  await expect(trigger).toBeFocused();

  await trigger.click();
  await page.locator('.topbar').click({ position: { x: 300, y: 20 } });
  await expect(page.getByRole('dialog', { name: 'Connect Lightweaver' })).toHaveCount(0);
  await expect(trigger).not.toBeFocused();
});

test('wrong-card recovery only adopts after the explicit secondary action', async ({ page }) => {
  await installCardPopupMock(page, 'lw-found-card');
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => {
    localStorage.clear();
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({
      version: 1,
      id: 'lw-expected-card',
      name: 'Expected card',
    }));
  });
  await page.reload({ waitUntil: 'domcontentloaded' });

  await page.evaluate(async () => {
    const { connectCardLink } = await import('/src/lib/cardLink.js');
    (window as any).__connectCardLinkForWrongCardTest = connectCardLink;
  });
  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  await page.evaluate(() => {
    (window as any).__connectCardLinkForWrongCardTest('lightweaver.local');
  });
  await expect(page.getByRole('button', { name: 'Use this card instead' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('lw_card_identity_v1') || 'null')?.id)).toBe('lw-expected-card');
  await page.getByRole('button', { name: 'Use this card instead' }).click();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('lw_card_identity_v1') || 'null')?.id)).toBe('lw-found-card');
});

test('mobile connection sheet fits without horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });

  await page.getByRole('button', { name: 'Connect Lightweaver' }).click();
  const dialog = page.getByRole('dialog', { name: 'Connect Lightweaver' });
  const metrics = await dialog.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return {
      left: rect.left,
      right: rect.right,
      bottom: rect.bottom,
      pageScrollWidth: document.documentElement.scrollWidth,
      pageClientWidth: document.documentElement.clientWidth,
    };
  });
  expect(metrics.left).toBeGreaterThanOrEqual(0);
  expect(metrics.right).toBeLessThanOrEqual(390);
  expect(metrics.bottom).toBeLessThanOrEqual(844);
  expect(metrics.pageScrollWidth).toBe(metrics.pageClientWidth);

  const interactiveTargets = [
    dialog.getByRole('button', { name: 'Close connection center' }),
    dialog.getByRole('button', { name: 'Use Lightweaver setup Wi-Fi' }),
    dialog.getByText('Connection details', { exact: true }),
  ];
  for (const target of interactiveTargets) {
    expect((await target.boundingBox())?.height).toBeGreaterThanOrEqual(MIN_TAP);
  }
  await dialog.getByText('Connection details', { exact: true }).click();
  expect((await dialog.getByLabel('Card hostname').boundingBox())?.height).toBeGreaterThanOrEqual(MIN_TAP);
  expect((await dialog.getByRole('button', { name: 'Save', exact: true }).boundingBox())?.height).toBeGreaterThanOrEqual(MIN_TAP);
});

test('layout opens with the primitive-first starter', async ({ page }) => {
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });

  const picker = page.getByTestId('layout-primitive-picker');
  await expect(picker).toBeVisible();
  await expect(picker.getByRole('button', { name: 'Line', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(picker.getByRole('button', { name: 'Circle', exact: true })).toBeVisible();
  await expect(picker.getByRole('button', { name: 'Square', exact: true })).toBeVisible();
  await expect(picker.getByRole('button', { name: 'Free draw', exact: true })).toBeVisible();
  await expect(page.locator('.la-strip-row')).toHaveCount(0);
  await expect(page.locator('path[data-strip-path]')).toHaveCount(0);
  await expect(page.getByText('Default two-circle hardware')).toHaveCount(0);
});

test('settings screen prioritizes card setup and keeps raw config advanced', async ({ page }) => {
  await page.goto('/#screen=card&section=settings', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });

  // The old dedicated "Ready to save to card" / "Card setup" / "Studio
  // project" copy and the .lw-chip-* card-summary classes no longer exist —
  // Settings (src/v3/lw-settings.jsx) is a full mockup-style options page
  // now, not a card-save-first wizard. "Card connection" is the section that
  // carries the same job (getting a setup written to the card).
  await expect(page.getByText('Card connection')).toBeVisible();
  await expect(page.getByTestId('settings-ring-summary')).toBeVisible();

  // Card settings is now a READ-ONLY summary of the Layout/Wire result: it
  // shows totals plus per-output GPIO/pixels as text, offers Edit in Layout,
  // and exposes no routing inputs or re-routing actions (Layout owns
  // structure and routing for every layout type).
  // The four totals now read as stat tiles rather than one sentence, so the
  // assertion follows the same four facts into their new shape: a number
  // beside "LEDs", a number beside "sections", and the output count beside
  // the routed total. Presentation moved; nothing reported got dropped.
  const routingSummary = page.getByTestId('output-routing-summary');
  await expect(routingSummary).toContainText(/\d+\s*LEDs/);
  await expect(routingSummary).toContainText(/\d+\s*sections/);
  await expect(routingSummary).toContainText(/\d+\s*outputs? · \d+ LEDs routed/);
  await expect(page.locator('[data-testid="output-summary-row"] input')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Single output' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Split by sections' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Edit in Layout' })).toBeVisible();
  await page.getByRole('button', { name: 'Edit in Layout' }).click();
  await expect(page).toHaveURL(/screen=layout&mode=draw/);
  await page.goto('/#screen=card&section=settings', { waitUntil: 'domcontentloaded' });

  await expect(page.getByRole('textbox', { name: 'Designer config JSON' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Back to Card' }).click();
  await page.getByRole('navigation', { name: 'Card tools' }).getByRole('button', { name: 'Support' }).click();
  await page.getByRole('button', { name: 'Designer JSON' }).click();
  await expect(page.getByRole('textbox', { name: 'Designer config JSON' })).toBeVisible();
});

test('Hardware color-order test reports success only after exact state readback', async ({ page }) => {
  const cardId = 'lw-color-readback';
  let colorOrder = 'RGB';
  await page.route('**/api/firmware-info', route => route.fulfill({ json: {
    app: 'Lightweaver', cardId, firmwareVersion: '1.0.0', buildId: 'color-readback-build',
  } }));
  await page.route('**/api/status', route => route.fulfill({ json: {
    app: 'Lightweaver', cardId, firmwareVersion: '1.0.0', buildId: 'color-readback-build',
    runtimePhase: 'ready', commandReady: true, outputReady: true,
    led: { pixels: 44, colorOrder },
  } }));
  await page.route('**/api/control', async route => {
    const body = JSON.parse(route.request().postData() || '{}');
    colorOrder = body.colorOrder;
    await route.fulfill({ json: { ok: true, cardId, colorOrder, stateRevision: 12 } });
  });
  await page.goto('/#screen=card&section=overview', { waitUntil: 'domcontentloaded' });
  await page.evaluate((id) => localStorage.setItem('lw_card_identity_v1', JSON.stringify({ version: 1, id })), cardId);
  await page.reload({ waitUntil: 'domcontentloaded' });

  await page.getByTestId('fact-color-order').getByRole('button', { name: 'GRB', exact: true }).click();

  // Card Home is the sole owner of color order. This success text is only set
  // after /api/control acknowledges the write and /api/status reads GRB back
  // from the same card identity.
  await expect(page.getByTestId('fact-color-status')).toContainText('GRB is on the strip');
  expect(colorOrder).toBe('GRB');
});

test('settings rows stack readable labels above controls at 390px without overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  // `#screen=settings` is the legacy PREFERENCES alias (no Card connection
  // section there) — the Card address row lives in Card settings.
  await page.goto('/#screen=card&section=settings', { waitUntil: 'domcontentloaded' });

  const row = page.locator('.set-row', { hasText: "The card's name on your WiFi" }).first();
  await expect(row).toBeVisible();

  const metrics = await row.evaluate((element) => {
    const label = element.querySelector('.set-k');
    const helper = element.querySelector('.hh');
    const value = element.querySelector('.set-v');
    const control = element.querySelector('input');
    if (!label || !helper || !value || !control) throw new Error('Expected a complete Settings row');

    const rowRect = element.getBoundingClientRect();
    const labelRect = label.getBoundingClientRect();
    const helperRect = helper.getBoundingClientRect();
    const valueRect = value.getBoundingClientRect();
    const controlRect = control.getBoundingClientRect();
    return {
      row: { left: rowRect.left, right: rowRect.right },
      label: { left: labelRect.left, right: labelRect.right, bottom: labelRect.bottom },
      helper: { width: helperRect.width, height: helperRect.height, lineHeight: parseFloat(getComputedStyle(helper).lineHeight) },
      value: { left: valueRect.left, top: valueRect.top },
      control: { left: controlRect.left, right: controlRect.right },
      pageScrollWidth: document.documentElement.scrollWidth,
      pageClientWidth: document.documentElement.clientWidth,
    };
  });

  expect(metrics.value.top).toBeGreaterThanOrEqual(metrics.label.bottom);
  expect(metrics.value.left).toBeCloseTo(metrics.label.left, 0);
  expect(metrics.helper.width).toBeGreaterThanOrEqual((metrics.row.right - metrics.row.left) * 0.9);
  expect(metrics.helper.height).toBeLessThanOrEqual(metrics.helper.lineHeight * 2.1);
  expect(metrics.control.left).toBeGreaterThanOrEqual(metrics.row.left);
  expect(metrics.control.right).toBeLessThanOrEqual(metrics.row.right);
  expect(metrics.pageScrollWidth).toBe(metrics.pageClientWidth);

  await page.setViewportSize({ width: 1280, height: 900 });
  const desktopMetrics = await row.evaluate((element) => {
    const labelRect = element.querySelector('.set-k')?.getBoundingClientRect();
    const valueRect = element.querySelector('.set-v')?.getBoundingClientRect();
    if (!labelRect || !valueRect) throw new Error('Expected Settings label and value columns');
    return {
      labelRight: labelRect.right,
      valueLeft: valueRect.left,
      labelTop: labelRect.top,
      labelBottom: labelRect.bottom,
      valueTop: valueRect.top,
      valueBottom: valueRect.bottom,
    };
  });
  expect(desktopMetrics.valueLeft).toBeGreaterThan(desktopMetrics.labelRight);
  expect(desktopMetrics.valueTop).toBeLessThan(desktopMetrics.labelBottom);
  expect(desktopMetrics.labelTop).toBeLessThan(desktopMetrics.valueBottom);
});

test('number keys do not navigate away from LED count fields', async ({ page }) => {
  await page.goto('/#screen=settings', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });

  await expect(page.getByRole('heading', { name: 'Preferences', level: 1 })).toBeVisible();
  for (const key of ['1', '2', '3', '4', '5', '6']) {
    await page.keyboard.press(key);
    await expect(page).toHaveURL(/#screen=settings$/);
    await expect(page.getByRole('heading', { name: 'Preferences', level: 1 })).toBeVisible();
  }
});

test('there is no command-palette panel navigation — actions are direct buttons', async ({ page }) => {
  // The Ctrl+K command palette (search-driven "Go to:" panel navigation)
  // this test used to guard against being reintroduced no longer exists at
  // all — there's no Ctrl+K listener anywhere in src/ today, and "New
  // project" is a plain TopBar button (src/v3/app.jsx), not a palette
  // command. Keep the regression coverage for both halves of that claim.
  await page.goto('/#screen=settings', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });

  await page.getByRole('heading', { name: 'Preferences', level: 1 }).click();
  await page.keyboard.press('Control+K');
  await expect(page.getByPlaceholder('Type a command...')).toHaveCount(0);
  await expect(page.getByText(/^Go to:/)).toHaveCount(0);

  await expect(page.getByRole('button', { name: 'New project' })).toBeVisible();
});

test('settings text and number boxes accept direct typing', async ({ page }) => {
  await page.goto('/#screen=card&section=settings', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });

  // Row labels (.set-k) are sibling text next to their control, not
  // associated <label>s, so most fields aren't reachable via getByLabel —
  // use the stable .set-row wrapper class plus its label text instead.
  const cardAddress = page.locator('.set-row', { hasText: 'Card address' }).locator('input');
  await cardAddress.fill('192.168.4.1');
  await expect(cardAddress).toHaveValue('192.168.4.1');

  // Layout structure and output routing are READ-ONLY here now (Layout/Wire
  // owns them) — Card settings must not expose editable inputs for them.
  await expect(page.locator('.set-row', { hasText: 'Total LEDs' }).locator('input')).toHaveCount(0);
  await expect(page.locator('.set-seccount input')).toHaveCount(0);
  await expect(page.locator('.set-output-row input')).toHaveCount(0);

  // Preferences fields still accept direct typing.
  await page.goto('/#screen=card&section=preferences', { waitUntil: 'domcontentloaded' });
  const projectNameInput = page.locator('.set-row', { hasText: 'Project name' }).locator('input');
  await projectNameInput.fill('Typed Piece');
  await expect(projectNameInput).toHaveValue('Typed Piece');

  const bpmInput = page.locator('.set-row', { hasText: 'Default BPM' }).locator('input');
  await bpmInput.fill('96');
  await expect(bpmInput).toHaveValue('96');
});

test('flash screen is reachable for public chip setup', async ({ page }) => {
  await page.goto('/#screen=flash', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });

  await expect(page.getByText('Technician diagnostics', { exact: true })).toBeVisible();
  await expect(page.getByText('USB connection', { exact: true })).toBeVisible();
  await expect(page.getByText('Studio enters the serial loader automatically.')).toBeVisible();
  await expect(page.locator('.technician-disclosure')).not.toContainText(/hold BOOT|press RESET|bootloader mode/i);
  await expect(page.getByText('Lightweaver firmware', { exact: true })).toBeVisible();
  await expect(page.getByText('Fetch latest WLED')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Connect', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Flash firmware' })).toBeVisible();
});

test('installer screen gives a worker the full chip setup checklist', async ({ page }) => {
  await page.goto('/#screen=installer', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });

  await expect(page.getByRole('heading', { name: 'Worker install' })).toBeVisible();
  await expect(page.getByText('Use Chrome or Edge on a laptop')).toBeVisible();
  await expect(page.getByText('Studio enters the serial loader automatically.')).toBeVisible();
  await expect(page.locator('main')).not.toContainText(/hold BOOT|tap RESET|enter bootloader mode/i);
  await expect(page.locator('.inst-wire', { hasText: 'Dial A' })).toContainText('GPIO 4');
  await expect(page.locator('.inst-wire', { hasText: 'Dial press' })).toContainText('GPIO 6');
  await expect(page.locator('.inst-wire', { hasText: 'Shared ground' })).toBeVisible();
  // "Flash chip" is now a `go()`-callback button (client-side view switch),
  // not an <a href="#screen=flash">, so verify the click actually navigates
  // instead of checking a static href.
  await page.getByRole('button', { name: 'Flash chip' }).click();
  await expect(page).toHaveURL(/#screen=card&section=install$/);
});

test('connection center opens the stored setup host and offers explicit pairing without silently adopting its popup card', async ({ page, baseURL }) => {
  const { host, cardId, popup, dialog } = await openStoredSetupNetwork(page, baseURL!, 'patterns');
  await dialog.getByRole('button', { name: 'Continue after setup' }).click();

  await expect.poll(() => popup.navigations[0]?.host).toBe(host);
  await expect.poll(() => popup.relays.some(relay => relay.type === 'status')).toBe(true);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('lw_chip_card_host'))).toBe(host);
  await expect(dialog).toContainText('Pair this Lightweaver card');
  await expect(dialog.getByText(cardId, { exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Connect this card', exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Update card' })).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('lw_card_identity_v1'))).toBeNull();
  await expect(page.getByTestId('card-link-status')).not.toHaveAccessibleName(/Connected/);
});

test('patterns section rows stay within the viewport and the footer stays single-line', async ({ page }) => {
  // Populate the current section list with enough rows to exercise its width
  // and vertical layout, then check that neither the list nor the page spills
  // horizontally and the footer remains on one line.
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/#screen=patterns', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });

  const sections = page.getByTestId('pattern-section-list');
  await expect(sections.getByRole('button').first()).toBeVisible();
  await sections.evaluate(el => {
    const existing = Array.from(el.querySelectorAll('button'));
    const source = existing[existing.length - 1] || existing[0];
    if (!source) return;
    for (let index = existing.length; index < 10; index += 1) {
      const clone = source.cloneNode(true) as HTMLElement;
      clone.setAttribute('data-testid', `section-target-test-${index + 1}`);
      clone.textContent = `Ring ${index + 1}`;
      el.appendChild(clone);
    }
  });

  const sectionMetrics = await sections.evaluate(el => ({
    clientWidth: el.clientWidth,
    scrollWidth: el.scrollWidth,
    rowTops: Array.from(el.querySelectorAll('button'), row =>
      Math.round(row.getBoundingClientRect().top),
    ),
  }));
  expect(sectionMetrics.scrollWidth).toBeLessThanOrEqual(sectionMetrics.clientWidth + 1);
  expect(new Set(sectionMetrics.rowTops).size).toBeGreaterThan(1);
  const pageOverflow = await page.evaluate(() => ({
    scrollW: document.documentElement.scrollWidth,
    clientW: document.documentElement.clientWidth,
  }));
  expect(pageOverflow.scrollW).toBeLessThanOrEqual(pageOverflow.clientW);

  // `.status-bar` is `display: flex; align-items: center` (src/v3/v3-styles.css),
  // so its children — a button, spans, and a 1px divider of differing
  // natural heights — legitimately have different `top`s while still being
  // vertically centered on one row. Compare centers, not tops, to check
  // they're all on the same line without wrapping.
  const statusMetrics = await page.locator('.status-bar').evaluate(el => ({
    height: el.getBoundingClientRect().height,
    childCenters: Array.from(el.children, child => {
      const r = child.getBoundingClientRect();
      return Math.round(r.top + r.height / 2);
    }),
  }));
  expect(statusMetrics.height).toBeLessThanOrEqual(32);
  const centers = statusMetrics.childCenters;
  const spread = Math.max(...centers) - Math.min(...centers);
  expect(spread).toBeLessThanOrEqual(1);
});

test.describe('opaque pattern-frame smoke', () => {
// The custom main-frame blocker below retains hermetic registration blocking
// without Playwright injecting its unguarded API getter into opaque frames.
test.use({ serviceWorkers: 'allow' });
for (const viewport of [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'mobile', width: 390, height: 844 },
]) {
  test(`main screens load without overflow or console errors on ${viewport.name}`, async ({ page }) => {
    await blockMainFrameServiceWorkers(page);
    // Hermetic: answer ambient card-status polling with a benign empty body so
    // a real card on the LAN (or its CORS rejection of the dev origin, or an
    // aborted load) can't leak console errors into the assertion below.
    const benign = route => route.fulfill({
      status: 200,
      headers: { 'Access-Control-Allow-Origin': '*' },
      contentType: 'application/json',
      body: '{}',
    });
    await page.route('http://lightweaver.local/**', benign);
    await page.route('http://192.168.4.1/**', benign);
    // Hermetic for the same reason: the webfont CDNs are third-party network
    // dependencies (blocked in offline/proxied environments); serve empty CSS
    // so their availability can't leak resource errors or fallback-font
    // metrics into this assertion. App-code errors still fail the test.
    const emptyCss = route => route.fulfill({ status: 200, contentType: 'text/css', body: '' });
    await page.route('https://api.fontshare.com/**', emptyCss);
    await page.route('https://cdn.fontshare.com/**', emptyCss);
    await page.route('https://fonts.googleapis.com/**', emptyCss);
    await page.route('https://fonts.gstatic.com/**', emptyCss);

    // Vite does not run Pages Functions. Model both unauthenticated session
    // probes exactly so their expected 401s do not become unrelated Vite 404s.
    const unauthenticatedSession = route => route.fulfill({
      status: 401,
      headers: {
        'cache-control': 'no-store',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        error: { code: 'unauthenticated', message: 'Sign in to continue.' },
      }),
    });
    await page.route('**/api/account/session', unauthenticatedSession);
    await page.route('**/api/library/session', unauthenticatedSession);
    await page.route('**/api/account/methods', route => route.fulfill({
      headers: { 'cache-control': 'no-store' },
      json: { enabled: false, google: false, email: false },
    }));

    const consoleErrors: string[] = [];
    page.on('console', msg => {
      if (msg.type() !== 'error') return;
      const url = msg.location().url;
      const expectedUnauthenticatedSession = msg.text().includes('status of 401')
        && (url.endsWith('/api/account/session') || url.endsWith('/api/library/session'));
      if (!expectedUnauthenticatedSession) consoleErrors.push(msg.text());
    });
    page.on('pageerror', err => consoleErrors.push(err.message));

    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => localStorage.clear());
    await page.reload({ waitUntil: 'domcontentloaded' });

    for (const label of SCREENS) {
      await page.locator('.rail-item', { hasText: label }).click();
      await expect(page.locator('.app')).toBeVisible();
      await expect.poll(async () => page.evaluate(() => ({
        scrollW: document.documentElement.scrollWidth,
        clientW: document.documentElement.clientWidth,
      }))).toEqual({ scrollW: viewport.width, clientW: viewport.width });
    }

    expect(consoleErrors).toEqual([]);
  });
}
});
