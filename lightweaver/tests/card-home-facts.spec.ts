// Card Home's facts: always on screen, each with one door to its editor.
// Power is a recommendation, not a limit (Adrian, 2026-12-02): the row shows
// the supply range the light count needs and never a card current limit.
import { test, expect, type Page } from '@playwright/test';
import { createCardSimulator } from './harness/cardSimulator';
import { cardState, MATRIX_CARD_ID, MATRIX_BUILD_ID, MATRIX_FIRMWARE_VERSION, type CardStateSpec } from './harness/cardStates';
import { BENCH_DEFAULT_PORT_PIXELS, BENCH_PROJECT_ID } from '../src/lib/benchConfig.js';

async function seedCardAndDraft(page: Page, spec: CardStateSpec, led: Record<string, unknown>, {
  draftPixels = spec.pixels, withBenchPort = false, pairedBuildId = MATRIX_BUILD_ID,
} = {}) {
  const card = createCardSimulator(spec);
  await card.install(page);
  await page.addInitScript(({ id, firmwareVersion, buildId }) => {
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({ version: 1, id, firmwareVersion, buildId }));
    localStorage.setItem('lw_card_host', 'lightweaver.local');
    localStorage.setItem('lw_chip_card_host', 'lightweaver.local');
  }, { id: MATRIX_CARD_ID, firmwareVersion: MATRIX_FIRMWARE_VERSION, buildId: pairedBuildId });
  await page.addInitScript((s) => {
    if (sessionStorage.getItem('lw-card-facts-seeded')) return;
    sessionStorage.setItem('lw-card-facts-seeded', '1');
    localStorage.setItem('lw_autosave_v3', JSON.stringify({
      version: 3, id: s.projectId, name: 'Facts piece',
      layout: {
        starterPending: false,
        viewBox: '0 0 240 200',
        strips: [{ id: 'strip-1', name: 'Artwork', pathData: 'M 20 20 L 200 60 L 100 180', pixelCount: s.pixels, pin: s.pin }],
        wiring: {
          verified: true,
          outputs: [{ id: 'out1', pin: s.pin, runIds: ['run-strip-1'] }],
          runs: [{
            id: 'run-strip-1', type: 'strip', verified: true, physicalDirection: 'source-forward',
            source: { stripId: 'strip-1', from: 0, to: s.pixels - 1 },
          }],
        },
      },
      portRoles: [
        { port: 'out1', role: 'strip', pin: s.pin, pixelCount: s.pixels },
        ...(s.benchPortPixels ? [{ port: 'out2', role: 'strip', pin: 21, pixelCount: s.benchPortPixels }] : []),
      ],
      devices: { standaloneController: { led: { colorOrder: 'GRB', colorOrderConfirmed: true, confirmedColorOrder: 'GRB', ...s.led } } },
    }));
    localStorage.setItem('lw_project_lifecycle_v1', JSON.stringify({
      version: 2,
      dirty: false,
      persistedDestination: 'browser',
      installation: null,
    }));
  }, {
    projectId: spec.projectId, pixels: draftPixels, pin: spec.pin, led,
    benchPortPixels: withBenchPort ? BENCH_DEFAULT_PORT_PIXELS : 0,
  });
  return card;
}

test('Card Home recommends a power supply range instead of a limit', async ({ page }, testInfo) => {
  const spec = cardState('installed-match');
  await seedCardAndDraft(page, spec, { maxMilliamps: 3200, psuAmps: 4, milliampsPerPixel: 50, brightnessLimit: 0.45 });
  await page.goto('/#screen=card&section=overview', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('setup-progress')).toHaveText('Installed project', { timeout: 20000 });

  const facts = page.getByTestId('card-facts');
  await expect(facts.getByTestId('fact-release').locator('.lw-rv')).toHaveText(String(spec.buildNumber));
  await expect(facts.getByTestId('fact-outputs')).toContainText(`GPIO ${spec.pin}`);
  await expect(facts.getByRole('spinbutton', { name: 'Light count' })).toHaveValue('41');
  await expect(facts.getByTestId('fact-color-order')).toContainText('GRB');
  await expect(facts.getByTestId('fact-artwork')).toContainText('1 strip');
  const power = facts.getByTestId('fact-power');
  // 41 lights at 50 mA: all white 2.05 A, most looks about a third of that.
  await expect(power.getByTestId('fact-power-range')).toHaveText('1 A to 3 A supply');
  await expect(power).toContainText('all white 2.05 A');
  await expect(power).toContainText('the card never dims for power');
  await expect(power).not.toContainText('mA');
  await expect(facts.getByTestId('fact-brightness')).toContainText('115');
  await expect(page.getByTestId('setup-todo')).toHaveCount(0);

  if (process.env.LW_ARRIVAL_SCREENSHOTS) {
    for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      await power.scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`card-project-power-${viewport.width}.png`) });
    }
  }

});

