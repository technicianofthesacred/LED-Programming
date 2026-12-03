import { expect, test, type Locator, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { LibraryFixture } from './harness/libraryFixture';

const route = '/#screen=card&section=boards';
const v10 = 'espressif-devkitc-1-n16r8-v1.0';
const v11 = 'espressif-devkitc-1-n16r8-v1.1';

async function dragPin(page: Page, handle: Locator, contact: Locator, touch: boolean) {
  const cdp = touch ? await page.context().newCDPSession(page) : null;
  try {
    if (cdp) await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
    await contact.evaluate(node => node.scrollIntoView({ block: 'center' }));
    const source = (await handle.boundingBox())!;
    const target = (await contact.boundingBox())!;
    const from = { x: source.x + source.width / 2, y: source.y + source.height / 2 };
    const to = { x: target.x + target.width / 2, y: target.y + target.height / 2 };
    if (cdp) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [to] });
      await expect(contact.locator('..')).toHaveAttribute('data-swap-target', 'true', { timeout: 3000 });
      await expect(page.getByText('Release to swap', { exact: true })).toBeVisible();
      await expect(page.getByText('From J1 pin 2 (GPIO 16) · Planned strip data', { exact: true })).toBeVisible();
      await expect(page.getByText('To J1 pin 1 (GROUND) · Ground', { exact: true })).toBeVisible();
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } else {
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(to.x, to.y, { steps: 8 });
      await expect(contact.locator('..')).toHaveAttribute('data-swap-target', 'true', { timeout: 3000 });
      await expect(page.getByText('Release to swap', { exact: true })).toBeVisible();
      await expect(page.getByText('From J1 pin 2 (GPIO 16) · Planned strip data', { exact: true })).toBeVisible();
      await expect(page.getByText('To J1 pin 1 (GROUND) · Ground', { exact: true })).toBeVisible();
      await page.mouse.up();
    }
  } finally {
    await cdp?.detach();
  }
}

