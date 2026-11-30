import { test, expect } from '@playwright/test';

async function gotoFreshLayout(page: any) {
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });
}

async function clickStripLed(page: any, stripId: string, ledIndex: number) {
  const led = page.getByTestId(`strip-led-${stripId}-${ledIndex}`);
  await expect(led).toBeVisible();
  const box = await led.boundingBox();
  if (!box) throw new Error(`LED ${ledIndex} has no pointer target.`);
  await led.dispatchEvent('pointerdown', {
    bubbles: true,
    button: 0,
    pointerId: 1,
    clientX: box.x + box.width / 2,
    clientY: box.y + box.height / 2,
  });
}

async function waitForSavedStripWiring(page: any) {
  await expect.poll(() => page.evaluate(() => {
    const layout = JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null')?.layout;
    return Boolean(layout?.strips?.length === 1 && layout?.wiring?.runs?.some((run: any) => run.source?.stripId === layout.strips[0].id));
  })).toBe(true);
}

async function seedLegacyDefaultCircles(page: any) {
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => {
    const circle = (id: string, name: string, radius: number, pixelCount: number) => ({
      id,
      name,
      pathData: `M ${320 - radius} 200 A ${radius} ${radius} 0 1 0 ${320 + radius} 200 A ${radius} ${radius} 0 1 0 ${320 - radius} 200 Z`,
      closed: true,
      pixelCount,
      generatedLayout: 'default-circle-v1',
      x: 0,
      y: 0,
      emit: 'omni',
      angle: 0,
      reversed: false,
      speed: 1,
      brightness: 1,
      hueShift: 0,
      patternId: null,
    });
    localStorage.clear();
    localStorage.setItem('lw_autosave_v3', JSON.stringify({
      version: 3,
      id: 'legacy-default-circles',
      name: 'Saved circle project',
      layout: {
        strips: [
          circle('default-outer-circle', 'Outer circle', 144, 27),
          circle('default-inner-circle', 'Inner circle', 64, 17),
        ],
        viewBox: '0 0 640 400',
        svgText: null,
        layers: [],
        density: 60,
        pxPerMm: 3.7795,
        patchBoard: null,
        wiring: null,
      },
    }));
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
}

test('a fresh layout offers primitive choices and creates a centered selected circle', async ({ page }) => {
  await gotoFreshLayout(page);

  const picker = page.getByTestId('layout-primitive-picker');
  await expect(picker).toBeVisible();
  await expect(picker.getByRole('button', { name: 'Line', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(picker.getByRole('button', { name: 'Circle', exact: true })).toBeVisible();
  await expect(picker.getByRole('button', { name: 'Square', exact: true })).toBeVisible();
  await expect(picker.getByRole('button', { name: 'Free draw', exact: true })).toBeVisible();
  await expect(picker.getByRole('button', { name: 'Import SVG' })).toBeVisible();

  await picker.getByRole('button', { name: 'Circle', exact: true }).click();
  await picker.getByRole('button', { name: 'Create circle' }).click();

  await expect(picker).toHaveCount(0);
  await expect(page.locator('.la-strip-row')).toHaveCount(1);
  await expect(page.locator('.la-strip-row')).toContainText('Circle');
  await expect(page.locator('.la-strip-row')).toHaveClass(/sel/);
  const path = page.locator('path[data-strip-path]');
  await expect(path).toHaveCount(1);
  await expect(path).toHaveAttribute('d', /A/);
  const center = await path.evaluate((element: SVGGraphicsElement) => {
    const box = element.getBBox();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  });
  expect(center.x).toBeCloseTo(320, 0);
  expect(center.y).toBeCloseTo(200, 0);

  await expect.poll(() => page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null');
    return saved ? [saved.layout?.starterPending, saved.layout?.strips?.length] : null;
  })).toEqual([false, 1]);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('layout-primitive-picker')).toHaveCount(0);
  await expect(page.locator('.la-strip-row')).toHaveCount(1);
});

async function holdDelayedAutosave(page: any) {
  // Keep the 500 ms timer pending across a real browser reload, independent of CI speed.
  await page.evaluate(() => {
    const schedule = window.setTimeout;
    window.setTimeout = ((callback, delay, ...args) =>
      schedule(callback, delay === 500 ? 60_000 : delay, ...args)) as typeof window.setTimeout;
  });
}

test('a newly created strip survives a browser reload before the delayed autosave', async ({ page }) => {
  await gotoFreshLayout(page);
  await expect.poll(() => readAutosaveStrips(page)).toHaveLength(2);
  await holdDelayedAutosave(page);
  const picker = page.getByTestId('layout-primitive-picker');
  await picker.getByRole('button', { name: 'Create line' }).click();
  const rows = page.locator('.la-strip-row');
  await expect(rows).toHaveCount(1);
  expect(await readAutosaveStrips(page)).toHaveLength(2);

  await page.reload({ waitUntil: 'domcontentloaded' });

  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('Line');
  const saved = await page.evaluate(() => {
    const primary = localStorage.getItem('lw_autosave_v3');
    const backup = localStorage.getItem('lw_autosave_v3_backup');
    return { mirrored: primary === backup, names: JSON.parse(primary!).layout.strips.map((strip: { name: string }) => strip.name) };
  });
  expect(saved).toEqual({ mirrored: true, names: ['Line'] });
});

test('reloading a dirty tab preserves a newer draft saved from another Studio tab', async ({ page }) => {
  await gotoFreshLayout(page);
  await page.getByTestId('layout-primitive-picker').getByRole('button', { name: 'Create line' }).click();
  await expect.poll(async () => (await readAutosaveStrips(page))?.map((strip: { name: string }) => strip.name)).toEqual(['Line']);

  const newerTab = await page.context().newPage();
  await newerTab.goto('/#screen=layout');
  await expect(newerTab.locator('.la-strip-row')).toHaveCount(1);
  await newerTab.getByRole('button', { name: 'Shapes', exact: true }).click();
  await newerTab.getByTestId('layout-add-strip-chooser').getByRole('button', { name: 'Circle', exact: true }).click();
  await expect.poll(async () => (await readAutosaveStrips(newerTab))?.map((strip: { name: string }) => strip.name)).toEqual(['Line', 'Circle']);
  await newerTab.close();

  // The older tab starts a new edit after the newer tab has already saved.
  await holdDelayedAutosave(page);
  await page.getByRole('button', { name: 'Shapes', exact: true }).click();
  await page.getByTestId('layout-add-strip-chooser').getByRole('button', { name: 'Square', exact: true }).click();
  await expect(page.locator('.la-strip-row .layer-name')).toHaveText(['Line', 'Square']);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('.la-strip-row .layer-name')).toHaveText(['Line', 'Circle']);
  const mirrors = await page.evaluate(() => localStorage.getItem('lw_autosave_v3') === localStorage.getItem('lw_autosave_v3_backup'));
  expect(mirrors).toBe(true);
});