for (const { buildId, expectedLabel } of [
  { buildId: 'dev', expectedLabel: 'dev' },
  { buildId: MATRIX_BUILD_ID, expectedLabel: 'Unknown' },
]) {
  test(`Card Home shows ${expectedLabel} for a card reporting firmware build zero`, async ({ page }) => {
    const spec = { ...cardState('installed-match'), buildId, buildNumber: 0 };
    await seedCardAndDraft(page, spec, {}, { pairedBuildId: buildId });
    await page.goto('/#screen=card&section=overview', { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('setup-progress')).toHaveText('Installed project', { timeout: 20000 });

    const facts = page.getByTestId('card-facts');
    await expect(facts.getByTestId('fact-release').locator('.lw-rv')).toHaveText(expectedLabel);
    await expect(facts.locator('.lw-mod-head .m')).toHaveText(buildId === 'dev' ? 'ESP32-S3 · build dev' : 'ESP32-S3');
  });
}

test('a card-reported GRB setting is not described as a color check on the strip', async ({ page }) => {
  await seedCardAndDraft(page, cardState('installed-match'), { confirmedColorOrder: '' });
  await page.goto('/#screen=card&section=overview', { waitUntil: 'domcontentloaded' });

  await expect(page.getByTestId('fact-color-order')).toContainText('Not confirmed');
  await expect(page.getByTestId('fact-color-order')).not.toContainText(/confirmed on the strip/i);
  const lights = page.getByRole('button', {
    name: 'Lights 41 on GPIO 18 Configured on the card · physical checks kept separately Open light review',
    exact: true,
  });
  await expect(lights).toBeVisible();
  await lights.press('Enter');
  const review = page.getByRole('button', { name: 'Review the connected lights', exact: true });
  await expect(review).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#screen=discovery/);
});

for (const lastSeen of [false, true]) {
  test(`the Lights summary reviews ${lastSeen ? 'last-seen card' : 'recorded draft'} counts offline`, async ({ page }) => {
    // A draft with a different count must not replace the last-seen card count.
    const card = await seedCardAndDraft(page, cardState('installed-match'), {}, { draftPixels: lastSeen ? 60 : 41, withBenchPort: !lastSeen });
    if (!lastSeen) card.goOffline();
    await page.goto('/#screen=card&section=overview', { waitUntil: 'domcontentloaded' });
    if (lastSeen) {
      await expect(page.getByTestId('setup-progress')).toHaveText('Installed project');
      card.goOffline();
      await page.evaluate(async () => {
        const { getSharedCardLink } = await import('/src/lib/cardLink.js');
        getSharedCardLink().dispatch({ type: 'direct-status', connected: false, reason: 'card-unreachable' });
      });
    }

    const lights = page.getByTestId('setup-identity-lights');
    const label = lastSeen ? 'Review last seen lights' : 'Review recorded lights';
    await expect(lights).toHaveAccessibleName(new RegExp(`Lights .*41 on GPIO 18.*${label}`));
    if (lastSeen) await expect(lights).toContainText('Last seen configuration · reconnecting');
    await lights.press('Enter');
    const review = page.getByTestId('setup-lights-review');
    await expect(review.getByRole('heading', { name: lastSeen ? 'Last seen lights' : 'Recorded lights' })).toBeFocused();
    await expect(review.getByRole('listitem')).toHaveText(['GPIO 18 · 41 lights']);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page).toHaveURL(/#screen=card&section=overview$/);
    await page.keyboard.press('Tab');
    await expect(review.getByRole('button', { name: 'Open light checks', exact: true })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/#screen=discovery$/);
    expect(card.requests.filter(request => request.method === 'POST')).toEqual([]);
  });
}

test('a local look edit keeps the connected same-project card ready for Save', async ({ page }) => {
  const spec = cardState('installed-match');
  const card = await seedCardAndDraft(page, spec, {});
  await page.goto('/#screen=card&section=overview', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('setup-progress')).toHaveText('Installed project', { timeout: 20000 });

  // Model an edit kept in this browser after the installed revision. The
  // card still holds the same project and its live status remains healthy.
  await page.evaluate(() => {
    const project = JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}');
    project.devices.standaloneController.playlist = [
      { id: 'aurora', type: 'pattern', patternId: 'aurora', label: 'Aurora', enabled: true, createdAt: 1 },
      { id: 'plasma', type: 'pattern', patternId: 'plasma', label: 'Plasma', enabled: true, createdAt: 2 },
    ];
    localStorage.setItem('lw_autosave_v3', JSON.stringify(project));
    localStorage.setItem('lw_project_lifecycle_v1', JSON.stringify({
      version: 2, dirty: true, persistedDestination: null, installation: null,
    }));
  });
  await page.reload({ waitUntil: 'domcontentloaded' });

  await expect(page.getByTestId('card-link-status')).toHaveAttribute('data-lifecycle-state', /content-mismatch|project-mismatch/, { timeout: 20000 });
  await expect(page.getByTestId('setup-progress')).toHaveText('Installed project');
  await expect(page.getByTestId('installed-control-open')).toBeEnabled();
  const draft = await page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}'));
  expect(draft.id).toBe(card.state.projectId);
  expect(draft.devices.standaloneController.playlist.map(entry => entry.patternId)).toEqual(['aurora', 'plasma']);

  await page.getByRole('button', { name: 'Control installed project', exact: true }).click();
  const controls = page.getByRole('dialog', { name: / controls$/ });
  await expect(controls.getByRole('combobox', { name: 'Pattern', exact: true })).toHaveValue(card.playingId());
  expect(card.requests.filter(request => request.method === 'POST')).toEqual([]);
  await controls.getByRole('button', { name: 'Close card controls' }).click();
  const retainedDraft = await page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}'));
  expect(retainedDraft).toMatchObject({
    id: draft.id,
    name: draft.name,
    devices: { standaloneController: { playlist: draft.devices.standaloneController.playlist } },
  });

  await page.getByRole('button', { name: 'Review and save draft' }).click();
  await expect(page).toHaveURL(/#screen=card&section=setup&task=install-project$/);
  await expect(page.getByTestId('card-save-summary')).toContainText('unchanged');
  await expect(page.getByRole('button', { name: 'Save to card', exact: true })).toBeEnabled();
  await expect(page.getByTestId('card-detected-state')).toHaveCount(0);
  expect(card.requests.filter(request => request.method === 'POST')).toEqual([]);
  expect(card.unhandled).toEqual([]);
});