for (const width of [1280, 390]) {
  test(`select, create, reorder, reopen and transfer a profile at ${width}px`, async ({ page, browser, baseURL }) => {
    await page.setViewportSize({ width, height: 850 });
    await page.goto('/#screen=card&section=setup');
    await page.getByRole('button', { name: 'Board Manager' }).click();
    await expect(page).toHaveURL(/#screen=card&section=boards$/);
    await expect(page.getByRole('heading', { name: 'Board Manager' })).toBeVisible();

    const profile = page.getByRole('combobox', { name: 'Board profile', exact: true });
    await profile.selectOption(v10);
    await expect(page.getByTestId('board-antenna-end')).toHaveText('Antenna end · pin 1');
    await expect(page.getByTestId('board-usb-end')).toHaveText('USB end');
    await expect(page.getByRole('button', { name: /GPIO 48 · Onboard RGB/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /GPIO 38 · Onboard RGB/ })).toHaveCount(0);
    await profile.selectOption(v11);
    const rgbPin = page.getByRole('button', { name: /GPIO 38 · Onboard RGB/ });
    await rgbPin.evaluate(element => element.scrollIntoView({ block: 'center' }));
    const pinTop = (await rgbPin.boundingBox())!.y;
    await rgbPin.click();
    const inspector = page.getByRole('dialog', { name: 'Pin details' });
    await expect(inspector.getByRole('heading', { name: 'J3 pin 10 · GPIO 38' })).toBeVisible();
    await expect(inspector.getByText(/Shared with Onboard RGB/)).toBeVisible();
    expect(Math.abs((await rgbPin.boundingBox())!.y - pinTop)).toBeLessThan(2);
    await inspector.getByRole('button', { name: 'Done' }).click();
    expect(Math.abs((await rgbPin.boundingBox())!.y - pinTop)).toBeLessThan(2);
    await expect(rgbPin).toBeFocused();
    for (const [gpio, signal] of [[10, 'CS'], [11, 'MOSI'], [12, 'SCK'], [13, 'MISO']]) {
      const storage = page.getByRole('button', { name: new RegExp(`GPIO ${gpio} · General-purpose pin · Lightweaver microSD ${signal}`) });
      await expect(storage).toBeVisible();
      await expect(storage).toHaveAccessibleDescription(`Reserved for microSD ${signal}.`);
    }

    await profile.selectOption('espressif-esp32-s3-usb-otg-v1.0');
    await expect(page.getByTestId('board-antenna-end')).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'J5 odd' }).getByRole('button', { name: /J5 odd 3: GPIO 39/ })).toBeVisible();
    await expect(page.getByRole('region', { name: 'microSD' }).getByRole('button', { name: /CMD · SDIO/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /Lightweaver microSD/ })).toHaveCount(0);
    await profile.selectOption(v11);
    await page.getByRole('button', { name: 'Copy this board' }).click();
    await expect(page.getByLabel('Board name')).toHaveValue('ESP32-S3-DevKitC-1 N16R8 copy');
    await expect(page.getByLabel('Printed revision (if shown)')).toHaveValue('');
    const paired = await Promise.all(['J1', 'J3'].map(group =>
      page.getByRole('button', { name: new RegExp(`^${group} 10:`) }).boundingBox()));
    expect(Math.abs(paired[0]!.y - paired[1]!.y)).toBeLessThan(1);
    for (const side of ['left', 'right']) {
      const row = page.locator(`[data-board-side="${side}"] li`).nth(9);
      const [contact, grip, pad] = await Promise.all([
        row.locator('.lw-board-contact').boundingBox(), row.locator('.lw-board-swap').boundingBox(),
        row.locator('.lw-board-socket').boundingBox(),
      ]);
      const center = grip!.y + grip!.height / 2;
      expect(Math.abs(center - (pad!.y + pad!.height / 2))).toBeLessThan(1);
      expect(side === 'left'
        ? contact!.x < grip!.x && grip!.x < pad!.x
        : pad!.x < grip!.x && grip!.x < contact!.x).toBe(true);
    }
    const storagePin = page.getByRole('button', { name: /GPIO 10 · General-purpose pin · Lightweaver microSD CS/ });
    await storagePin.evaluate(el => el.scrollIntoView({ block: 'center' }));
    const storageTop = (await storagePin.boundingBox())!.y;
    await storagePin.click();
    await expect(page.getByLabel('Installation function')).toHaveValue('microSD CS');
    expect(Math.abs((await storagePin.boundingBox())!.y - storageTop)).toBeLessThan(2);
    await expect(page.getByLabel('Lightweaver assignment note')).toHaveCount(0);
    await page.getByLabel('Installation function').selectOption('LED data');
    await page.getByRole('button', { name: 'Done' }).click();
    const updatedPin = page.getByRole('button', { name: /GPIO 10 · General-purpose pin · Lightweaver LED data/ });
    await expect(updatedPin).toBeVisible();
    expect(Math.abs((await updatedPin.boundingBox())!.y - storageTop)).toBeLessThan(2);
    await page.getByRole('button', { name: 'Cancel edit' }).click();
    await expect(page.getByRole('button', { name: /GPIO 10 · General-purpose pin · Lightweaver microSD CS/ })).toBeVisible();
    await page.getByRole('button', { name: 'Start blank' }).click();
    await page.getByLabel('Board name').fill('Supplier variant');
    await page.getByLabel('Printed revision (if shown)').fill('B');
    await page.getByRole('button', { name: 'Board details' }).click();
    await page.getByLabel('Manufacturer').fill('Example Maker');
    await page.getByLabel('Supplier or listing').fill('Example Store');
    await page.getByLabel('Chip', { exact: true }).fill('ESP32-S3');
    await page.getByLabel('Module marking').fill('ESP32-S3-WROOM-1-N16R8');
    await page.getByLabel(/Source links/).fill('https://example.com/schematic.pdf');
    await page.getByRole('dialog', { name: 'Board details' }).getByRole('button', { name: 'Done' }).click();
    await page.getByRole('button', { name: 'Add pin to J1' }).click();
    await page.getByLabel('Pin label').fill('GROUND');
    await page.getByRole('combobox', { name: 'What it does' }).selectOption('ground');
    await page.getByRole('button', { name: 'Done' }).click();

    await page.getByRole('button', { name: 'Add pin to J1' }).click();
    await page.getByLabel('Pin label').fill('DATA');
    await page.getByLabel('Pin number', { exact: true }).fill('16');
    await page.getByRole('combobox', { name: 'What it does' }).selectOption('gpio');
    await page.getByLabel('Installation function').selectOption('custom');
    await page.getByLabel('Lightweaver assignment note').fill('Planned strip data');
    await page.getByRole('button', { name: 'Done' }).click();
    await dragPin(page, page.getByRole('button', { name: 'Swap J1 2: DATA', exact: true }),
      page.getByRole('button', { name: /^J1 1: GROUND/ }), width === 390);
    await expect(page.getByRole('button', { name: /^J1 1: DATA/ })).toBeVisible();
    await expect(page.getByText('Swapped · Save profile to keep the change')).toBeVisible();
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(page.getByRole('button', { name: /^J1 2: DATA/ })).toBeVisible();
    await expect(page.getByText('Change undone')).toBeVisible();
    await dragPin(page, page.getByRole('button', { name: 'Swap J1 2: DATA', exact: true }),
      page.getByRole('button', { name: /^J1 1: GROUND/ }), width === 390);
    await page.getByRole('button', { name: 'Swap J1 1: DATA', exact: true }).press('Enter');
    await page.getByRole('button', { name: /^J1 2: GROUND/ }).press('Enter');
    const move = page.getByRole('dialog', { name: 'Move or swap pin' });
    await expect(move.getByText('J1 pin 1 (GPIO 16)', { exact: true })).toBeVisible();
    await expect(move.getByRole('definition').filter({ hasText: 'J1 pin 2 (GROUND)' })).toBeVisible();
    await expect(move.getByText('Planned strip data', { exact: true })).toBeVisible();
    await expect(page.locator('[data-board-pin="0:0"]')).toContainText('DATA');
    await move.getByRole('button', { name: 'Apply swap' }).click();
    await expect(page.getByRole('button', { name: /^J1 2: DATA/ })).toBeVisible();
    await page.getByRole('button', { name: /^J1 2: DATA/ }).click();
    await page.getByRole('button', { name: 'Move or swap pin' }).click();
    await move.getByRole('combobox', { name: 'Move to' }).selectOption('0:0');
    await expect(move.getByText('J1 pin 1', { exact: true })).toBeVisible();
    await move.getByRole('button', { name: 'Apply move' }).click();
    await expect(page.getByRole('button', { name: /^J1 1: DATA/ })).toBeVisible();
    await page.getByRole('button', { name: 'Add pin group' }).click();
    await page.getByLabel('Group name').fill('J2');
    await page.getByRole('button', { name: 'Done' }).click();
    await page.getByRole('button', { name: /^J1 2: GROUND/ }).click();
    await page.getByRole('button', { name: 'Move or swap pin' }).click();
    await move.getByRole('combobox', { name: 'Move to' }).selectOption({ label: 'End of J2' });
    await expect(move.getByText('J2 pin 1', { exact: true })).toBeVisible();
    await move.getByRole('button', { name: 'Apply move' }).click();
    await expect(page.getByRole('button', { name: /^J2 1: GROUND/ })).toBeVisible();
    await page.getByRole('button', { name: 'Save profile' }).click();
    await expect(page.getByText('Saved in this browser · profile revision 1.')).toBeVisible();

    await page.getByRole('button', { name: 'Back to Card' }).click();
    await page.getByRole('button', { name: 'Board Manager' }).click();
    await profile.selectOption({ label: 'Supplier variant B (Example Store)' });
    await page.getByRole('button', { name: 'Edit profile' }).click();
    await page.getByRole('button', { name: /^J1 1: DATA/ }).click();
    await expect(page.getByLabel('Lightweaver assignment note')).toHaveValue('Planned strip data');
    await page.getByLabel('Board signal or note').fill('Header breakout');
    await page.getByRole('button', { name: 'Done' }).click();
    await page.getByRole('button', { name: 'Save profile' }).click();
    const [download] = await Promise.all([
      page.waitForEvent('download'), page.getByRole('button', { name: 'Export JSON' }).click(),
    ]);
    const bytes = await readFile((await download.path())!);
    const payload = JSON.parse(bytes.toString());
    expect(payload.version).toBe(1);
    expect(payload.profile.revision).toBe(2);
    expect(payload.profile.groups[0].pins[0]).toMatchObject({ gpio: 16, detail: 'Header breakout' });

    const emptyContext = await browser.newContext({ baseURL, viewport: { width, height: 850 } });
    try {
      const importPage = await emptyContext.newPage();
      await importPage.goto(route);
      await importPage.getByLabel('Import board profile JSON file').setInputFiles({
        name: download.suggestedFilename(), mimeType: 'application/json', buffer: bytes,
      });
      await expect(importPage.getByText('Imported and saved in this browser.')).toBeVisible();
      await importPage.getByRole('button', { name: /^J1 1: DATA/ }).click();
      await expect(importPage.getByText('Confirm this board on a connected card to check this pin.')).toBeVisible();
      await expect(importPage.getByRole('dialog').getByText('Planned strip data')).toBeVisible();
      expect(await importPage.evaluate(() => {
        const region = document.querySelector('.lw-board-manager')!;
        return region.scrollWidth <= region.clientWidth;
      })).toBe(true);
    } finally {
      await emptyContext.close();
    }
  });
}

