import { test, expect } from '@playwright/test';
import { createCardSimulator } from './harness/cardSimulator';
import { cardState, MATRIX_CARD_ID, MATRIX_FIRMWARE_VERSION, MATRIX_BUILD_ID, MATRIX_HOST } from './harness/cardStates';
import { installHttpsStudio, installFakeCardBridge, STUDIO_ORIGIN } from './harness/bridgeTransport';
import { testBaseURL } from './testPort.mjs';
import { isLoopbackHost, isPrivateHost } from './harness/networkGuard';

// Owner-journey audit 2026-11-19, gap 1. On the public Studio a card on a
// direct link that dropped for longer than the reconnect window was never
// asked again: the card came back, and 30 seconds later Studio still said
// "Not connected" with every card button disabled. Localhost healed in about
// eight seconds because useCardStatus polls there; the https Studio does not
// run it (app.jsx `directCardControl`), so nothing was left looking.
//
// This is the card-state matrix's "heals itself, zero clicks" contract, held
// at the origin owners actually use.

async function linkState(page) {
  return page.evaluate(async () => {
    const { getSharedCardLink } = await import('/src/lib/cardLink.js');
    const state = getSharedCardLink().getState();
    return `${state?.state || ''}/${state?.transport || ''}`;
  });
}

test('[https-direct] a card that drops past the reconnect window reconnects by itself', async ({ page }) => {
  test.setTimeout(150_000);
  const card = createCardSimulator(cardState('installed-match'));
  await card.install(page);
  await installHttpsStudio(page, testBaseURL);
  await installFakeCardBridge(page, card);
  await page.addInitScript(({ id, firmwareVersion, buildId, host }) => {
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({ version: 1, id, firmwareVersion, buildId }));
    localStorage.setItem('lw_card_host', host);
    localStorage.setItem('lw_chip_card_host', host);
  }, { id: MATRIX_CARD_ID, firmwareVersion: MATRIX_FIRMWARE_VERSION, buildId: MATRIX_BUILD_ID, host: MATRIX_HOST });

  let clicks = 0;
  await page.exposeFunction('__countClick', () => { clicks += 1; });

  await page.goto(`${STUDIO_ORIGIN}/`, { waitUntil: 'domcontentloaded' });
  await expect.poll(() => linkState(page), { timeout: 20_000, intervals: [250] }).toBe('connected-direct/direct');
  await page.evaluate(() => document.addEventListener('click', () => (window as any).__countClick(), true));

  card.goOffline();
  // Idle keepalive (20s) + the reconnect window (15s): Studio must be allowed
  // to give up honestly before the card returns, or this proves nothing.
  await expect.poll(() => linkState(page), { timeout: 60_000, intervals: [500] }).toMatch(/^disconnected\//);

  card.goOnline();
  await expect.poll(() => linkState(page), { timeout: 15_000, intervals: [250] }).toBe('connected-direct/direct');
  expect(clicks, 'the owner pressed nothing').toBe(0);
  await expect(page.getByTestId('card-link-status')).toContainText('Connected');
});