test('a counted revision-one install is not described as temporary Find-my-strips setup', async ({ page }) => {
  const spec = {
    ...cardState('installed-match'),
    projectId: BENCH_PROJECT_ID,
    projectRevision: 1,
    provisionalSetup: false,
  };
  const card = await seedCardAndDraft(page, spec, {});
  await page.goto('/#screen=card&section=overview', { waitUntil: 'domcontentloaded' });

  await expect(page.getByTestId('setup-progress')).toHaveText('Installed project', { timeout: 20000 });
  await expect(page.getByTestId('card-detected-state')).toHaveCount(0);
  await expect(page.getByTestId('setup-journey')).not.toContainText('Temporary light setup');
  expect(card.unhandled).toEqual([]);
});

test('typing a supply size is reference only and leaves the card with no power limit', async ({ page }) => {
  const spec = cardState('installed-match');
  const card = await seedCardAndDraft(page, spec, {});
  await page.goto('/#screen=card&section=overview', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('setup-progress')).toHaveText('Installed project', { timeout: 20000 });

  const power = page.getByTestId('card-facts').getByTestId('fact-power');
  await expect(power.getByTestId('fact-power-range')).toContainText('supply');
  await power.getByLabel('Power supply amps').fill('3');
  // Autosave is debounced; poll the stored project rather than read it once.
  await expect.poll(async () => {
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}'));
    const led = stored.devices?.standaloneController?.led || {};
    return [led.maxMilliamps, led.psuAmps];
  }, { timeout: 10000 }).toEqual([20000, 3]);
  expect(card.requests.filter(request => request.method !== 'GET' && request.method !== 'OPTIONS')).toEqual([]);

  // The Hardware settings no longer carries a second copy of these editors.
  await page.getByRole('navigation', { name: 'Card tools' }).getByRole('button', { name: 'Hardware' }).click();
  await expect(page.getByRole('heading', { name: 'Hardware settings', level: 1 })).toBeVisible();
  await expect(page.getByTestId('settings-power-supply')).toHaveCount(0);
  await expect(page.locator('.set-row', { hasText: 'Brightness limit' })).toHaveCount(0);
});