for (const exact of [false, true]) test(`checks a connected card automatically and ${exact ? 'selects its reported profile' : 'asks which PCB revision to use'}`, async ({ page }) => {
  const cardId = 'lw-aabbccddeeff';
  const host = 'lightweaver.local';
  const status = {
    app: 'Lightweaver', provisioningContractVersion: 1, cardId, firmwareVersion: '1.2.8',
    buildId: 'a'.repeat(40), bootId: 'boot-1', runtimePhase: 'ready', commandReady: true,
    outputReady: true, playbackReady: true, configValid: true, knownGoodProject: true,
    limits: { outputs: exact ? 1 : 4 },
    ...(exact ? { boardProfile: { id: v10, revision: 1 } } : {}),
    outputs: [{ pin: 15, pixels: 40 }],
    controls: { encoder: { a: 16 } },
    capabilities: { outputTopology: { version: 1, outputPins: [15, 16, 17] } },
  };
  const methods: string[] = [];
  await page.route(`http://${host}/api/**`, async request => {
    methods.push(request.request().method());
    await request.fulfill({ json: status });
  });
  await page.goto(route);
  await expect(page.getByRole('heading', { name: 'Board Manager', exact: true })).toBeVisible();
  await page.evaluate(async ({ host, status }) => {
    const { getSharedCardLink } = await import('/src/lib/cardLink.js');
    const link = getSharedCardLink();
    const verified = { type: 'card-verified', via: 'direct', host, readiness: status, card: { id: status.cardId } };
    link.dispatch(verified);
    link.dispatch(verified);
  }, { host, status });
  const selector = page.getByRole('combobox', { name: 'Board profile', exact: true });
  if (exact) {
    await expect(selector).toHaveValue(v10);
    await expect(page.getByText(/Your card reports ESP32-S3-DevKitC-1/)).toBeVisible();
  } else {
    await expect(page.getByText('Check the name and version printed on your board. Choose the matching map below.')).toBeVisible();
    await expect(selector).toHaveValue(v11);
    await page.getByRole('button', { name: 'ESP32-S3-DevKitC-1 N16R8 v1.0', exact: true }).click();
  }
  await page.getByRole('button', { name: 'Use this board' }).click();
  const ledPins = page.getByRole('region', { name: 'LED pins' });
  await expect(ledPins.getByText('Free for LED data', { exact: true })).toBeVisible();
  if (exact) {
    await expect(ledPins.getByText('No free LED pins.')).toBeVisible();
    await expect(ledPins.getByText(/This card’s only LED output is in use/)).toBeVisible();
    await expect(page.getByRole('button', { name: /^J1 10: GPIO 17/ })).toHaveAccessibleDescription(/already uses all its LED outputs/);
  } else {
    await expect(ledPins.getByText(/J1 pin 10 · GPIO 17/)).toBeVisible();
  }
  await expect(ledPins.getByText(/GPIO 15 · LED output assigned.*GPIO 16 · Used by Dial A/)).toBeVisible();
  await expect(ledPins.getByRole('link', { name: 'Open Wiring' })).toBeVisible();
  await page.getByRole('button', { name: 'Back to Card' }).click();
  // The saved board now rides in the Board Manager icon's tooltip.
  await expect(page.getByRole('button', { name: 'Board Manager', exact: true })).toHaveAttribute('title', /^Board Manager: (?!which board)/);
  await page.getByRole('button', { name: 'Board Manager' }).click();
  await expect(page.getByRole('combobox', { name: 'Board profile', exact: true })).toHaveValue(v10);
  expect(methods.length).toBeGreaterThan(0);
  expect(methods.every(method => method === 'GET')).toBe(true);
});