test('an untouched fresh starter survives autosave reload, but a saved legacy circle layout is never hidden', async ({ page }) => {
  await gotoFreshLayout(page);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('lw_autosave_v3') !== null)).toBe(true);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('layout-primitive-picker')).toBeVisible();
  await expect(page.locator('path[data-strip-path]')).toHaveCount(0);

  await seedLegacyDefaultCircles(page);
  await expect(page.getByTestId('layout-primitive-picker')).toHaveCount(0);
  await expect(page.locator('.la-strip-row')).toHaveCount(2);
  await expect(page.locator('path[data-strip-path]')).toHaveCount(2);
});

test('canvas LED count matches the visible layout while starter data is suppressed', async ({ page }) => {
  await gotoFreshLayout(page);
  const ledCount = page.locator('.la-overlay.tl > div').filter({ has: page.locator('.k', { hasText: 'leds' }) }).locator('.v');
  await expect(ledCount).toHaveText('0');

  const picker = page.getByTestId('layout-primitive-picker');
  await picker.getByLabel('Starting strip LEDs').fill('18');
  await picker.getByRole('button', { name: 'Create line' }).click();
  await expect(ledCount).toHaveText('18');
  await expect(page.locator('.la-overlay.tl > div').filter({ has: page.locator('.k', { hasText: 'layers' }) }).locator('.v')).toHaveText('0 · 1 strip');
});

test('importing artwork clears starter provenance before reload', async ({ page }) => {
  await gotoFreshLayout(page);

  await page.setInputFiles('input[accept=".svg"]', {
    name: 'imported-shape.svg',
    mimeType: 'image/svg+xml',
    buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 400"><g id="shape" data-name="Shape"><path d="M 100 200 H 540" fill="none" stroke="#fff"/></g></svg>'),
  });
  await expect(page.getByTestId('layout-primitive-picker')).toHaveCount(0);
  // Import wires the artwork by itself and shows Wiring.
  await expect(page.getByTestId('mode-wiring')).toBeVisible();
  await expect.poll(() => page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null');
    return saved ? [saved.layout?.starterPending, Boolean(saved.layout?.svgText)] : null;
  })).toEqual([false, true]);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('layout-primitive-picker')).toHaveCount(0);
  await expect(page.getByTestId('mode-wiring')).toBeVisible();
});

async function readAutosaveStrips(page: any) {
  return page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null');
    return saved?.layout?.strips ?? null;
  });
}

test('"+ Add strip" offers icon tiles and grows size during manual LED entry', async ({ page }) => {
  await gotoFreshLayout(page);

  const picker = page.getByTestId('layout-primitive-picker');
  await picker.getByRole('button', { name: 'Create line' }).click();
  await expect(picker).toHaveCount(0);
  await expect(page.locator('.la-strip-row')).toHaveCount(1);

  const addButton = page.getByTestId('layout-add-strip');
  await expect(addButton).toBeVisible();
  await addButton.click();
  const chooser = page.getByTestId('layout-add-strip-chooser');
  // Five icon tiles: the four shapes plus the existing SVG import flow.
  await expect(chooser.getByRole('button', { name: 'Line', exact: true })).toBeVisible();
  await expect(chooser.getByRole('button', { name: 'Circle', exact: true })).toBeVisible();
  await expect(chooser.getByRole('button', { name: 'Square', exact: true })).toBeVisible();
  await expect(chooser.getByRole('button', { name: 'Free draw', exact: true })).toBeVisible();
  await expect(chooser.getByRole('button', { name: 'Import vector', exact: true })).toBeVisible();

  await chooser.getByLabel('New strip LEDs').fill('120');
  await expect(chooser.getByLabel('New strip size in metres')).toHaveValue('2.00');
  await expect(chooser.locator('.la-physical-rule-hint')).toHaveCount(0);
  await chooser.getByRole('button', { name: 'Circle', exact: true }).click();

  await expect(page.locator('.la-strip-row')).toHaveCount(2);
  await expect(page.locator('.la-strip-row').filter({ hasText: 'Circle' })).toHaveCount(1);
  await expect(page.locator('path[data-strip-path]')).toHaveCount(2);

  // The new strip is nudged so it never lands exactly on the first one.
  await expect.poll(async () => {
    const strips = await readAutosaveStrips(page);
    const circle = strips?.find((s: any) => s.name === 'Circle');
    return circle ? [circle.x, circle.y] : null;
  }).toEqual([24, 24]);

  const layout = await page.evaluate(() =>
    JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null')?.layout);
  const circle = layout.strips.find((s: any) => s.name === 'Circle');
  expect(circle.pixelCount).toBe(120);
  const expectedLength = 2000 * layout.pxPerMm;
  expect(Math.abs(circle.svgLength - expectedLength)).toBeLessThan(1);

  // Import vector reuses the existing hidden SVG input (native file chooser).
  await addButton.click();
  const fileChooserPromise = page.waitForEvent('filechooser');
  await chooser.getByRole('button', { name: 'Import vector', exact: true }).click();
  expect(await fileChooserPromise).toBeTruthy();
});

test('removing the last strip keeps Add strip available and can create its replacement', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoFreshLayout(page);
  await page.getByTestId('layout-primitive-picker').getByRole('button', { name: 'Create line' }).click();
  await page.getByLabel('More strip actions', { exact: true }).click();
  await page.getByRole('button', { name: 'Remove strip', exact: true }).click();

  await expect(page.locator('.la-strip-row')).toHaveCount(0);
  const addButton = page.getByTestId('layout-add-strip');
  await expect(addButton).toBeVisible();
  await addButton.click();
  await page.getByTestId('layout-add-strip-chooser').getByRole('button', { name: 'Circle', exact: true }).click();

  await expect(page.locator('.la-strip-row')).toHaveCount(1);
  await expect(page.locator('.la-strip-row')).toContainText('Circle');
  await expect(page.locator('path[data-strip-path]')).toHaveCount(1);
});