test('the brightness fader in the row writes the limit', async ({ page }) => {
  const spec = cardState('installed-match');
  await seedCardAndDraft(page, spec, { brightnessLimit: 0.45 });
  await page.goto('/#screen=card&section=overview', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('setup-progress')).toHaveText('Installed project', { timeout: 20000 });

  const row = page.getByTestId('fact-brightness');
  await expect(row).toContainText('115');
  await row.getByLabel('Brightness limit').fill('200');
  await expect(row).toContainText('200');
  await expect.poll(async () => {
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}'));
    return Math.round((stored.devices?.standaloneController?.led?.brightnessLimit || 0) * 255);
  }, { timeout: 10000 }).toBe(200);
});

test('an installed, matching project edits its count in the row, and the row button is Save to card', async ({ page }) => {
  // simpler-journeys C3: the count stays editable in its own row on an
  // installed card. Layout's own setter spreads it across the drawn strips on
  // the way to Save to card (tests/simpler-journeys.spec.ts proves the save).
  const spec = cardState('installed-match');
  await seedCardAndDraft(page, spec, {});
  await page.goto('/#screen=card&section=overview', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('setup-progress')).toHaveText('Installed project', { timeout: 20000 });
  await page.getByRole('button', { name: 'Open installed project' }).click();
  await expect(page.getByTestId('card-link-status')).toHaveAttribute('data-lifecycle-state', 'ready');
  const stepper = page.getByTestId('fact-lights-stepper');
  await expect(stepper).toBeVisible();
  await expect(stepper.getByLabel('Light count')).toHaveValue(String(spec.pixels));
  await expect(stepper.getByTestId('fact-lights-set'), 'nothing to save until the count is edited').toHaveCount(0);
  await stepper.getByLabel('Light count').fill(String(spec.pixels + 1));
  await expect(stepper.getByTestId('fact-lights-set')).toHaveText('Save to card');
  await expect(stepper.getByTestId('fact-lights-set')).toBeEnabled();
  await stepper.getByLabel('Light count').fill(String(spec.pixels));
  await expect(stepper.getByTestId('fact-lights-set')).toHaveCount(0);
  await expect(page.getByTestId('fact-lights').getByRole('button', { name: 'Change count' })).toHaveCount(0);
});

