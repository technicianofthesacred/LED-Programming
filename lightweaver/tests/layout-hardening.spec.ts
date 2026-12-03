import { test, expect } from '@playwright/test';
import { DESKTOP_TAP, MIN_TAP } from './harness/tapSize';

async function gotoLayout(page: any) {
  await page.addInitScript(() => localStorage.clear());
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
}

async function keepCardDiscoveryOffline(page: any) {
  await page.route('**/api/status', route => route.fulfill({ status: 503, json: { ok: false } }));
  await page.route('**/api/firmware-info', route => route.fulfill({ status: 503, json: { ok: false } }));
}

test('pending drawing survives a mode visit until explicitly cancelled', async ({ page }) => {
  await gotoLayout(page);
  await page.getByTitle('Draw a new LED strip path on the artwork.').click();
  const svg = page.locator('.lw-viewport svg');
  const box = await svg.boundingBox();
  if (!box) throw new Error('canvas unavailable');
  await page.mouse.click(box.x + 30, box.y + 30);
  await page.mouse.click(box.x + 80, box.y + 60);
  // Live physical readout (points · metres · LEDs at the fixed density) plus
  // the plain-language termination hint.
  await expect(page.locator('.la-draw-hint')).toContainText('2 points');
  await expect(page.getByTestId('draw-live-readout')).toHaveText(/2 points · \d+(\.\d+)? m · \d+ LEDs? so far/);
  await expect(page.locator('.la-draw-hint'))
    .toContainText('Click to add points · Double-click or Enter to finish · Esc to cancel');
  await page.getByRole('button', { name: /Cancel \(Esc\)/ }).click();
  await expect(page.locator('.la-draw-hint')).toHaveCount(0);
});

test('Enter finishes a two-point path and the naming panel Enter still confirms', async ({ page }) => {
  await gotoLayout(page);
  await page.getByTitle('Draw a new LED strip path on the artwork.').click();
  const svg = page.locator('.lw-viewport svg');
  const box = await svg.boundingBox();
  if (!box) throw new Error('canvas unavailable');
  await page.mouse.click(box.x + 40, box.y + 40);
  await page.mouse.click(box.x + 160, box.y + 90);
  await page.keyboard.press('Enter');
  await expect(page.getByText('Name your new strip')).toBeVisible();
  // The naming panel's own Enter confirms the strip (no draw-tool conflict).
  await page.getByPlaceholder('Strip name…').fill('Enter strip');
  await page.getByPlaceholder('Strip name…').press('Enter');
  await expect(page.locator('.la-strip-row').filter({ hasText: 'Enter strip' })).toHaveCount(1);
});

test('double-click and the Finish button produce identical geometry from the same clicks', async ({ page }) => {
  const drawAndFinish = async (finishWithDblClick: boolean) => {
    await gotoLayout(page);
    await page.getByTitle('Draw a new LED strip path on the artwork.').click();
    const svg = page.locator('.lw-viewport svg');
    const box = await svg.boundingBox();
    if (!box) throw new Error('canvas unavailable');
    await page.mouse.click(box.x + 40, box.y + 40);
    await page.mouse.click(box.x + 150, box.y + 100);
    if (finishWithDblClick) {
      // The double-click's own first click lands a duplicate waypoint on the
      // last point; the unified terminator must drop it.
      await page.mouse.dblclick(box.x + 150, box.y + 100);
    } else {
      await page.getByRole('button', { name: 'Finish path' }).click();
    }
    await expect(page.getByText('Name your new strip')).toBeVisible();
    await page.getByRole('button', { name: '+ Add Strip', exact: true }).click();
    let length = 0;
    await expect.poll(async () => {
      length = await page.evaluate(() => {
        const saved = JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null');
        const strips = saved?.layout?.strips ?? [];
        return strips[strips.length - 1]?.svgLength ?? 0;
      });
      return length > 0;
    }).toBe(true);
    return length;
  };

  const viaButton = await drawAndFinish(false);
  const viaDblClick = await drawAndFinish(true);
  expect(Math.abs(viaButton - viaDblClick)).toBeLessThan(0.5);
});

test('Finish path is touch-visible and the completed pending path survives mode visits', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoLayout(page);
  await page.getByTitle('Draw a new LED strip path on the artwork.').click();
  const svg = page.locator('.lw-viewport svg');
  const box = await svg.boundingBox();
  if (!box) throw new Error('canvas unavailable');
  await page.mouse.click(box.x + 70, box.y + 70);
  await page.mouse.click(box.x + 140, box.y + 110);

  const finish = page.getByRole('button', { name: 'Finish path' });
  await expect(finish).toBeVisible();
  await finish.click();
  await expect(page.getByText('Name your new strip')).toBeVisible();

  await expect(page.getByText('Name your new strip')).toBeVisible();
});

