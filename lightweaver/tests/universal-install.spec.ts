import { createHash } from 'node:crypto';
import { test, expect, type Page } from '@playwright/test';
import { MIN_TAP } from './harness/tapSize';
import { createCardSimulator } from './harness/cardSimulator';
import { cardState, MATRIX_BUILD_ID, MATRIX_CARD_ID, MATRIX_FIRMWARE_VERSION } from './harness/cardStates';
import { createDefaultProject } from '../src/lib/projectModel.js';

test.beforeEach(async ({ page }) => {
  await page.route('http://lightweaver.local/**', route => route.abort());
  await page.route('http://192.168.4.1/**', route => route.abort());
});

test('install mode is a single safe workflow without technician controls', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'serial', { configurable: true, value: { requestPort: async () => ({}) } });
  });
  await page.goto('/#screen=flash&mode=install&url=https://evil.example/fw.bin&target=esp32&callback=https://evil.example');

  await expect(page.getByRole('heading', { name: 'Install Lightweaver' })).toBeVisible();
  await expect(page.getByText(/Official Lightweaver .* verified and ready/)).toBeVisible();
  for (const label of ['Connect card', 'Install safely', 'Set up card', 'Check lights']) {
    await expect(page.getByRole('listitem').filter({ hasText: label })).toBeVisible();
  }
  await expect(page.getByRole('button', { name: 'Find connected card' })).toBeVisible();
  await expect(page.getByText('Technician diagnostics')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Browse \.bin/i })).not.toBeVisible();
  await expect(page.getByText('Address', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Erase all', { exact: true })).toHaveCount(0);
  await expect(page.locator('textarea.fl-log')).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText('evil.example');
});

test('tampered release is blocked before the card can be selected', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'serial', { configurable: true, value: { requestPort: async () => ({}) } });
  });
  let serveTamperedSignature = true;
  await page.route('**/firmware/release-manifest.sig', async route => {
    if (serveTamperedSignature) {
      await route.fulfill({ status: 200, contentType: 'text/plain', body: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' });
      return;
    }
    await route.fallback();
  });
  await page.goto('/#screen=flash&mode=install');

  const retryOfficialFirmware = page.getByRole('button', { name: 'Retry official firmware' });
  await expect(retryOfficialFirmware).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(/Official firmware could not be verified/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Find connected card' })).toBeDisabled();
  await expect(page.getByRole('button', { name: /Erase card and install/i })).toHaveCount(0);
  serveTamperedSignature = false;
  await retryOfficialFirmware.click();
  await expect(page.getByText(/Official Lightweaver .* verified and ready/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Find connected card' })).toBeEnabled();
});

test('desktop without browser USB offers Lightweaver Bridge and keeps the canonical Studio URL', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'serial', { configurable: true, value: undefined });
    (window as any).__LW_BRIDGE_NAVIGATE_FOR_TEST__ = (url: string) => {
      (window as any).__LW_UNSUPPORTED_BRIDGE_URL__ = url;
    };
  });
  await page.goto('/#screen=flash&mode=install');

  await expect(page.getByRole('button', { name: 'Open Lightweaver Bridge' })).toBeVisible();
  await page.getByRole('button', { name: 'Open Lightweaver Bridge' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__LW_UNSUPPORTED_BRIDGE_URL__ || '')).toContain('inspect-compatible-card');
  const bridgeUrl = await page.evaluate(() => (window as any).__LW_UNSUPPORTED_BRIDGE_URL__ || '');
  expect(bridgeUrl).toContain('inspect-compatible-card');
  expect(bridgeUrl).not.toContain('install-current-release');
  await expect(page.getByRole('button', { name: 'Find connected card' })).toHaveCount(0);
  await expect(page).toHaveURL(/#screen=flash&mode=install$/);
  await expect(page.locator('body')).not.toContainText('/design');
});

