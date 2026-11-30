import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { createCardSimulator } from './harness/cardSimulator';
import { cardState } from './harness/cardStates';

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