for (const viewport of [
  { name: 'desktop', width: 1440, height: 900, hasTouch: false },
  { name: 'phone', width: 390, height: 844, hasTouch: true },
]) {
  test.describe(viewport.name, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height }, hasTouch: viewport.hasTouch });

    test('Shapes stays visible before the strip inventory with or without its heading', async ({ page }) => {
      await gotoFreshLayout(page);
      await page.getByTestId('layout-primitive-picker').getByRole('button', { name: 'Create line' }).click();

      const shapes = page.getByRole('button', { name: 'Shapes', exact: true });
      const inventoryHeading = page.getByText('LED strips', { exact: true });
      const stripRows = page.locator('.la-strip-row');
      await expect(shapes).toHaveCount(1);
      await expect(page.getByRole('group', { name: 'Create layout' }).getByTestId('layout-add-strip')).toBeInViewport();
      await expect(stripRows).toHaveCount(1);
      await expect(inventoryHeading).toHaveCount(0);
      const isBefore = (selector: string) => shapes.evaluate((add, targetSelector) => {
        const target = document.querySelector(targetSelector);
        return Boolean(target && add.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING);
      }, selector);
      expect(await isBefore('.la-strip-row')).toBe(true);

      if (viewport.hasTouch) await shapes.tap();
      else await shapes.press('Enter');
      const chooser = page.getByTestId('layout-add-strip-chooser');
      await expect(chooser).toBeInViewport();
      await chooser.getByRole('combobox', { name: 'New strip GPIO output' }).selectOption('17');
      await chooser.getByRole('button', { name: 'Circle', exact: true }).click();

      await expect(stripRows).toHaveCount(2);
      await expect(inventoryHeading).toBeVisible();
      await expect(shapes).toHaveCount(1);
      await expect(shapes).toBeInViewport();
      expect(await isBefore('.la-led-strips-heading')).toBe(true);
    });
  });
}