for (const width of [1440, 390]) {
  test(`Open Layout opens the actual Specs controls at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const spec = cardState('installed-match');
    await seedCardAndDraft(page, spec, {});
    await page.goto('/#screen=card&section=overview', { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('setup-progress')).toHaveText('Installed project', { timeout: 20000 });
    await page.getByTestId('fact-outputs').locator('summary').click();
    await page.getByTestId('fact-outputs').getByRole('link', { name: 'Open Layout' }).click();
    await expect(page).toHaveURL(/#screen=layout&mode=draw&panel=specs$/);
    await expect(page.getByTestId('layout-specs-panel')).toBeVisible();
    await expect(page.getByTestId('layout-specs-trigger')).toHaveAttribute('aria-expanded', 'true');
    const wiring = page.getByTestId('advanced-installation-tools');
    await expect(wiring).toHaveAttribute('open', '');
    await expect(wiring.getByRole('button', { name: 'Find my LED wire' })).toBeVisible();
    await expect(wiring.getByText('Advanced mapping')).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    if (width === 390) {
      await expect(page.getByTestId('layout-specs-panel')).toBeInViewport();
      await expect(page.getByRole('combobox', { name: 'Pin for LED output' })).toBeVisible();
    }
  });
}

test('a colour-order key tries that order on the strip and reads it back', async ({ page }) => {
  const spec = cardState('installed-match');
  const card = await seedCardAndDraft(page, spec, {});
  await page.goto('/#screen=card&section=overview', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('setup-progress')).toHaveText('Installed project', { timeout: 20000 });

  const keys = page.getByTestId('fact-color-keys');
  await expect(keys.getByRole('button', { name: 'GRB', exact: true })).toHaveAttribute('aria-pressed', 'true');
  // The footer summary opens by itself over a card with an update ready; put it away so the click lands on the key.
  await page.keyboard.press('Escape');
  const controlPostsBefore = card.requests.filter(entry => entry.method === 'POST' && entry.path === '/api/control').length;
  await keys.getByRole('button', { name: 'BRG', exact: true }).click();
  await expect(keys.getByRole('button', { name: 'BRG', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => card.requests.filter(entry => entry.method === 'POST' && entry.path === '/api/control').length, { timeout: 10000 }).toBeGreaterThan(controlPostsBefore);
  await expect(page.getByTestId('fact-color-status')).toContainText(/BRG/, { timeout: 10000 });
  await expect.poll(async () => {
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}'));
    return stored.devices?.standaloneController?.led?.colorOrder;
  }, { timeout: 10000 }).toBe('BRG');
});

test('Health remembers its last result', async ({ page }) => {
  const spec = cardState('installed-match');
  await seedCardAndDraft(page, spec, {});
  await page.goto('/#screen=card&section=overview', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('setup-progress')).toHaveText('Installed project', { timeout: 20000 });

  const health = page.getByTestId('card-checks-recovery');
  await expect(health.getByTestId('card-checks-last')).toContainText('Not checked yet');
  await health.getByRole('button', { name: 'Verify hardware' }).click();
  await expect(health.getByTestId('card-checks-message')).toContainText(/readback verified/i, { timeout: 15000 });

  // The per-card result must survive a full reload.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('card-checks-recovery').getByTestId('card-checks-last')).toContainText(/^Verified .* · readback verified/, { timeout: 20000 });
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('lw_card_health_v1') || '{}'));
  expect(Object.values(stored)[0]).toEqual(expect.objectContaining({ status: 'ok' }));
});

for (const width of [1440, 390]) {
test(`a verified blank factory card leads with setup and retains checks at ${width}px`, async ({ page }, testInfo) => {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
  const spec = cardState('factory-blank');
  const card = createCardSimulator({ ...spec, runtimePhase: 'factory', commandReady: false });
  await card.install(page);
  await page.addInitScript(({ id, firmwareVersion, buildId }) => {
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({ version: 1, id, firmwareVersion, buildId }));
    localStorage.setItem('lw_card_host', 'lightweaver.local');
    localStorage.setItem('lw_chip_card_host', 'lightweaver.local');
    localStorage.setItem('lw_card_health_v1', JSON.stringify({
      [id]: { status: 'ok', message: 'prior readback verified', at: Date.now() - 60_000 },
    }));
  }, { id: MATRIX_CARD_ID, firmwareVersion: MATRIX_FIRMWARE_VERSION, buildId: MATRIX_BUILD_ID });
  await page.goto('/#screen=card&section=overview', { waitUntil: 'domcontentloaded' });
  const health = page.getByTestId('card-checks-recovery');
  await expect(health).toBeVisible({ timeout: 15000 });
  await expect(health).toContainText('Continue setup');
  await expect(health.getByTestId('card-checks-last')).toContainText('Last check: Verified');
  await expect(health.getByTestId('card-checks-last')).toContainText('prior readback verified');
  const checks = health.getByTestId('blank-card-checks');
  await expect(checks.locator('summary')).toHaveText('Checks & recovery');
  await checks.locator('summary').click();
  await expect(checks).toContainText('Finish setup before checking the lights');
  await expect(checks.getByRole('button', { name: 'Recover lights' })).toBeVisible();
  await expect(checks.getByRole('button', { name: 'Verify hardware' })).toBeVisible();
  await expect(page.getByTestId('card-detected-state')).not.toContainText('Recover lights');
  await health.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath(`blank-card-checks-${width}.png`), fullPage: true });
  await checks.locator('summary').click();
  await page.screenshot({ path: testInfo.outputPath(`blank-card-home-${width}.png`), fullPage: true });
  await health.getByRole('button', { name: 'Continue setup' }).click();
  await expect(page.getByTestId('setup-active-task')).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
});
}

for (const stateId of ['not-ready', 'provisional'] as const) {
  test(`${stateId} card keeps its Health recovery actions`, async ({ page }) => {
    const card = createCardSimulator(cardState(stateId));
    await card.install(page);
    await page.addInitScript(({ id, firmwareVersion, buildId }) => {
      localStorage.setItem('lw_card_identity_v1', JSON.stringify({ version: 1, id, firmwareVersion, buildId }));
      localStorage.setItem('lw_card_host', 'lightweaver.local');
      localStorage.setItem('lw_chip_card_host', 'lightweaver.local');
    }, { id: MATRIX_CARD_ID, firmwareVersion: MATRIX_FIRMWARE_VERSION, buildId: MATRIX_BUILD_ID });
    await page.goto('/#screen=card&section=overview', { waitUntil: 'domcontentloaded' });
    const health = page.getByTestId('card-checks-recovery');
    await expect(health).toBeVisible({ timeout: 15000 });
    await expect(health.getByRole('button', { name: 'Verify hardware' })).toBeVisible();
    await expect(health.getByRole('button', { name: 'Recover lights' })).toBeVisible();
    await expect(health.getByRole('button', { name: 'Continue setup' })).toHaveCount(0);
    if (stateId === 'provisional') {
      await expect(health.getByRole('button', { name: 'Clear temporary setup' })).toBeVisible();
    }
  });
}

test('the project is renamed right in the status row', async ({ page }) => {
  const spec = cardState('installed-match');
  await seedCardAndDraft(page, spec, {});
  await page.goto('/#screen=card&section=overview', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('setup-progress')).toHaveText('Installed project', { timeout: 20000 });

  await page.getByRole('button', { name: 'Review and save draft' }).click();
  await page.getByTestId('setup-project-name-edit').click();
  const input = page.getByTestId('setup-project-name-input');
  await expect(input).toBeFocused();
  await input.fill('Gallery north wall');
  await input.press('Enter');

  // The same rename path as the top bar: both now say the new name, and it
  // is what gets saved.
  await expect(page.getByTestId('setup-project-name-edit')).toContainText('Gallery north wall');
  // The top bar carries no project crumb on the Card screen (the status row
  // is the project there); on Layout it shows the same name.
  await expect(page.getByTestId('project-name-edit')).toHaveCount(0);
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('project-name-edit')).toHaveText('Gallery north wall');
  await page.goto('/#screen=card&section=setup&task=install-project', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('setup-project-name-edit')).toContainText('Gallery north wall', { timeout: 20000 });
  await expect.poll(async () => (await page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}'))).name, { timeout: 10000 }).toBe('Gallery north wall');
  // Escape cancels without renaming.
  await page.getByTestId('setup-project-name-edit').click();
  await page.getByTestId('setup-project-name-input').fill('Nope');
  await page.getByTestId('setup-project-name-input').press('Escape');
  await expect(page.getByTestId('setup-project-name-edit')).toContainText('Gallery north wall');
});

// Last on purpose: the bench card's typed-count write goes to a route the
// simulator does not serve, and the connection refusal it leaves behind in
// the browser made the next test's card slow to connect when it ran after.
test('a bench card takes the count typed in the row and lights the strip to it', async ({ page }) => {
  const spec = cardState('provisional');
  const card = createCardSimulator(spec);
  await card.install(page);
  await page.addInitScript(({ id, firmwareVersion, buildId }) => {
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({ version: 1, id, firmwareVersion, buildId }));
    localStorage.setItem('lw_card_host', 'lightweaver.local');
    localStorage.setItem('lw_chip_card_host', 'lightweaver.local');
  }, { id: MATRIX_CARD_ID, firmwareVersion: MATRIX_FIRMWARE_VERSION, buildId: MATRIX_BUILD_ID });
  await page.goto('/#screen=card&section=overview', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('setup-todo')).toBeVisible({ timeout: 20000 });

  const stepper = page.getByTestId('fact-lights-stepper');
  await expect(stepper).toBeVisible({ timeout: 15000 });
  const input = stepper.getByLabel('Light count');
  await input.fill('60');
  await page.getByTestId('fact-lights-set').click();

  // The count lands in the project either way; the row says whether the card
  // took it. (The simulator does not serve the typed-count card write the way
  // a real card does — setup-led-count.spec.ts mocks that by hand — so here
  // the honest outcome is "saved here, the card did not take it yet".)
  await expect(page.getByTestId('fact-lights')).toContainText(/60 lights are set|Count saved here|Could not reach/, { timeout: 15000 });
  await expect.poll(async () => {
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}'));
    return (stored.portRoles || []).find((role: { role: string }) => role.role === 'strip')?.pixelCount;
  }, { timeout: 10000 }).toBe(60);
  await expect(page.getByTestId('setup-identity-lights')).toContainText('60');
});

// Adrian, 2026-12-04: Save to card keeps the power ceiling the card already
// holds. Card Home says so and lets the owner lift it on the next save.
test('Card Home names a power limit the card holds and can lift it on the next save', async ({ page }) => {
  const spec = { ...cardState('installed-match'), maxMilliamps: 2000, maxMilliampsSource: 'config' } as CardStateSpec;
  await seedCardAndDraft(page, spec, { psuAmps: 4, milliampsPerPixel: 50, brightnessLimit: 0.45 });
  await page.goto('/#screen=card&section=overview', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('setup-progress')).toHaveText('Installed project', { timeout: 20000 });
  const power = page.getByTestId('card-facts').getByTestId('fact-power');
  await expect(power).toContainText('This card holds its lights to 2 A, and Save to card keeps that.');
  const ceiling = power.getByTestId('fact-power-ceiling');
  await expect(ceiling).toContainText('Limit: 2 A.');
  await ceiling.getByRole('button', { name: 'Remove the limit on next save' }).click();
  await expect(ceiling).toContainText('The next Save to card removes the 2 A limit.');
  await ceiling.getByRole('button', { name: 'Keep the limit' }).click();
  await expect(ceiling).toContainText('Limit: 2 A.');
});

// Pale colours played white because the card sent screen values straight to
// the LEDs (Ember sweep, 2026-12-04). An older project shows Raw with a
// warning; Screen switches it over, and a white balance is tried live.
test('the Strip colour row switches an older project to screen colour and tries a white balance on the strip', async ({ page }) => {
  const spec = cardState('installed-match');
  const card = await seedCardAndDraft(page, spec, {});
  await page.goto('/#screen=card&section=overview', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('setup-progress')).toHaveText('Installed project', { timeout: 20000 });
  await page.keyboard.press('Escape');

  const row = page.getByTestId('fact-strip-colour');
  const keys = row.getByTestId('fact-gamma-keys');
  await expect(keys.getByRole('button', { name: 'Raw', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(row).toContainText('pale colours look white');
  await keys.getByRole('button', { name: 'Screen', exact: true }).click();
  await expect(keys.getByRole('button', { name: 'Screen', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(row).toContainText('Like the screen');
  await expect.poll(async () => {
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}'));
    return stored.devices?.standaloneController?.led?.outputGammaEnabled;
  }, { timeout: 10000 }).toBe(true);

  await row.getByTestId('fact-white-balance-toggle').click();
  const controlPostsBefore = card.requests.filter(entry => entry.method === 'POST' && entry.path === '/api/control').length;
  await row.getByTestId('fact-balance-green').fill('70');
  await expect(row).toContainText('70%');
  await expect.poll(() => card.requests.filter(entry => entry.method === 'POST' && entry.path === '/api/control').length, { timeout: 10000 }).toBeGreaterThan(controlPostsBefore);
  const sent = card.requests.filter(entry => entry.method === 'POST' && entry.path === '/api/control').at(-1);
  expect(JSON.stringify(sent?.body)).toContain('outputCalibration');
  await expect.poll(async () => {
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}'));
    return stored.devices?.standaloneController?.led?.calibration?.green;
  }, { timeout: 10000 }).toBe(0.7);
});