test('installer inside a secure iframe escapes to the fixed top-level installer', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'serial', { configurable: true, value: {} });
  });
  await page.goto('/#screen=layout');
  await page.evaluate(() => {
    const frame = document.createElement('iframe');
    frame.id = 'installer-frame';
    frame.src = `${location.origin}/#screen=flash&mode=install&url=https://evil.example/fw.bin`;
    document.body.append(frame);
  });
  const installer = page.frameLocator('#installer-frame');
  await expect(installer.getByRole('heading', { name: 'Open secure installer' })).toBeVisible();
  const escape = installer.getByRole('link', { name: 'Open secure installer' });
  await expect(escape).toHaveAttribute('href', 'https://led.mandalacodes.com/#screen=flash&mode=install');
  // The escape reuses one stable named Studio tab (the same name the firmware
  // card page targets) instead of minting a new unnamed tab on every click.
  await expect(escape).toHaveAttribute('target', 'lightweaver-studio');
  await expect(escape).toHaveAttribute('rel', 'noopener noreferrer');
  // The surrounding copy states WHY the escape is required.
  await expect(installer.getByText(/only allows USB install from a separate secure top-level tab/)).toBeVisible();
});

test('a secure top-level installer that can use browser USB never offers the secure-installer escape', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'serial', { configurable: true, value: { requestPort: async () => ({}) } });
  });
  await page.goto('/#screen=flash&mode=install');

  await expect(page.getByRole('button', { name: 'Find connected card' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open secure installer' })).toHaveCount(0);
  await expect(page.locator('a[href="https://led.mandalacodes.com/#screen=flash&mode=install"]')).toHaveCount(0);
});

async function openInstallCardHandoffWithPopupsBlocked(page: Page, { paired = false } = {}) {
  const project = { ...createDefaultProject(), id: 'lwproj-installer-handoff-draft', name: 'Existing installer draft' };
  await page.addInitScript(({ identity, draft }) => {
    if (window !== window.top) return;
    Object.defineProperty(navigator, 'serial', { configurable: true, value: { requestPort: async () => ({}) } });
    const state = window as Window & {
      blockedCardPopupAttempts: number;
      cardPopupsAllowed?: boolean;
      resumeDirectForTest?: () => Promise<void>;
    };
    state.blockedCardPopupAttempts = 0;
    const open = window.open.bind(window);
    window.open = (url, target, features) => {
      if (state.cardPopupsAllowed) return open(url, target, features);
      if (target === 'lightweaver-card-bridge') {
        state.blockedCardPopupAttempts += 1;
        void state.resumeDirectForTest?.();
      }
      return null;
    };
    if (identity) localStorage.setItem('lw_card_identity_v1', JSON.stringify(identity));
    localStorage.setItem('lw_chip_card_host', '192.168.4.1');
    localStorage.setItem('lw_autosave_v3', JSON.stringify(draft));
  }, {
    identity: paired ? { version: 1, id: MATRIX_CARD_ID, firmwareVersion: MATRIX_FIRMWARE_VERSION, buildId: MATRIX_BUILD_ID } : null,
    draft: project,
  });
  await page.goto('/#screen=flash&mode=install');
  await page.getByTestId('card-link-status').click();
  const dialog = page.getByRole('dialog', { name: 'Connect Lightweaver' });
  await expect(dialog.getByRole('heading', { name: 'Finish card setup' })).toBeVisible();
  await expect(dialog.getByText(/Power the card, join the card’s own Wi-Fi network/)).toBeVisible();
  expect(await blockedCardPopupAttempts(page)).toBe(0);
  return { dialog, continueSetup: dialog.getByRole('button', { name: 'Continue after setup', exact: true }) };
}

function blockedCardPopupAttempts(page: Page) {
  return page.evaluate(() => (window as Window & { blockedCardPopupAttempts: number }).blockedCardPopupAttempts);
}

async function installHandoffEvidence(page: Page) {
  return page.evaluate(async () => {
    const { getSharedCardLink } = await import('/src/lib/cardLink.js');
    const { state, card } = getSharedCardLink().getState();
    const identity = JSON.parse(localStorage.getItem('lw_card_identity_v1') || 'null');
    const draft = JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null');
    return { state, cardId: card?.id, storedCardId: identity?.id, draftId: draft?.id, draftName: draft?.name };
  });
}

test('a blocked card-page popup on the install-to-card handoff shows visible popup guidance after the search', async ({ page }) => {
  const writes: string[] = [];
  page.on('request', request => {
    if (/^http:\/\/(?:192\.168\.4\.1|lightweaver\.local)\//.test(request.url()) && !['GET', 'OPTIONS'].includes(request.method())) {
      writes.push(request.url());
    }
  });
  const { dialog, continueSetup } = await openInstallCardHandoffWithPopupsBlocked(page);
  await page.clock.install();
  await continueSetup.click();
  await expect.poll(() => blockedCardPopupAttempts(page)).toBe(1);
  await page.clock.fastForward(30_000);
  await expect(dialog.getByRole('status').filter({ hasText: 'Looking for your card' })).toBeVisible();
  await expect(dialog.getByRole('alert')).toHaveCount(0);

  // Exhaust the setup-network handoff deadline without shortening production
  // timeouts or making the user reissue the search.
  await page.clock.fastForward(211_000);
  await expect(dialog.getByRole('alert')).toContainText(/No reply from the card.*allow the card page to open/i);
  const retry = dialog.getByRole('button', { name: 'Try again', exact: true });
  await expect(retry).toBeEnabled();
  expect(await blockedCardPopupAttempts(page)).toBe(1);
  expect(await installHandoffEvidence(page)).toMatchObject({
    state: 'disconnected', cardId: undefined, storedCardId: undefined,
    draftId: 'lwproj-installer-handoff-draft', draftName: 'Existing installer draft',
  });
  // Simulate allowing popups. Stub navigation only, leaving all actual card
  // status and mutation endpoints blocked.
  await page.context().route('http://192.168.4.1/**', route => route.request().isNavigationRequest()
    ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Card setup page</title>' })
    : route.abort('connectionrefused'));
  await page.evaluate(() => { (window as Window & { cardPopupsAllowed: boolean }).cardPopupsAllowed = true; });
  const [popup] = await Promise.all([page.waitForEvent('popup'), retry.click()]);
  await expect(popup).toHaveURL(url => url.origin === 'http://192.168.4.1');
  expect(await popup.evaluate(() => window.name)).toBe('lightweaver-card-bridge');
  expect(writes).toEqual([]);
});

test('an exact direct response completes the install handoff even when the popup is blocked', async ({ page }) => {
  const card = createCardSimulator(cardState('factory-blank'));
  card.goOffline();
  await card.install(page);
  await page.exposeFunction('resumeDirectForTest', () => card.goOnline());
  const { dialog, continueSetup } = await openInstallCardHandoffWithPopupsBlocked(page, { paired: true });
  await continueSetup.click();
  await expect.poll(() => installHandoffEvidence(page)).toMatchObject({
    state: 'connected-direct', cardId: MATRIX_CARD_ID, storedCardId: MATRIX_CARD_ID,
    draftId: 'lwproj-installer-handoff-draft', draftName: 'Existing installer draft',
  });
  expect(await blockedCardPopupAttempts(page)).toBe(1);
  await expect(dialog.getByRole('alert').filter({ hasText: /allow.*card page to open/i })).toHaveCount(0);
  expect(card.requests.filter(request => !['GET', 'OPTIONS'].includes(request.method))).toEqual([]);
});

test('technician controls remain separately labelled outside install mode', async ({ page }) => {
  await page.goto('/#screen=flash');
  await expect(page.getByText('Technician diagnostics', { exact: true })).toBeVisible();
  // The legacy route embeds these tools in Setup's Advanced section.
  // The technician controls themselves remain expanded, without another disclosure.
  const technician = page.locator('.technician-disclosure');
  await expect(technician.locator('details')).toHaveCount(0);
  await expect(technician.getByRole('button', { name: /Browse \.bin/i })).toBeVisible();
  await expect(technician).toContainText('Studio enters the serial loader automatically');
  await expect(technician).not.toContainText(/Hold BOOT|Press RESET|Release BOOT|Bootloader mode/i);
  await expect(page.getByText('Address', { exact: true })).toBeVisible();
  await expect(page.locator('textarea.fl-log')).toBeVisible();
});

test('Studio navigation is held on the installer while an install is active', async ({ page }) => {
  await page.goto('/#screen=flash&mode=install');
  await expect(page.getByRole('heading', { name: /secure Lightweaver Studio|Continue on a computer|Install Lightweaver/i })).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('lw-install-active', { detail: { active: true } })));
  await page.getByRole('button', { name: 'Layout' }).click();
  await expect(page).toHaveURL(/#screen=flash&mode=install$/);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('lw-install-active', { detail: { active: false } })));
  await page.getByRole('button', { name: 'Layout' }).click();
  await expect(page).toHaveURL(/#screen=layout$/);
});

test('an interrupted install missing its target ID can return to ordinary card connection', async ({ page }, info) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'serial', { configurable: true, value: { requestPort: async () => ({}) } });
  });
  await page.goto('/#screen=flash&mode=install');
  await page.evaluate(async () => {
    const { beginCardCommissioning, writeCardCommissioning } = await import('/src/lib/cardCommissioningFlow.js');
    const { saveCurrentProjectToLibrary } = await import('/src/lib/projectStorage.js');
    const { createDefaultProject } = await import('/src/lib/projectModel.js');
    const project = createDefaultProject();
    const record = saveCurrentProjectToLibrary(project);
    await writeCardCommissioning(beginCardCommissioning({
      source: 'web-serial', operation: 'install-current-release', strategy: 'clean-recovery',
      projectRecord: record, projectRevision: 3,
      installTarget: { id: '', firmwareVersion: '1.2.3', buildId: 'a'.repeat(40) },
    }));
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.evaluate(async () => {
    const { getSharedCardLink } = await import('/src/lib/cardLink.js');
    const event = {
      type: 'card-verified', via: 'bridge', host: 'lightweaver.local',
      card: { id: 'lw-aabbccddeeff', firmwareVersion: '1.2.3', buildId: 'a'.repeat(40) },
      readiness: {
        app: 'Lightweaver', provisioningContractVersion: 1,
        cardId: 'lw-aabbccddeeff', firmwareVersion: '1.2.3', buildId: 'a'.repeat(40),
        bootId: 'boot-install-recovery', runtimePhase: 'ready', knownGoodProject: true,
        commandReady: true, outputReady: true,
      },
    };
    getSharedCardLink().dispatch(event);
    getSharedCardLink().dispatch(event);
  });
  const recovery = page.locator('.card-commissioning');
  await expect(recovery).toContainText('This saved install has no card ID');
  await expect(recovery.getByText(/Studio expected ,/)).toHaveCount(0);
  await expect(recovery.getByRole('button', { name: /Resume with USB|Factory reset|Restore project/ })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('incomplete-install.png') });
  await recovery.getByRole('button', { name: 'Return to card connection' }).click();
  await expect(page.getByRole('dialog', { name: 'Connect Lightweaver' })).toBeVisible();
  await expect(page).toHaveURL(/section=overview/);
  await expect.poll(() => page.evaluate(async () => (await import('/src/lib/cardCommissioningFlow.js')).readCardCommissioning())).toBeNull();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(recovery).toHaveCount(0);
});