// Safari and phones cannot fetch http://192.168.x.x from the https site, so
// the picker's direct search finds nothing. An account card then gets one
// door left: open the card's own page, at the address the account remembers.
test('with every direct probe failing, an account card offers Open this card and it opens the bridge', async ({ page }) => {
  const library = new LibraryFixture('owner');
  await library.install(page);
  const cardId = 'lw-b0fe81f64f7c';
  await page.route('**/api/library/cards', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    headers: { 'cache-control': 'no-store' },
    body: JSON.stringify({ cards: [{
      cardId, name: 'Hall lotus', hostname: 'lightweaver-b0fe.local', address: '192.168.18.70',
      firmwareVersion: '1.2.21', buildNumber: 1400, projectId: null, projectTitle: null,
      lastSeenAt: '2026-12-01T10:00:00.000Z', createdAt: '2026-11-01T10:00:00.000Z',
    }] }),
  }));
  // Every private address fails, as it does for Safari on https.
  await page.route(/^http:\/\/(192\.168|10\.|172\.(1[6-9]|2\d|3[01]))\.[\d.]+\/.*/, route => route.abort('failed'));
  await page.route(/^http:\/\/[\w-]+\.local\/.*/, route => route.abort('failed'));
  await page.addInitScript(() => {
    const open = window.open.bind(window);
    (window as any).__opened = [];
    window.open = (url?: string | URL, ...rest: any[]) => {
      (window as any).__opened.push(String(url));
      return open(url as string, ...rest);
    };
  });
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.getByTestId('card-link-status').click();
  const picker = page.getByRole('region', { name: 'Lightweaver cards' });
  const row = picker.locator(`[data-card-id="${cardId}"]`);
  await expect(row).toContainText('Hall lotus', { timeout: 30000 });
  // Before any search failed, Chrome still tries direct probing first.
  await expect(row.getByTestId('card-picker-open')).toHaveCount(0);

  await picker.getByRole('button', { name: 'Find cards' }).click();
  await expect(picker.getByText(/No cards replied/)).toBeVisible({ timeout: 30000 });
  const open = row.getByTestId('card-picker-open');
  await expect(open).toHaveText('Open this card');
  await open.click();

  const opened = await page.evaluate(() => (window as any).__opened as string[]);
  expect(opened).toHaveLength(1);
  const bridge = new URL(opened[0]);
  expect(bridge.origin).toBe('http://192.168.18.70');
  expect(bridge.hash).toContain('studioBridge=1');
  await expect(picker.getByText('Opening Hall lotus. Keep its page open.')).toBeVisible();
});