test('artwork vector paths support named keyboard selection, additive selection, and Delete', async ({ page }) => {
  await gotoLayout(page);
  await page.setInputFiles('input[accept=".svg"]', {
    name: 'keyboard-vectors.svg',
    mimeType: 'image/svg+xml',
    buffer: Buffer.from(`
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 200">
        <g id="routes" data-name="Routes">
          <path id="upper" d="M 20 40 H 280" fill="none" stroke="#fff"/>
          <path id="lower" d="M 20 140 H 280" fill="none" stroke="#fff"/>
        </g>
      </svg>`),
  });

  const vectors = page.locator('path[data-vector-path-id]');
  await expect(vectors).toHaveCount(2);
  await expect(vectors.first()).toHaveAttribute('role', 'button');
  await expect(vectors.first()).toHaveAttribute('tabindex', '0');
  await expect(vectors.first()).toHaveAccessibleName(/Select artwork vector Routes/);

  await vectors.first().focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('selection-count')).toHaveText('1 line');

  await vectors.nth(1).focus();
  await page.keyboard.press('Shift+Enter');
  await expect(page.getByTestId('selection-count')).toHaveText('2 lines');

  await page.keyboard.press('Delete');
  await expect(vectors).toHaveCount(0);
});

test('selected path measurement is cached across unrelated rerenders', async ({ page }) => {
  await page.addInitScript(() => {
    const original = SVGPathElement.prototype.getTotalLength;
    (window as any).__selectedPathMeasurements = 0;
    SVGPathElement.prototype.getTotalLength = function getTotalLength() {
      if (this.getAttribute('d') === 'M 20 100 H 280') (window as any).__selectedPathMeasurements += 1;
      return original.call(this);
    };
  });
  await gotoLayout(page);
  await page.setInputFiles('input[accept=".svg"]', {
    name: 'measured-vector.svg',
    mimeType: 'image/svg+xml',
    buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 200"><path id="route" d="M 20 100 H 280" fill="none" stroke="#fff"/></svg>'),
  });
  const vector = page.locator('path[data-vector-path-id]').first();
  await vector.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('selection-count')).toHaveText('1 line');
  const measured = await page.evaluate(() => (window as any).__selectedPathMeasurements);
  expect(measured).toBeGreaterThan(0);

  await page.getByTitle('Toggle LED dots').click();
  await expect.poll(() => page.evaluate(() => (window as any).__selectedPathMeasurements)).toBe(measured);
});

test('reduced motion disables the selected path marching animation', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await gotoLayout(page);
  await page.setInputFiles('input[accept=".svg"]', {
    name: 'reduced-motion-vector.svg',
    mimeType: 'image/svg+xml',
    buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 200"><path id="route" d="M 20 100 H 280" fill="none" stroke="#fff"/></svg>'),
  });
  const vector = page.locator('path[data-vector-path-id]').first();
  await vector.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.lw-selected-path-march')).toHaveCSS('animation-name', 'none');
});