test('an interrupted browser install inspects the exact result and never flashes again automatically', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'serial', { configurable: true, value: { requestPort: async () => ({}) } });
  });
  await page.goto('/#screen=flash&mode=install');
  await page.evaluate(async () => {
    const { beginCardCommissioning, writeCardCommissioning } = await import('/src/lib/cardCommissioningFlow.js');
    const { saveCurrentProjectToLibrary } = await import('/src/lib/projectStorage.js');
    const { createDefaultProject } = await import('/src/lib/projectModel.js');
    const project = createDefaultProject();
    const record = saveCurrentProjectToLibrary(project);
    await writeCardCommissioning(beginCardCommissioning({
      source: 'web-serial', operation: 'install-current-release', strategy: 'clean-recovery',
      projectRecord: record, projectRevision: 3,
      installTarget: { id: 'lw-aabbccddeeff', firmwareVersion: '1.2.3', buildId: 'a'.repeat(40) },
    }));
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByText(/will not flash again automatically/i)).toBeVisible();
  const reconnect = page.getByRole('button', { name: 'Reconnect and inspect card' });
  await expect(reconnect).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  const recovery = page.locator('.card-commissioning[data-stage="install-safely"]');
  const recoveryBox = await recovery.boundingBox();
  const buttonBox = await reconnect.boundingBox();
  expect(recoveryBox).not.toBeNull();
  expect(buttonBox).not.toBeNull();
  expect(buttonBox!.width).toBeLessThan(recoveryBox!.width - 16);
  expect(buttonBox!.x - recoveryBox!.x).toBeLessThan(32);
  expect(buttonBox!.height).toBeGreaterThanOrEqual(MIN_TAP);
  await page.setViewportSize({ width: 1280, height: 720 });
  const desktopRecoveryBox = await recovery.boundingBox();
  const desktopButtonBox = await reconnect.boundingBox();
  expect(desktopRecoveryBox).not.toBeNull();
  expect(desktopButtonBox).not.toBeNull();
  expect(desktopButtonBox!.width).toBeLessThan(desktopRecoveryBox!.width - 16);
  expect(desktopButtonBox!.x - desktopRecoveryBox!.x).toBeLessThan(32);
  await expect(page.getByRole('button', { name: /Erase card and install/i })).toHaveCount(0);

  await page.evaluate(async () => {
    const { getSharedCardLink } = await import('/src/lib/cardLink.js');
    const event = {
      type: 'card-verified', via: 'bridge', host: 'lightweaver.local',
      card: { id: 'lw-aabbccddeeff', firmwareVersion: '1.2.3', buildId: 'a'.repeat(40) },
      readiness: {
        app: 'Lightweaver', provisioningContractVersion: 1,
        cardId: 'lw-aabbccddeeff', firmwareVersion: '1.2.3', buildId: 'a'.repeat(40),
        bootId: 'boot-install-recovery', runtimePhase: 'ready', knownGoodProject: true,
        commandReady: true, outputReady: true,
      },
    };
    getSharedCardLink().dispatch(event);
    getSharedCardLink().dispatch(event);
  });
  await expect(page.getByRole('heading', { name: 'Set up card' })).toBeVisible();
});