test('finds distinct cards, remembers duplicate names, and switches only to verified writes', async ({ page, baseURL }, testInfo) => {
  const cards = [
    { id: 'lw-001000111234', host: 'lightweaver.local', name: 'Lotus Wall', projectId: 'gallery-lotus' },
    { id: 'lw-001000221234', host: '192.168.65.11', name: 'Moon Gate', projectId: 'gallery-moon' },
    { id: 'lw-001000331234', host: '192.168.66.12', name: 'River Window', projectId: 'gallery-river' },
  ];
  const writes: { host: string; path: string; cardId?: string; bootId?: string }[] = [];
  const reads = new Map<string, number>();
  let appliedControlWrites = 0;
  let wrongAddress = false;
  let replacementProjectId = '';
  let exactFirmware = true;

  await page.context().route(url => isPrivateHost(url.hostname) && !isLoopbackHost(url.hostname), route => route.abort('connectionrefused'));
  for (const { id, host, name, projectId } of cards) {
    const card = createCardSimulator({ ...cardState('installed-match'), projectId, projectName: name }, { cardId: id });
    await page.route(`http://${host}/**`, route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (request.method() === 'OPTIONS') {
        return route.fulfill({ status: 204, headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
          'Access-Control-Allow-Headers': '*',
          'Access-Control-Allow-Private-Network': 'true',
        } });
      }
      if (request.method() !== 'GET') {
        const headers = request.headers();
        const cardId = headers['x-lightweaver-card-id'];
        const bootId = headers['x-lightweaver-boot-id'];
        writes.push({ host, path, cardId, bootId });
        if (path === '/api/exact/v1/control' && exactFirmware && host === cards[2].host) {
          const headers = { 'Access-Control-Allow-Origin': '*' };
          if (wrongAddress || cardId !== id || bootId !== card.state.bootId) {
            const reason = wrongAddress || cardId !== id ? 'wrong-card' : 'card-restarted';
            return route.fulfill({ status: 409, json: { ok: false, reason }, headers });
          }
          appliedControlWrites += 1;
          const result = card.handleBridge('control', request.postDataJSON()).response as Record<string, unknown>;
          return route.fulfill({ json: { ...result, cardId, bootId }, headers });
        }
        return route.abort('blockedbyclient');
      }
      const type = path.slice('/api/'.length);
      if (!['status', 'firmware-info', 'zones', 'patterns'].includes(type)) return route.abort('connectionrefused');
      reads.set(host, (reads.get(host) || 0) + 1);
      const response = card.handleBridge(type, {}).response as Record<string, unknown>;
      return route.fulfill({
        json: {
          ...response,
          ...(wrongAddress && host === cards[2].host && { cardId: cards[1].id }),
          ...(exactFirmware && host === cards[2].host && {
            capabilities: { ...(response.capabilities as Record<string, unknown>), exactWrites: { version: 1 } },
          }),
          ...(replacementProjectId && host === cards[0].host && { projectId: replacementProjectId }),
        },
        headers: { 'Access-Control-Allow-Origin': '*' },
      });
    });
  }
  await installHttpsStudio(page, baseURL!);
  await page.addInitScript(host => {
    if (!localStorage.getItem('lw_chip_card_host_history')) {
      localStorage.setItem('lw_chip_card_host_history', JSON.stringify([host]));
    }
  }, cards[1].host);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${STUDIO_ORIGIN}/#screen=layout`, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('card-link-status').click();
  const picker = page.getByRole('region', { name: 'Lightweaver cards' });
  const row = (id: string) => picker.locator(`[data-card-id="${id}"]`);

  await picker.getByRole('button', { name: 'Find cards' }).click();
  await expect(row(cards[0].id)).toContainText(cards[0].name);
  await expect(row(cards[1].id)).toContainText(cards[1].name);
  await expect(row(cards[0].id)).toContainText(cards[0].projectId);
  await picker.getByLabel('Card address').fill(cards[2].host);
  await picker.getByRole('button', { name: 'Check address' }).click();
  await expect(row(cards[2].id)).toContainText(cards[2].name);
  await expect(picker.locator('[data-card-id]')).toHaveCount(3);

  for (const { id } of cards.slice(1)) {
    await row(id).getByRole('button', { name: /Rename/ }).click();
    await row(id).getByLabel('Card name').fill('Gallery artwork');
    await row(id).getByRole('button', { name: 'Save name' }).click();
  }
  await expect(row(cards[1].id)).toContainText('Gallery artwork');
  await expect(row(cards[2].id)).toContainText('Gallery artwork');
  await expect(row(cards[1].id)).toContainText('221234');
  await expect(row(cards[2].id)).toContainText('331234');
  const readsBeforeVerify = reads.get(cards[1].host)!;
  await row(cards[1].id).getByRole('button', { name: /Verify/ }).click();
  await expect(row(cards[1].id)).toContainText('Verified');
  expect(reads.get(cards[1].host)).toBeGreaterThan(readsBeforeVerify);
  expect(await page.evaluate(() => localStorage.getItem('lw_card_identity_v1'))).toBeNull();
  expect(writes).toEqual([]);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByTestId('card-link-status').click();
  await expect(row(cards[2].id)).toContainText('Gallery artwork');
  const bounds = await picker.evaluate(element => {
    const boundary = element.getBoundingClientRect().right;
    return {
      width: element.clientWidth,
      scrollWidth: element.scrollWidth,
      overflowing: Array.from(element.querySelectorAll('*'))
        .filter(child => child.getBoundingClientRect().right > boundary + 1)
        .map(child => [child.tagName, child.className, child.getBoundingClientRect().width]),
    };
  });
  expect(bounds.scrollWidth, JSON.stringify(bounds.overflowing)).toBe(bounds.width);

  // Restore the original single-card record after its project was replaced,
  // then verify a different card without changing which card is connected.
  replacementProjectId = 'replacement-project';
  await page.evaluate(({ id, host, name }) => localStorage.setItem('lw_card_identity_v1', JSON.stringify({
    version: 1, id, hostname: host, name,
  })), cards[0]);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('card-link-status')).toContainText('Connected');
  await page.getByTestId('card-link-status').click();
  await page.getByRole('dialog', { name: 'Lotus Wall controls' }).getByRole('button', { name: 'Manage cards' }).click();
  await expect(row(cards[0].id)).toContainText('Connected');
  await expect(row(cards[0].id)).toContainText(replacementProjectId);
  await expect(page.getByRole('dialog', { name: 'Connect Lightweaver' }).getByText('Connection details')).toHaveCount(0);
  const writesBeforeVerification = writes.length;
  await row(cards[1].id).getByRole('button', { name: /Verify/ }).click();
  await expect(picker.getByRole('status')).toContainText('Controls remain connected to Lotus Wall');
  await page.getByRole('dialog', { name: 'Connect Lightweaver' }).screenshot({ path: testInfo.outputPath('card-picker-narrow.png') });
  wrongAddress = true;
  await row(cards[2].id).getByRole('button', { name: /Connect/ }).click();
  await expect(picker.getByRole('alert')).toContainText('A different card answered');
  await expect(row(cards[0].id)).toContainText('Connected');
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('lw_card_identity_v1') || 'null')?.id)).toBe(cards[0].id);
  expect(writes).toHaveLength(writesBeforeVerification);

  wrongAddress = false;
  await row(cards[2].id).getByRole('button', { name: /Connect/ }).click();
  await expect(row(cards[2].id)).toContainText('Connected');
  await expect(row(cards[0].id)).not.toContainText('Connected');
  expect(writes).toHaveLength(writesBeforeVerification);
  await page.getByRole('button', { name: 'Close connection center' }).click();
  await page.getByTestId('card-link-status').click();
  const brightness = page.getByRole('dialog', { name: 'River Window controls' }).getByRole('slider', { name: 'Brightness' });
  await expect(brightness).toBeEnabled();
  await brightness.fill('25');
  await expect.poll(() => writes.length).toBe(writesBeforeVerification + 1);
  await expect(brightness).toHaveValue('25');
  expect(writes.slice(writesBeforeVerification)).toEqual([{
    host: cards[2].host,
    path: '/api/exact/v1/control',
    cardId: cards[2].id,
    bootId: expect.any(String),
  }]);

  await expect(brightness).toBeEnabled();
  wrongAddress = true;
  await brightness.fill('35');
  await expect.poll(() => writes.length).toBe(writesBeforeVerification + 2);
  await expect(brightness).toBeDisabled();
  expect(writes.at(-1)).toEqual(writes.at(-2));
  expect(appliedControlWrites).toBe(1);

  wrongAddress = false;
  exactFirmware = false;
  const readsBeforeReload = reads.get(cards[2].host)!;
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect.poll(() => reads.get(cards[2].host) || 0).toBeGreaterThan(readsBeforeReload);
  await expect(page.getByTestId('card-link-status')).not.toContainText(/Connecting|Connected/);
  await expect.poll(() => linkState(page)).not.toMatch(/^connected-/);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('lw_card_identity_v1') || 'null')))
    .toMatchObject({ id: cards[2].id, exactWritesRequired: true });
  expect(writes).toHaveLength(writesBeforeVerification + 2);
  await page.goto('about:blank');
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});