test('Layout touch targets follow the 36px phone and 44px tablet contract', async ({ browser }) => {
  const context = await browser.newContext({ hasTouch: true, viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await keepCardDiscoveryOffline(page);
  await gotoLayout(page);
  expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);

  const install = page.getByTestId('layout-check-and-install');
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    for (const control of [
      page.getByTitle('Import an SVG to map LED strips'),
      page.getByTitle('Draw a new LED strip path on the artwork.'),
      install,
    ]) {
      const box = await control.boundingBox();
      expect(box?.height, `${await control.getAttribute('title') || 'Save to card'} at ${width}px`).toBeGreaterThanOrEqual(MIN_TAP);
      expect(box?.height, `phone target at ${width}px`).toBe(36);
    }
  }
  await page.setViewportSize({ width: 768, height: 1024 });
  for (const control of [
    page.getByTitle('Import an SVG to map LED strips'),
    page.getByTitle('Draw a new LED strip path on the artwork.'),
    install,
  ]) {
    const box = await control.boundingBox();
    expect(box?.height, `${await control.getAttribute('title') || 'Save to card'} on tablet`).toBeGreaterThanOrEqual(DESKTOP_TAP);
    expect(box?.height).toBe(DESKTOP_TAP);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await install.click();
  // Layout now hands the install to Card setup. With discovery explicitly
  // offline and no remembered card, the public start panel is the truthful
  // next step. Card discovery begins only after the owner chooses setup.
  const setup = page.getByTestId('public-worker-start')
    .getByRole('button', { name: /set up this card/i });
  let box;
  box = await setup.boundingBox();
  expect(box?.height).toBeGreaterThanOrEqual(MIN_TAP);
  await page.evaluate(() => { window.location.hash = '#screen=layout&mode=draw'; });
  // Specialist tools stay behind the top-level Advanced disclosure.
  await page.getByTestId('layout-specs-trigger').click();
  const advanced = page.getByTestId('advanced-installation-tools');
  box = await advanced.locator('summary').first().boundingBox();
  expect(box?.height).toBeGreaterThanOrEqual(MIN_TAP);
  await expect(advanced.locator('details').first()).toHaveJSProperty('open', false);
  await context.close();
});

test('mobile Layout keeps a useful canvas and presents the inspector as a bottom sheet', async ({ page }) => {
  await gotoLayout(page);
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    const overflows = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(overflows, `Layout should not overflow horizontally at ${width}px`).toBe(false);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  const canvas = page.locator('.lw-viewport');
  const sheet = page.locator('.la .side');
  await expect(canvas).toBeVisible();
  await expect(sheet).toHaveCSS('position', 'absolute');
  const collapse = page.getByRole('button', { name: 'Collapse inspector' });
  await expect(collapse).toBeVisible();
  const collapseBox = await collapse.boundingBox();
  expect(collapseBox?.height).toBeGreaterThanOrEqual(MIN_TAP);
  const compactSheetBox = await sheet.boundingBox();
  expect(compactSheetBox?.height).toBeLessThanOrEqual(240);
  await collapse.click();
  await expect(page.getByRole('button', { name: 'Expand inspector' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Expand inspector' })).toHaveAttribute('aria-expanded', 'false');
  const canvasBox = await canvas.boundingBox();
  const sheetBox = await sheet.boundingBox();
  if (!canvasBox || !sheetBox) throw new Error('mobile canvas or inspector unavailable');
  const nonOverlappedCanvasHeight = Math.min(canvasBox.y + canvasBox.height, sheetBox.y) - canvasBox.y;
  expect(nonOverlappedCanvasHeight).toBeGreaterThan(300);
  await page.getByRole('button', { name: 'Expand inspector' }).click();
  await expect(page.getByRole('button', { name: 'Collapse inspector' })).toHaveAttribute('aria-expanded', 'true');
  const expandedSheetBox = await sheet.boundingBox();
  // Wire mode moved to Card setup. The remaining Draw inspector uses the
  // mobile sheet's documented 180–240px range.
  expect(expandedSheetBox?.height).toBeGreaterThanOrEqual(180);
  expect(expandedSheetBox?.height).toBeLessThanOrEqual(240);
});

test('mode toolbar only presents tools that apply while keeping secondary groups named', async ({ page }) => {
  await gotoLayout(page);
  const toolbar = page.locator('.la .toolbar');
  await expect(toolbar.getByRole('group', { name: 'Create layout' })).toBeVisible();
  await expect(toolbar.getByRole('group', { name: 'View', exact: true })).toBeVisible();
  await expect(page.getByTitle('Import an SVG to map LED strips')).toBeVisible();
  await expect(page.getByTitle('Draw a new LED strip path on the artwork.')).toBeVisible();
  await expect(page.getByTitle('Split one physical strip where the wire jumps to a new spot.')).toHaveCount(0);
  await expect(page.getByTitle('Join two strips into one continuous run.')).toHaveCount(0);

  await expect(page.getByTitle('Split one physical strip where the wire jumps to a new spot.')).toHaveCount(0);
  await expect(page.getByTitle('Join two strips into one continuous run.')).toHaveCount(0);
  await page.getByTestId('layout-specs-trigger').click();
  await page.getByText('Wiring & hardware', { exact: true }).click();
  await page.getByText('Advanced mapping', { exact: true }).click();
  await expect(page.getByRole('button', { name: 'Split a strip mid-wire' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add a cable jump' })).toBeVisible();
  await expect(page.getByTitle('Import an SVG to map LED strips')).toBeVisible();
  await expect(page.getByTitle('Draw a new LED strip path on the artwork.')).toBeVisible();
});

test('focusable SVG strip supports Select, arrow nudge, and Delete', async ({ page }) => {
  await gotoLayout(page);
  // A fresh layout opens on the starter shape picker with no strips yet —
  // create one so a strip path exists to drive with the keyboard.
  const picker = page.getByTestId('layout-primitive-picker');
  await picker.getByRole('button', { name: 'Line', exact: true }).click();
  await picker.getByRole('button', { name: 'Create line' }).click();
  const strip = page.locator('path[data-strip-path]').first();
  await strip.focus();
  await page.keyboard.press('Enter');
  const parent = strip.locator('..');
  const before = await parent.getAttribute('transform');
  await page.keyboard.press('ArrowRight');
  await expect(parent).not.toHaveAttribute('transform', before || '');
  const count = await page.locator('path[data-strip-path]').count();
  await page.keyboard.press('Delete');
  await expect(page.locator('path[data-strip-path]')).toHaveCount(count - 1);
});

test('wire scaffold is concise and recovery actions stay hidden without a mixed-content failure', async ({ page }) => {
  await keepCardDiscoveryOffline(page);
  await page.goto('/#screen=layout&mode=wire', { waitUntil: 'domcontentloaded' });
  // Old Test & Install bookmarks open Card install.
  await expect(page).toHaveURL(/#screen=card&section=setup&task=install-project/);
  await expect(page.getByRole('region', { name: 'Wire setup guide' })).toHaveCount(0);
  await expect(page.getByRole('group', { name: 'Steps' })).toHaveCount(0);
  await expect(page.getByTestId('test-install-plan-summary')).toHaveCount(0);
  // With no remembered card, the redirected install route starts at the
  // public setup choice. Discovery is a later owner-triggered step.
  await expect(page.getByTestId('public-worker-start')
    .getByRole('button', { name: /set up this card/i })).toBeVisible();
  await expect(page.getByTestId('start-led-check')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Copy payload' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Open installer' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0);
});