test('an interrupted install does not offer USB Wi-Fi resume for a freshly verified older build', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'serial', { configurable: true, value: { requestPort: async () => ({}) } });
  });
  await page.goto('/#screen=flash&mode=install');
  await page.evaluate(async () => {
    const { beginCardCommissioning, writeCardCommissioning } = await import('/src/lib/cardCommissioningFlow.js');
    const { saveCurrentProjectToLibrary } = await import('/src/lib/projectStorage.js');
    const { createDefaultProject } = await import('/src/lib/projectModel.js');
    const record = saveCurrentProjectToLibrary(createDefaultProject());
    await writeCardCommissioning(beginCardCommissioning({
      source: 'web-serial', operation: 'install-current-release', strategy: 'clean-recovery',
      projectRecord: record, projectRevision: 3,
      installTarget: { id: 'lw-aabbccddeeff', firmwareVersion: '1.1.43', buildId: 'a'.repeat(40), buildNumber: 2074 },
    }));
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  const recovery = page.getByTestId('interrupted-usb-recovery');
  await expect(recovery.getByRole('button', { name: 'Resume with USB' })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  const recoveryBox = await recovery.boundingBox();
  expect(recoveryBox).not.toBeNull();
  for (const label of ['Resume with USB', 'Reconnect over Wi-Fi']) {
    const button = recovery.getByRole('button', { name: label });
    const box = await button.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.width).toBeLessThan(recoveryBox!.width - 16);
    expect(box!.height).toBeGreaterThanOrEqual(MIN_TAP);
  }
  await page.evaluate(async () => {
    const { getSharedCardLink } = await import('/src/lib/cardLink.js');
    const event = {
      type: 'card-verified', via: 'bridge', host: 'lightweaver.local',
      card: { id: 'lw-aabbccddeeff', firmwareVersion: '1.1.42', buildId: 'b'.repeat(40), buildNumber: 2070 },
      readiness: {
        app: 'Lightweaver', provisioningContractVersion: 1,
        cardId: 'lw-aabbccddeeff', firmwareVersion: '1.1.42', buildId: 'b'.repeat(40), buildNumber: 2070,
        bootId: 'boot-older-card', runtimePhase: 'factory', knownGoodProject: false,
        commandReady: false, outputReady: false,
      },
    };
    getSharedCardLink().dispatch(event);
    getSharedCardLink().dispatch(event);
  });
  await expect(recovery.getByRole('button', { name: 'Resume with USB' })).toHaveCount(0);
  await expect(recovery).toContainText('differs from the saved install');
  await expect(recovery.getByRole('button', { name: 'Reconnect over Wi-Fi' })).toBeVisible();
});