test('an expanded strip lets the maker choose its reel density', async ({ page }) => {
  await gotoFreshLayout(page);
  const picker = page.getByTestId('layout-primitive-picker');
  await picker.getByRole('button', { name: 'Circle', exact: true }).click();
  await picker.getByRole('button', { name: 'Create circle' }).click();

  const density = page.getByTestId('strip-density-control');
  await expect(density).toBeVisible();
  await expect(density.getByRole('button', { name: '60 LEDs/m' })).toHaveAttribute('aria-pressed', 'true');
  await density.getByRole('button', { name: '144 LEDs/m' }).click();

  await expect.poll(async () => {
    const layout = await page.evaluate(() =>
      JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null')?.layout);
    const strip = layout?.strips?.[0];
    return strip ? layout.stripDensities?.[strip.id] : null;
  }).toBe(144);

  await expect(page.getByText(/Count follows size at this strip's density/)).toHaveCount(0);
});

test('physical strip values can be typed and density is chosen before creating a strip', async ({ page }) => {
  await gotoFreshLayout(page);

  const picker = page.getByTestId('layout-primitive-picker');
  await picker.getByLabel('Starting strip LEDs').fill('120');
  const starterDensity = page.getByTestId('primitive-density-control');
  await starterDensity.getByRole('button', { name: '96 LEDs/m' }).click();
  await picker.getByRole('button', { name: 'Circle', exact: true }).click();
  await picker.getByRole('button', { name: 'Create circle' }).click();

  await expect.poll(async () => {
    const layout = await page.evaluate(() =>
      JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null')?.layout);
    const strip = layout?.strips?.[0];
    return strip ? [strip.pixelCount, layout.stripDensities?.[strip.id]] : null;
  }).toEqual([120, 96]);

  const size = page.getByLabel('Strip length in metres');
  await size.fill('0.5');
  await size.press('Tab');
  await expect.poll(async () => {
    const layout = await page.evaluate(() =>
      JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null')?.layout);
    const strip = layout?.strips?.[0];
    return strip ? [strip.pixelCount, Number((strip.svgLength / layout.pxPerMm / 1000).toFixed(9))] : null;
  }).toEqual([48, 0.5]);

  const ledCount = page.getByRole('spinbutton', { name: /LED count$/ });
  await ledCount.fill('60');
  await ledCount.press('Enter');
  await expect.poll(async () => {
    const saved = JSON.parse(await page.evaluate(() => localStorage.getItem('lw_autosave_v3') || 'null'));
    const strip = saved?.layout?.strips?.[0];
    if (!strip) return null;
    const meters = strip.svgLength / saved.layout.pxPerMm / 1000;
    return [strip.pixelCount, Number(meters.toFixed(3))];
  }).toEqual([60, 0.625]);
});

test('the Add strip chooser sets density before the new shape is drawn', async ({ page }) => {
  await gotoFreshLayout(page);
  await page.getByTestId('layout-primitive-picker').getByRole('button', { name: 'Create line' }).click();

  await page.getByTestId('layout-add-strip').click();
  const chooser = page.getByTestId('layout-add-strip-chooser');
  const density = page.getByTestId('add-strip-density-control');
  await density.getByRole('button', { name: '144 LEDs/m' }).click();
  await chooser.getByLabel('New strip LEDs').fill('144');
  await chooser.getByRole('button', { name: 'Circle', exact: true }).click();

  await expect.poll(async () => {
    const layout = await page.evaluate(() =>
      JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null')?.layout);
    const strip = layout?.strips?.find((item: any) => item.name === 'Circle');
    return strip ? [strip.pixelCount, layout.stripDensities?.[strip.id]] : null;
  }).toEqual([144, 144]);
});

test('the physical creation controls keep LEDs, size, and density linked', async ({ page }) => {
  await gotoFreshLayout(page);

  const picker = page.getByTestId('layout-primitive-picker');
  await picker.getByLabel('Starting strip LEDs').fill('60');
  await picker.getByTestId('primitive-density-control').getByRole('button', { name: '30 LEDs/m' }).click();
  await expect(picker.getByLabel('Starting strip size in metres')).toHaveValue('2.00');
  await picker.getByLabel('Starting strip size in metres').fill('1.5');
  await picker.getByLabel('Starting strip size in metres').press('Tab');
  await expect(picker.getByLabel('Starting strip LEDs')).toHaveValue('45');
  await picker.getByRole('button', { name: 'Create line' }).click();

  await expect.poll(async () => {
    const layout = await page.evaluate(() =>
      JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null')?.layout);
    const strip = layout?.strips?.[0];
    return strip ? [strip.pixelCount, layout.stripDensities?.[strip.id], Number((strip.svgLength / layout.pxPerMm / 1000).toFixed(9))] : null;
  }).toEqual([45, 30, 1.5]);
});

test('the Add strip controls match the selected-strip physical controls', async ({ page }) => {
  await gotoFreshLayout(page);
  await page.getByTestId('layout-primitive-picker').getByRole('button', { name: 'Create line' }).click();
  await page.getByTestId('layout-add-strip').click();

  const chooser = page.getByTestId('layout-add-strip-chooser');
  await expect(chooser.getByRole('button', { name: 'One new LED fewer' })).toBeVisible();
  await expect(chooser.getByRole('button', { name: 'One new LED more' })).toBeVisible();
  await expect(chooser.getByRole('button', { name: 'Make new strip smaller' })).toBeVisible();
  await expect(chooser.getByRole('button', { name: 'Make new strip bigger' })).toBeVisible();
  await expect(chooser.getByLabel('New strip GPIO output')).toBeVisible();

  const ledBox = await chooser.getByLabel('New strip LEDs').boundingBox();
  const sizeBox = await chooser.getByLabel('New strip size in metres').boundingBox();
  const gpioBox = await chooser.getByLabel('New strip GPIO output').boundingBox();
  const densityBox = await chooser.getByTestId('add-strip-density-control').boundingBox();
  expect(Math.abs((ledBox?.y ?? 0) - (sizeBox?.y ?? 0))).toBeLessThanOrEqual(2);
  expect(Math.abs((gpioBox?.y ?? 0) - (densityBox?.y ?? 0))).toBeLessThanOrEqual(2);

  const size = chooser.getByLabel('New strip size in metres');
  await chooser.getByRole('button', { name: 'One new LED more' }).click();
  await expect(chooser.getByLabel('New strip LEDs')).toHaveValue('61');
  await expect(size).toHaveValue('1.02');

  await chooser.getByRole('button', { name: 'Make new strip bigger' }).click();
  await expect(chooser.getByLabel('New strip LEDs')).toHaveValue('68');
  await expect(size).toHaveValue('1.13');

  await chooser.getByLabel('New strip GPIO output').selectOption('17');
  await chooser.getByTestId('add-strip-density-control').getByRole('button', { name: '30 LEDs/m' }).click();
  await expect(size).toHaveValue('1.13');
  await expect(chooser.getByLabel('New strip LEDs')).toHaveValue('34');

  await chooser.getByRole('button', { name: 'Circle', exact: true }).click();
  await expect.poll(async () => page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null');
    const strip = saved?.layout?.strips?.find((item: any) => item.name === 'Circle');
    const run = saved?.layout?.wiring?.runs?.find((item: any) => item.source?.stripId === strip?.id);
    const output = saved?.layout?.wiring?.outputs?.find((item: any) => item.runIds?.includes(run?.id));
    return output?.pin;
  })).toBe(17);
});

test('size, density, and LED count stay linked', async ({ page }) => {
  await gotoFreshLayout(page);
  await page.getByTestId('layout-primitive-picker').getByRole('button', { name: 'Create line' }).click();

  let starting: any = null;
  await expect.poll(async () => {
    const strips = await readAutosaveStrips(page);
    starting = strips?.[0] ?? null;
    return Boolean(starting?.svgLength > 0);
  }).toBe(true);

  await page.getByRole('button', { name: 'Make strip bigger' }).click();
  await expect.poll(async () => {
    const strips = await readAutosaveStrips(page);
    const strip = strips?.[0];
    return strip ? [strip.pixelCount, strip.svgLength > starting.svgLength] : null;
  }).toEqual([Math.round(starting.pixelCount / 0.9), true]);

  const linked = (await readAutosaveStrips(page))?.[0];
  await page.getByRole('button', { name: /^One more LED in / }).click();
  await expect.poll(async () => {
    const saved = JSON.parse(await page.evaluate(() => localStorage.getItem('lw_autosave_v3') || 'null'));
    const strip = saved?.layout?.strips?.[0];
    if (!strip) return null;
    const meters = strip.svgLength / saved.layout.pxPerMm / 1000;
    const dens = saved.layout.stripDensities?.[strip.id] ?? saved.layout.density;
    return [strip.pixelCount, strip.pixels?.length ?? 0, Math.round(meters * dens), strip.svgLength > linked.svgLength];
  }).toEqual([linked.pixelCount + 1, linked.pixelCount + 1, linked.pixelCount + 1, true]);

  await expect(page.locator('[data-testid^="strip-led-"]')).toHaveCount(linked.pixelCount + 1);

  await expect(page.locator('.la-strip-caption')).toHaveCount(0);
  await expect(page.getByRole('spinbutton', { name: /LED count$/ }))
    .not.toHaveAttribute('title');
  await expect(page.getByLabel('Strip length in metres', { exact: true }))
    .not.toHaveAttribute('title');

  const actions = page.locator('.la-strip-menu-popover');
  await page.getByLabel('More strip actions', { exact: true }).click();
  await expect(actions.getByRole('button', { name: 'Flip path direction' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Duplicate strip', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Remove strip', exact: true })).toBeVisible();
  await expect(actions.getByRole('button', { name: 'Calibrate scale from LED count' })).toHaveCount(0);
  await expect(page.getByText(/Drag on canvas to move/)).toHaveCount(0);
});

test('a locked 256-LED Find-my-strips count can be typed to the real length', async ({ page }) => {
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => {
    const pxPerMm = 3.7795;
    const lengthM = 0.13;
    const svgLength = lengthM * 1000 * pxPerMm;
    localStorage.clear();
    localStorage.setItem('lw_autosave_v3', JSON.stringify({
      version: 3,
      id: 'lightweaver-bench-discovery-v1',
      name: 'Untitled Project',
      layout: {
        starterPending: false,
        strips: [{
          id: 'bench-strip',
          name: 'Untitled Project',
          pathData: `M 100 200 L ${100 + svgLength} 200`,
          svgLength,
          closed: false,
          pixelCount: 256,
          x: 0, y: 0, emit: 'omni', angle: 0, reversed: false,
          speed: 1, brightness: 1, hueShift: 0, patternId: null,
        }],
        viewBox: '0 0 640 400',
        svgText: null,
        layers: [],
        density: 60,
        pxPerMm,
        patchBoard: { physicalLocked: true },
        wiring: {
          version: 1,
          locked: true,
          verified: true,
          controllerAnchor: null,
          outputs: [{ id: 'out1', name: 'GPIO 18', pin: 18, runIds: ['run-bench-strip'] }],
          runs: [{
            id: 'run-bench-strip',
            type: 'strip',
            source: { stripId: 'bench-strip', from: 0, to: 255 },
            directionPolicy: 'flexible',
            physicalDirection: 'source-forward',
            seamLed: null,
            verified: true,
          }],
        },
      },
    }));
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  const row = page.locator('.la-strip-row').first();
  await expect(row).toBeVisible();
  await expect(page.getByTestId('layout-total-led-count')).toHaveValue('256');
  await row.click();
  const count = page.getByRole('spinbutton', { name: 'Untitled Project LED count' });
  await expect(count).toHaveValue('256');
  await count.fill('41');
  await count.blur();
  await expect(count).toHaveValue('41');
  await expect(page.getByTestId('layout-total-led-count')).toHaveValue('41');
  await expect.poll(() => page.evaluate(() => {
    const wiring = JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null')?.layout?.wiring;
    return [wiring?.locked, wiring?.verified, wiring?.runs?.[0]?.verified, wiring?.runs?.[0]?.source?.to];
  })).toEqual([false, false, false, 40]);
  await page.getByTitle(/^Undo \(/).click();
  await expect(page.getByTestId('layout-total-led-count')).toHaveValue('256');
  await expect.poll(() => page.evaluate(() => {
    const wiring = JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null')?.layout?.wiring;
    return [wiring?.locked, wiring?.verified, wiring?.runs?.[0]?.verified, wiring?.runs?.[0]?.source?.to];
  })).toEqual([true, true, true, 255]);
});

test('GPIO picker groups strips by output and assigns the selected strip to that wire', async ({ page }) => {
  await gotoFreshLayout(page);
  await page.getByTestId('layout-primitive-picker').getByRole('button', { name: 'Create line' }).click();
  await page.getByTestId('layout-add-strip').click();
  await page.getByTestId('layout-add-strip-chooser').getByRole('button', { name: 'Line', exact: true }).click();
  await expect(page.locator('.la-strip-row')).toHaveCount(2);

  const firstStrip = page.locator('[data-strip-id]').first();
  if (!await firstStrip.locator('.la-strip-detail').isVisible()) await firstStrip.locator('.la-strip-row').click();
  const gpio = page.getByLabel('GPIO output');
  await expect(gpio).toBeVisible();
  await gpio.selectOption('17');
  await expect(gpio).toHaveValue('17');

  await expect(page.getByTestId('gpio-group-17')).toContainText('GPIO 17');
  await expect.poll(async () => page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null');
    return saved?.layout?.wiring?.outputs?.map((output: any) => ({ pin: output.pin, runIds: output.runIds }));
  })).toEqual(expect.arrayContaining([
    expect.objectContaining({ pin: 16, runIds: expect.any(Array) }),
    expect.objectContaining({ pin: 17, runIds: expect.any(Array) }),
  ]));
});

test('GPIO picker unlocks verified wiring and applies the chosen pin', async ({ page }) => {
  await gotoFreshLayout(page);
  await page.getByTestId('layout-primitive-picker').getByRole('button', { name: 'Create line' }).click();
  await expect.poll(() => page.evaluate(() => Boolean(localStorage.getItem('lw_autosave_v3')))).toBe(true);
  await page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null');
    saved.layout.wiring.locked = true;
    saved.layout.wiring.verified = true;
    localStorage.setItem('lw_autosave_v3', JSON.stringify(saved));
  });
  await page.reload();

  const strip = page.locator('[data-strip-id]').first();
  if (!await strip.locator('.la-strip-detail').isVisible()) await strip.locator('.la-strip-row').click();
  const gpio = page.getByLabel('GPIO output');
  await gpio.selectOption('17');
  await expect(gpio).toHaveValue('17');
  await expect.poll(async () => page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null');
    return [saved?.layout?.wiring?.locked, saved?.layout?.wiring?.outputs?.[0]?.pin];
  })).toEqual([false, 17]);
});

test('GPIO picker reconciles a run after the strip LED count is reduced', async ({ page }) => {
  await gotoFreshLayout(page);
  await page.getByTestId('layout-primitive-picker').getByRole('button', { name: 'Create line' }).click();
  const strip = page.locator('[data-strip-id]').first();
  if (!await strip.locator('.la-strip-detail').isVisible()) await strip.locator('.la-strip-row').click();

  const ledCount = page.getByRole('spinbutton', { name: /LED count$/ });
  await ledCount.fill('12');
  await ledCount.press('Tab');
  await page.getByLabel('GPIO output').selectOption('17');

  await expect(page.getByLabel('GPIO output')).toHaveValue('17');
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('Draw strip rows drag into first-to-last wiring order', async ({ page }) => {
  await gotoFreshLayout(page);
  await page.getByTestId('layout-primitive-picker').getByRole('button', { name: 'Create line' }).click();
  await page.getByTestId('layout-add-strip').click();
  await page.getByTestId('layout-add-strip-chooser').getByRole('button', { name: 'Line', exact: true }).click();

  const rows = page.locator('.la-strip-row');
  await expect(rows).toHaveCount(2);
  const secondName = await rows.nth(1).locator('.layer-name').innerText();
  await expect.poll(async () => page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null');
    return saved?.layout?.wiring?.outputs?.[0]?.runIds;
  })).toEqual(['run-strip-1', 'run-strip-2']);
  await page.evaluate(() => {
    (window as any).__stripDragTrace = [];
    for (const type of ['dragstart', 'drop']) {
      document.addEventListener(type, event => {
        const drag = event as DragEvent;
        const hit = document.elementFromPoint(drag.clientX, drag.clientY);
        (window as any).__stripDragTrace.push({
          type,
          target: (event.target as Element)?.closest?.('.la-strip-row')?.querySelector('.layer-name')?.textContent || '',
          hit: hit?.closest?.('.la-strip-row')?.querySelector('.layer-name')?.textContent || '',
          data: type === 'drop' ? drag.dataTransfer?.getData('application/x-lightweaver-strip') : '',
        });
      }, true);
    }
  });
  const source = await rows.nth(1).boundingBox();
  const name = await rows.nth(1).locator('.layer-name').boundingBox();
  const target = await rows.nth(0).boundingBox();
  if (!source || !name || !target) throw new Error('Expected both strip rows and the source name.');
  // Start on the strip name and drop inside the target's upper half.
  // Measured coordinates avoid a fixed point on a wrapping row's edge.
  await rows.nth(1).dragTo(rows.nth(0), {
    sourcePosition: { x: name.x + name.width / 2 - source.x, y: name.y + name.height / 2 - source.y },
    targetPosition: { x: Math.min(80, target.width / 3), y: Math.max(10, target.height / 4) },
  });
  const dragTrace = await page.evaluate(() => (window as any).__stripDragTrace);
  expect(dragTrace).toContainEqual(expect.objectContaining({ type: 'dragstart', target: secondName }));
  expect(dragTrace).toContainEqual(expect.objectContaining({ type: 'drop', target: 'Line', hit: 'Line', data: '["strip-2"]' }));

  await expect(rows.first().locator('.layer-name')).toHaveText(secondName);
  await expect.poll(async () => page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null');
    return saved?.layout?.wiring?.outputs?.[0]?.runIds;
  })).toEqual(['run-strip-2', 'run-strip-1']);
});