test('an interrupted browser install accepts the exact recovering blank card without flashing again', async ({ page }) => {
  const cardWrites: string[] = [];
  await page.route('http://192.168.18.70/**', route => {
    const request = route.request();
    if (!['GET', 'OPTIONS'].includes(request.method())) cardWrites.push(`${request.method()} ${request.url()}`);
    return route.abort();
  });
  await page.addInitScript(() => {
    window.__LW_SERIAL_REQUESTS__ = 0;
    window.localStorage.setItem('lw_chip_card_host', '192.168.18.70');
    Object.defineProperty(navigator, 'serial', {
      configurable: true,
      value: { requestPort: async () => { window.__LW_SERIAL_REQUESTS__ += 1; return {}; } },
    });
  });
  await page.goto('/#screen=flash&mode=install');
  await page.evaluate(async () => {
    const { beginCardCommissioning, writeCardCommissioning } = await import('/src/lib/cardCommissioningFlow.js');
    const { saveCurrentProjectToLibrary } = await import('/src/lib/projectStorage.js');
    const { createDefaultProject } = await import('/src/lib/projectModel.js');
    const project = createDefaultProject();
    const record = saveCurrentProjectToLibrary(project);
    await writeCardCommissioning(beginCardCommissioning({
      source: 'web-serial', operation: 'install-current-release', strategy: 'clean-recovery',
      projectRecord: record, projectRevision: 3,
      installTarget: { id: 'lw-b0fe81f61b44', firmwareVersion: '1.0.0', buildId: '19369537be823b74362896fdadd32b8182f27417' },
    }));
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByText(/will not flash again automatically/i)).toBeVisible();

  const linkState = await page.evaluate(async () => {
    const { getSharedCardLink } = await import('/src/lib/cardLink.js');
    const event = {
      type: 'card-verified', via: 'bridge', host: '192.168.18.70',
      card: {
        id: 'lw-b0fe81f61b44', firmwareVersion: '1.0.0',
        buildId: '19369537be823b74362896fdadd32b8182f27417',
      },
      readiness: {
        app: 'Lightweaver', provisioningContractVersion: 1,
        cardId: 'lw-b0fe81f61b44', firmwareVersion: '1.0.0',
        buildId: '19369537be823b74362896fdadd32b8182f27417',
        bootId: 'boot-e11c5733-b0fe81f61b44', runtimePhase: 'recovering',
        knownGoodProject: false, commandReady: false, outputReady: false,
        mode: 'factory-flash', source: 'defaults',
        projectId: '', projectRevision: 0, projectFingerprint: '',
        wifi: {
          transport: 'station', transition: 'handoff-abandoned', transitionPending: true,
          handoffGeneration: 1, apActive: false, stationIp: '192.168.18.70', ip: '192.168.18.70',
        },
      },
    };
    getSharedCardLink().dispatch(event);
    getSharedCardLink().dispatch(event);
    return getSharedCardLink().getState();
  });

  expect(linkState).toMatchObject({
    state: 'connected-bridge', cardBlank: true,
    validatedBootId: 'boot-e11c5733-b0fe81f61b44',
  });
  await expect(page.getByRole('heading', { name: 'Set up card' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__LW_SERIAL_REQUESTS__)).toBe(0);
  expect(cardWrites).toEqual([]);
});

test('post-flash commissioning remains a protected Studio operation during Wi-Fi handoff', async ({ page }) => {
  const remoteRelease = {
    schemaVersion: 1,
    sourceRevision: 'c'.repeat(40),
    buildId: 'c'.repeat(12),
    buildNumber: 99,
  };
  const marker = `${JSON.stringify(remoteRelease)}\n`;
  const graph = {
    schemaVersion: 1,
    files: [
      { path: 'assets/freshness-ready.js', bytes: 1, sha256: '1'.repeat(64) },
      { path: 'index.html', bytes: 1, sha256: '2'.repeat(64) },
      {
        path: 'studio-release.json', bytes: Buffer.byteLength(marker),
        sha256: createHash('sha256').update(marker).digest('hex'),
      },
    ],
  };
  let updateAvailable = false;
  let graphRequests = 0;
  await page.route('**/studio-release.json', route => updateAvailable
    ? route.fulfill({ status: 200, body: marker, headers: { 'cache-control': 'private, no-store' } })
    : route.continue());
  await page.route('**/studio-build-graph.json', route => {
    graphRequests += 1;
    return route.fulfill({
      status: 200,
      body: `${JSON.stringify(graph)}\n`,
      headers: { 'cache-control': 'private, no-store' },
    });
  });
  await page.route('**/assets/freshness-ready.js', route => route.fulfill({ status: 200, body: 'x' }));
  await page.addInitScript(() => {
    window.__LW_STUDIO_RELOADS__ = 0;
    window.__LW_STUDIO_RELOAD_FOR_TEST__ = () => { window.__LW_STUDIO_RELOADS__ += 1; };
    Object.defineProperty(navigator, 'serial', {
      configurable: true,
      value: { requestPort: async () => ({}) },
    });
  });
  await page.goto('/#screen=flash&mode=install');
  await page.evaluate(async () => {
    const {
      beginCardCommissioning,
      completeCardInstall,
      writeCardCommissioning,
    } = await import('/src/lib/cardCommissioningFlow.js');
    const { saveCurrentProjectToLibrary } = await import('/src/lib/projectStorage.js');
    const { createDefaultProject } = await import('/src/lib/projectModel.js');
    const project = createDefaultProject();
    const record = saveCurrentProjectToLibrary(project);
    const started = beginCardCommissioning({
      source: 'web-serial', operation: 'install-current-release', strategy: 'clean-recovery',
      projectRecord: record, projectRevision: 3,
      installTarget: { id: 'lw-b0fe81f61b44', firmwareVersion: '1.0.0', buildId: 'b'.repeat(40) },
    });
    await writeCardCommissioning(completeCardInstall(started, {
      operation: 'install-current-release', cardId: 'lw-b0fe81f61b44',
      firmwareVersion: '1.0.0', buildId: 'b'.repeat(40),
    }));
  });
  await page.reload({ waitUntil: 'domcontentloaded' });

  await expect(page.getByRole('heading', { name: 'Set up card' })).toBeVisible();
  await page.getByRole('button', { name: 'Layout' }).click();
  await expect(page).toHaveURL(/#screen=layout$/);

  updateAvailable = true;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(() => graphRequests).toBeGreaterThan(0);
  expect(await page.evaluate(() => window.__LW_STUDIO_RELOADS__)).toBe(0);

  await page.evaluate(async () => {
    const { clearCardCommissioning, inspectCardCommissioning } = await import('/src/lib/cardCommissioningFlow.js');
    const flowId = inspectCardCommissioning().flow?.flowId;
    if (!flowId) throw new Error('Expected a persisted commissioning flow');
    await clearCardCommissioning({ flowId });
  });
  await expect.poll(() => page.evaluate(() => window.__LW_STUDIO_RELOADS__)).toBe(1);
});