test('dropping below a Draw strip places the row after it', async ({ page }) => {
  await gotoFreshLayout(page);
  await page.getByTestId('layout-primitive-picker').getByRole('button', { name: 'Create line' }).click();
  await page.getByTestId('layout-add-strip').click();
  await page.getByTestId('layout-add-strip-chooser').getByRole('button', { name: 'Line', exact: true }).click();

  const rows = page.locator('.la-strip-row');
  const secondName = await rows.nth(1).locator('.layer-name').innerText();
  const targetBox = await rows.nth(1).boundingBox();
  if (!targetBox) throw new Error('Expected a second strip row.');
  await rows.nth(0).dragTo(rows.nth(1), { targetPosition: { x: 24, y: targetBox.height - 2 } });

  await expect(rows.first().locator('.layer-name')).toHaveText(secondName);
});

test('the Size + control grows a strip ~23% about a fixed center', async ({ page }) => {
  await gotoFreshLayout(page);
  await page.getByTestId('layout-primitive-picker').getByRole('button', { name: 'Create line' }).click();
  await expect(page.locator('.la-strip-row')).toHaveCount(1);

  // Starter creation leaves the row detail expanded; wait for the autosave baseline.
  const grow = page.getByRole('button', { name: 'Make strip bigger' });
  await expect(grow).toBeVisible();
  let before: any = null;
  await expect.poll(async () => {
    const strips = await readAutosaveStrips(page);
    before = strips?.[0] ?? null;
    return Boolean(before?.svgLength > 0 && before?.pixels?.length > 1);
  }).toBe(true);

  await grow.click();
  await grow.click();

  let after: any = null;
  await expect.poll(async () => {
    const strips = await readAutosaveStrips(page);
    after = strips?.[0] ?? null;
    return Boolean(after?.svgLength > before.svgLength * 1.2);
  }).toBe(true);

  // Two ×(1/0.9) grows = ×1.2346 ≈ +23%.
  const ratio = after.svgLength / before.svgLength;
  expect(ratio).toBeGreaterThan(1.21);
  expect(ratio).toBeLessThan(1.26);

  // Sampled pixels actually spread apart on the canvas.
  const endpointSpread = (s: any) => {
    const first = s.pixels[0];
    const last = s.pixels[s.pixels.length - 1];
    return Math.hypot(last.x - first.x, last.y - first.y);
  };
  expect(endpointSpread(after)).toBeGreaterThan(endpointSpread(before) * 1.2);

  // …while the on-screen center stays put (within 2px).
  const endpointCenter = (s: any) => {
    const first = s.pixels[0];
    const last = s.pixels[s.pixels.length - 1];
    return { x: (first.x + last.x) / 2, y: (first.y + last.y) / 2 };
  };
  const centerBefore = endpointCenter(before);
  const centerAfter = endpointCenter(after);
  expect(Math.abs(centerAfter.x - centerBefore.x)).toBeLessThanOrEqual(2);
  expect(Math.abs(centerAfter.y - centerBefore.y)).toBeLessThanOrEqual(2);

  // Physical-first: a non-pinned strip's LED count is re-derived from the new
  // length at the fixed density (count = length(m) × density) on every resize.
  const layout = await page.evaluate(() =>
    JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null')?.layout);
  expect(after.pixelCount).toBe(
    Math.max(1, Math.round((after.svgLength / layout.pxPerMm) * layout.density / 1000)));

  // A hand-pinned count survives resize: pin it via the LEDs fine-tune input,
  // grow again, and the count must not recount.
  const count = page.getByRole('spinbutton', { name: /LED count$/ });
  await count.fill('60');
  await count.blur();
  await grow.click();
  await expect.poll(async () => {
    const strips = await readAutosaveStrips(page);
    const s = strips?.[0];
    return s ? [s.pixelCount, s.svgLength > after.svgLength * 1.05] : null;
  }).toEqual([60, true]);
});

test('resized geometry persists across reload', async ({ page }) => {
  await gotoFreshLayout(page);
  await page.getByTestId('layout-primitive-picker').getByRole('button', { name: 'Create line' }).click();

  const grow = page.getByRole('button', { name: 'Make strip bigger' });
  await grow.click();
  await grow.click();
  let grown = 0;
  await expect.poll(async () => {
    const strips = await readAutosaveStrips(page);
    grown = strips?.[0]?.svgLength ?? 0;
    return grown > 450; // starter line is 384px; ×1.2346 ≈ 474
  }).toBe(true);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('.la-strip-row')).toHaveCount(1);

  // Autosaved geometry survived the reload…
  await expect.poll(async () => {
    const strips = await readAutosaveStrips(page);
    return Math.round(strips?.[0]?.svgLength ?? 0);
  }).toBe(Math.round(grown));

  // …and the on-canvas path really is the scaled one (horizontal line: bbox width = length).
  const width = await page.locator('path[data-strip-path]').evaluate(
    (element: SVGGraphicsElement) => element.getBBox().width);
  expect(Math.abs(width - grown)).toBeLessThan(2);

  // The expanded row keeps the persisted physical length directly editable.
  await page.locator('.la-strip-row').click();
  const layout = await page.evaluate(() =>
    JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null')?.layout);
  const meters = grown / layout.pxPerMm / 1000;
  const metersText = meters >= 10 ? meters.toFixed(1) : meters.toFixed(2);
  const readout = page.getByTestId('strip-size-readout');
  await expect(readout.getByRole('spinbutton', { name: 'Strip length in metres' })).toHaveValue(metersText);
  await expect(readout).toContainText('m');
});

test('Set first LED anchors the specifically clicked LED dot', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await gotoFreshLayout(page);
  const picker = page.getByTestId('layout-primitive-picker');
  await picker.getByRole('button', { name: 'Circle', exact: true }).click();
  await picker.getByRole('spinbutton', { name: 'Starting strip size in metres' }).fill('0.1');
  await picker.getByRole('spinbutton', { name: 'Starting strip size in metres' }).blur();
  await picker.getByRole('button', { name: 'Create circle' }).click();
  if (await page.getByLabel('More strip actions').count() === 0) await page.locator('.la-strip-row').first().click();

  await page.getByRole('button', { name: 'Set first LED' }).click();
  const activeFirstLedButton = page.getByRole('button', { name: 'Cancel first LED selection' });
  await expect(activeFirstLedButton).toBeVisible();
  await expect(activeFirstLedButton).toHaveClass(/active/);
  await expect.poll(() => activeFirstLedButton.evaluate(node => getComputedStyle(node).boxShadow)).not.toBe('none');
  await expect.poll(() => page.locator('path[data-strip-path]').evaluate(node =>
    getComputedStyle(node.ownerSVGElement!).cursor)).toBe('crosshair');
  const markerBefore = await page.getByTestId('first-led-marker').evaluate(marker => {
    const transform = marker.transform.baseVal.consolidate()?.matrix;
    return transform ? [transform.e, transform.f] : null;
  });
  const stripId = await page.locator('path[data-strip-path]').getAttribute('data-strip-path');
  const target = await page.locator(`[data-testid^="strip-led-${stripId}-"]`).evaluateAll(nodes => {
    const candidate = nodes.map(node => {
      const circle = node.querySelector('circle');
      if (!circle) return null;
      const rect = circle.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      const hit = document.elementFromPoint(x, y);
      return hit && node.contains(hit) ? {
        index: Number(node.getAttribute('data-testid')?.split('-').pop()),
        x: x + rect.width * 1.5,
        y,
        ledX: Number(circle.getAttribute('cx')),
        ledY: Number(circle.getAttribute('cy')),
      } : null;
    }).find(candidate => candidate && candidate.index > 0);
    if (!candidate) throw new Error('No rendered LED accepts a real pointer hit.');
    return candidate;
  });
  await page.mouse.click(target.x, target.y);

  await expect.poll(async () => page.evaluate(id => {
    const layout = JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null')?.layout;
    return layout?.wiring?.runs?.find((run: any) => run.source?.stripId === id)?.seamLed;
  }, stripId)).toBe(target.index);
  await expect(page.getByRole('button', { name: 'Set first LED' })).toBeVisible();
  await expect.poll(() => page.getByTestId('first-led-marker').evaluate(marker => {
    const transform = marker.transform.baseVal.consolidate()?.matrix;
    return transform ? [transform.e, transform.f] : null;
  })).toEqual([target.ledX, target.ledY]);
  expect([target.ledX, target.ledY]).not.toEqual(markerBefore);
});

test('Set first LED repairs a stale run range left by an LED count change', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await gotoFreshLayout(page);
  const picker = page.getByTestId('layout-primitive-picker');
  await picker.getByRole('button', { name: 'Circle', exact: true }).click();
  await picker.getByRole('button', { name: 'Create circle' }).click();
  await waitForSavedStripWiring(page);
  await expect.poll(() => page.evaluate(() => Boolean(localStorage.getItem('lw_autosave_v3')))).toBe(true);

  const seeded = await page.evaluate(() => {
    const project = JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null');
    const strip = project.layout.strips[0];
    const run = project.layout.wiring.runs.find((item: any) => item.source?.stripId === strip.id);
    run.source.to = strip.pixelCount + 20;
    localStorage.setItem('lw_autosave_v3', JSON.stringify(project));
    return { stripId: strip.id, lastLed: strip.pixelCount - 1 };
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('.la-strip-row').click();
  await page.getByRole('button', { name: 'Set first LED' }).click();
  await clickStripLed(page, seeded.stripId, 2);

  await expect.poll(() => page.evaluate(({ stripId }) => {
    const layout = JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null')?.layout;
    const run = layout?.wiring?.runs?.find((item: any) => item.source?.stripId === stripId);
    return run ? [run.source.from, run.source.to, run.seamLed] : null;
  }, seeded)).toEqual([0, seeded.lastLed, 2]);
  await expect(page.getByRole('button', { name: 'Set first LED' })).toBeVisible();
});

test('Set first LED targets the split run containing the clicked light', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await gotoFreshLayout(page);
  const picker = page.getByTestId('layout-primitive-picker');
  await picker.getByRole('button', { name: 'Circle', exact: true }).click();
  await picker.getByRole('button', { name: 'Create circle' }).click();
  await waitForSavedStripWiring(page);

  const seeded = await page.evaluate(() => {
    const project = JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null');
    const strip = project.layout.strips[0];
    const runIndex = project.layout.wiring.runs.findIndex((item: any) => item.source?.stripId === strip.id);
    const original = project.layout.wiring.runs[runIndex];
    const middle = Math.floor((strip.pixelCount - 1) / 2);
    const first = { ...original, id: `${original.id}-head`, source: { ...original.source, from: 0, to: middle }, seamLed: null };
    const second = { ...original, id: `${original.id}-tail`, source: { ...original.source, from: middle + 1, to: strip.pixelCount - 1 }, seamLed: null };
    project.layout.wiring.runs.splice(runIndex, 1, first, second);
    project.layout.wiring.outputs.forEach((output: any) => {
      output.runIds = output.runIds.flatMap((id: string) => id === original.id ? [first.id, second.id] : [id]);
    });
    localStorage.setItem('lw_autosave_v3', JSON.stringify(project));
    return { stripId: strip.id, targetLed: Math.min(strip.pixelCount - 1, middle + 2), firstRunId: first.id, secondRunId: second.id };
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('.la-strip-row').click();
  await page.getByRole('button', { name: 'Set first LED' }).click();
  await clickStripLed(page, seeded.stripId, seeded.targetLed);

  await expect.poll(() => page.evaluate(({ firstRunId, secondRunId }) => {
    const runs = JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null')?.layout?.wiring?.runs || [];
    return [runs.find((run: any) => run.id === firstRunId)?.seamLed, runs.find((run: any) => run.id === secondRunId)?.seamLed];
  }, seeded)).toEqual([null, seeded.targetLed]);
  const marker = await page.getByTestId('first-led-marker').evaluate(node => {
    const matrix = node.transform.baseVal.consolidate()?.matrix;
    return matrix ? [matrix.e, matrix.f] : null;
  });
  const target = await page.getByTestId(`strip-led-${seeded.stripId}-${seeded.targetLed}`).locator('circle').first().evaluate(circle => [Number(circle.getAttribute('cx')), Number(circle.getAttribute('cy'))]);
  expect(marker).toEqual(target);
});

test('a rejected first LED change stays armed and explains the wiring error', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await gotoFreshLayout(page);
  const picker = page.getByTestId('layout-primitive-picker');
  await picker.getByRole('button', { name: 'Circle', exact: true }).click();
  await picker.getByRole('button', { name: 'Create circle' }).click();
  await waitForSavedStripWiring(page);
  const stripId = await page.evaluate(() => {
    const project = JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null');
    project.layout.wiring.outputs[0].pin = 999;
    localStorage.setItem('lw_autosave_v3', JSON.stringify(project));
    return project.layout.strips[0].id;
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('.la-strip-row').click();
  await page.getByRole('button', { name: 'Set first LED' }).click();
  await clickStripLed(page, stripId, 2);

  await expect(page.getByRole('button', { name: 'Cancel first LED selection' })).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('Unsupported output pin 999');
});

test('the first LED marker starts at the data-input end of a reversed strip', async ({ page }) => {
  await gotoFreshLayout(page);
  const picker = page.getByTestId('layout-primitive-picker');
  await picker.getByRole('button', { name: 'Create line' }).click();
  await waitForSavedStripWiring(page);
  const seeded = await page.evaluate(() => {
    const project = JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null');
    const strip = project.layout.strips[0];
    const run = project.layout.wiring.runs.find((item: any) => item.source?.stripId === strip.id);
    run.physicalDirection = 'source-reverse';
    run.seamLed = null;
    localStorage.setItem('lw_autosave_v3', JSON.stringify(project));
    return { stripId: strip.id, lastLed: strip.pixelCount - 1 };
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('.la-strip-row').click();

  const marker = await page.getByTestId('first-led-marker').evaluate(node => {
    const matrix = node.transform.baseVal.consolidate()?.matrix;
    return matrix ? [matrix.e, matrix.f] : null;
  });
  const target = await page.getByTestId(`strip-led-${seeded.stripId}-${seeded.lastLed}`).locator('circle').first().evaluate(circle => [Number(circle.getAttribute('cx')), Number(circle.getAttribute('cy'))]);
  expect(marker).toEqual(target);
});

test('the selected first LED is the only endpoint marker in Draw mode', async ({ page }) => {
  await gotoFreshLayout(page);
  await page.getByTestId('layout-primitive-picker').getByRole('button', { name: 'Create line' }).click();

  await expect(page.getByTestId('first-led-marker')).toBeVisible();
  await expect(page.locator('circle[fill="oklch(0.745 0.095 150)"]')).toHaveCount(0);
  await expect(page.locator('circle[stroke="oklch(0.800 0.130 72)"]')).toHaveCount(0);
});

test('Set first LED binds the 1 marker to the strip whose button was armed', async ({ page }) => {
  await gotoFreshLayout(page);
  const picker = page.getByTestId('layout-primitive-picker');
  await picker.getByRole('button', { name: 'Circle', exact: true }).click();
  await picker.getByRole('button', { name: 'Create circle' }).click();
  await page.getByTestId('layout-add-strip').click();
  await page.getByTestId('layout-add-strip-chooser').getByRole('button', { name: 'Circle', exact: true }).click();

  const strips = page.locator('[data-strip-id]');
  await expect(strips).toHaveCount(2);
  const firstStrip = strips.first();
  const secondStrip = strips.nth(1);

  // Adding a strip selects it, and the Selected strip panel follows the strip
  // you chose — so the second strip's panel is the one on screen.
  await expect(secondStrip.locator('.la-strip-row')).toHaveClass(/sel/);
  await expect(secondStrip.locator('.la-strip-detail')).toHaveCount(1);
  await expect(firstStrip.locator('.la-strip-detail')).toHaveCount(0);

  // This used to arm the FIRST strip while the second was selected, which only
  // worked because that strip's panel was left open behind the selection —
  // adding a strip moved the selection and left the previous panel on screen.
  // One panel, for the strip you chose, so reaching the first strip's controls
  // now means choosing it.
  await firstStrip.locator('.la-strip-row').click();
  await expect(firstStrip.locator('.la-strip-detail')).toHaveCount(1);
  await expect(secondStrip.locator('.la-strip-detail')).toHaveCount(0);

  await firstStrip.getByRole('button', { name: 'Set first LED' }).click();

  // What this test is really for: arming binds the 1 marker to the strip whose
  // button was pressed, and to no other.
  await expect(firstStrip.locator('.la-strip-row')).toHaveClass(/sel/);
  await expect(firstStrip.getByRole('button', { name: 'Cancel first LED selection' })).toBeVisible();
  await expect(secondStrip.getByRole('button', { name: 'Cancel first LED selection' })).toHaveCount(0);
});

test('Free draw keeps the existing manual path workflow', async ({ page }) => {
  await gotoFreshLayout(page);

  const picker = page.getByTestId('layout-primitive-picker');
  await picker.getByRole('button', { name: 'Free draw', exact: true }).click();
  await picker.getByRole('button', { name: 'Start drawing' }).click();

  await expect(page.locator('.la-draw-hint')).toContainText('Drawing mode');
  await expect(page.getByTitle('Draw a new LED strip path on the artwork.')).toHaveClass(/active/);
  await expect(page.locator('path[data-strip-path]')).toHaveCount(0);
});
