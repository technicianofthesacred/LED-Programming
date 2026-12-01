// A Layout arrangement, saved to a card: the wall plays what Layout shows.
//
// tests/layout-layers-panel.spec.ts proves the Layers panel and the Studio
// preview; src/lib/cardArrangement.test.js proves the zones Studio builds; the
// firmware host tests (firmware/lightweaver-controller/tests/zone-symmetry.*)
// prove the card copies a source-only line. This spec joins them through the
// owner's Save to card: four strips on two GPIOs, a "Left" layer with a "Tip"
// sublayer that plays its own pattern, and a "Right" layer that mirrors Left.
// Left is drawn by two card parts, so Right reads a source-only line, which
// needs firmware that reports capabilities.layerArrangements.
//
// The card is the practice card (docs/practice-card.md), blank. Fast by
// default; LW_PRACTICE_TIMING=real runs the same journey with the measured
// 14.2 s restart after the save. As in symmetry-sides-card-save.spec.ts, the
// capabilities the practice card does not model are added to its replies as
// the page receives them; everything else is the practice card's own answer.
import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { createPracticeCard, defaultTimingName } from './harness/practiceTiming.js';
import { cardState } from './harness/cardStates';
import { answerFirstInstallCheck } from './ux/drivers';

const REAL = defaultTimingName() === 'real';
const RESTART_AFTER_SAVE_MS = REAL ? 14200 : 600;
const SETTLE_MS = REAL ? 150000 : 45000;
const CARD_STORAGE_BYTES = 3968;
const LEDS_PER_STRIP = 12;

test.describe.configure({ timeout: REAL ? 420000 : 180000 });

type StripDef = { name: string; d: string };


const saved = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null'));
const lifecycle = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem('lw_project_lifecycle_v1') || 'null'));

async function linkConnected(page: Page) {
  return page.evaluate(async () => {
    const { getSharedCardLink } = await import('/src/lib/cardLink.js');
    return /^connected-/.test(String(getSharedCardLink().getState()?.state || ''));
  });
}

async function cardReports(page: Page, capabilities: Record<string, number>) {
  await page.addInitScript((extra: Record<string, number>) => {
    const cardFetch = window.fetch.bind(window);
    window.fetch = async (input: any, init?: any) => {
      const response = await cardFetch(input, init);
      const url = String(typeof input === 'string' ? input : input?.url || '');
      if (!/\/api\/(status|firmware-info)(\?|$)/.test(url) || !response.ok) return response;
      try {
        const body = await response.clone().json();
        const capabilities = { ...(body.capabilities || {}), ...extra };
        for (const [key, value] of Object.entries(extra)) if (!value) delete capabilities[key];
        return new Response(JSON.stringify({ ...body, capabilities }), { status: response.status, headers: response.headers });
      } catch {
        return response;
      }
    };
  }, capabilities);
}

// Same seeding as layout-symmetry-by-eye.spec.ts: build through the real UI so
// the wiring and patch board are genuine, then redraw each strip's path.
async function seedPiece(page: Page, defs: StripDef[]) {
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await page.getByTestId('layout-primitive-picker').getByRole('button', { name: 'Create line' }).click();
  await expect(page.locator('.la-strip-row')).toHaveCount(1);
  const count = page.locator('.la-strip-detail .la-row-count input').first();
  await count.fill(String(LEDS_PER_STRIP));
  await count.blur();
  for (let index = 1; index < defs.length; index += 1) {
    await page.locator('.la-strip-item.is-editing .la-strip-menu > summary').click();
    await page.locator('.la-strip-item.is-editing .la-strip-menu-popover').getByRole('button', { name: 'Duplicate strip' }).click();
    await expect(page.locator('.la-strip-row')).toHaveCount(index + 1);
  }
  await expect.poll(async () => (await saved(page))?.layout?.strips?.length).toBe(defs.length);
  await expect.poll(async () => (await saved(page))?.layout?.wiring?.runs?.length).toBe(defs.length);
  await page.evaluate((stripDefs: StripDef[]) => {
    const project = JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null');
    project.layout.strips = project.layout.strips.map((strip: any, index: number) => {
      const def = stripDefs[index];
      const { pixels, ...rest } = strip;
      return { ...rest, name: def.name, pathData: def.d, x: 0, y: 0, reversed: false, sourceLayerId: null, sourcePathId: null };
    });
    // The two-sides offer is another test's subject; here it would cover the card under test.
    project.layout.symmetryOfferDismissed = true;
    localStorage.setItem('lw_autosave_v3', JSON.stringify(project));
  }, defs);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('.la-strip-row')).toHaveCount(defs.length);
  const ids: string[] = await page.evaluate(() => (JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null')?.layout?.strips || [])
    .map((strip: any) => strip.id));
  return Object.fromEntries(defs.map((def, index) => [def.name, ids[index]]));
}

const WINGS: StripDef[] = [
  { name: 'Left inner', d: 'M 100 200 L 200 200' },
  { name: 'Left tip', d: 'M 200 200 L 260 150' },
  { name: 'Right inner', d: 'M 500 200 L 400 200' },
  { name: 'Right tip', d: 'M 400 200 L 340 150' },
];

// The Layers record as the Layout panel stores it (record version 3).
function wingsArrangement(ids: Record<string, string>) {
  return {
    version: 3,
    activeId: 'g1',
    swatches: {},
    groupings: [{
      id: 'g1', name: 'Wings', seeded: true, stripLooks: {},
      layers: [
        { id: 'l1', name: 'Left', mirrorOf: null, look: null, children: [
          { stripId: ids['Left inner'] },
          { id: 'l2', name: 'Tip', mirrorOf: null, look: { swatchId: 'fire' }, children: [{ stripId: ids['Left tip'] }] },
        ] },
        { id: 'l3', name: 'Right', mirrorOf: 'l1', look: null, children: [
          { stripId: ids['Right inner'] }, { stripId: ids['Right tip'] },
        ] },
      ],
    }],
  };
}

// A second arrangement: one line through all four strips, nothing mirrored.
function secondArrangement(ids: Record<string, string>) {
  return {
    id: 'g2', name: 'One line', seeded: false, stripLooks: {},
    layers: [{ id: 'm1', name: 'Line', mirrorOf: null, look: null, children: Object.values(ids).map(stripId => ({ stripId })) }],
  };
}

async function blankCardAndWings(page: Page, capabilities: Record<string, number>, options: { twoArrangements?: boolean } = {}) {
  const { card, profile } = createPracticeCard({ ...cardState('factory-blank'), lookZoneSets: Boolean(capabilities.lookZoneSets), frameReadback: Boolean(capabilities.frameReadback) }, {
    restartAfterSaveMs: RESTART_AFTER_SAVE_MS,
    seed: 11,
  });
  card.state.explicitOutputs = [];
  await card.install(page);
  await cardReports(page, capabilities);
  await page.addInitScript(({ id, firmwareVersion, buildId }) => {
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({ version: 1, id, firmwareVersion, buildId }));
    localStorage.setItem('lw_card_host', 'lightweaver.local');
    localStorage.setItem('lw_chip_card_host', 'lightweaver.local');
  }, { id: card.state.cardId, firmwareVersion: card.state.firmwareVersion, buildId: card.state.buildId });

  const ids = await seedPiece(page, WINGS);
  // Right wing on a second GPIO, so Right's line and its source are on different pins.
  await page.evaluate(({ arrangement, second, rightIds }: { arrangement: any; second: any; rightIds: string[] }) => {
    const project = JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null');
    const moved = new Set(project.layout.wiring.runs.filter((run: any) => rightIds.includes(run.source?.stripId)).map((run: any) => run.id));
    const first = project.layout.wiring.outputs[0];
    project.layout.wiring.outputs = [
      { ...first, runIds: first.runIds.filter((id: string) => !moved.has(id)) },
      { id: 'out2', name: 'Output 2', pin: 18, runIds: first.runIds.filter((id: string) => moved.has(id)) },
    ];
    project.layout.groupings = arrangement;
    if (second) {
      // A playlist that plays Wings on one entry and a single line on the next.
      project.layout.groupings.groupings.push(second);
      const entry = (id: string, patternId: string, groupingId: string) => ({ id, type: 'pattern', patternId, label: id, enabled: true, dwellSeconds: 30, createdAt: 0, groupingId });
      project.devices.standaloneController.playlist = [entry('ocean', 'ocean', 'g1'), entry('fire', 'fire', 'g2')];
    }
    localStorage.setItem('lw_autosave_v3', JSON.stringify(project));
  }, { arrangement: wingsArrangement(ids), second: options.twoArrangements ? secondArrangement(ids) : null, rightIds: [ids['Right inner'], ids['Right tip']] });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('.la-strip-row')).toHaveCount(WINGS.length);
  await expect.poll(async () => (await saved(page))?.layout?.groupings?.groupings?.[0]?.layers?.length).toBe(2);
  await expect.poll(async () => (await saved(page))?.layout?.wiring?.outputs?.length).toBe(2);
  await expect.poll(() => linkConnected(page), { timeout: SETTLE_MS, message: 'the practice card must be connected before the save' }).toBe(true);
  return { card, profile, ids };
}

const configPosts = (card: { requests: { method: string; path: string; body: unknown }[] }) =>
  card.requests.filter(entry => entry.method === 'POST' && entry.path === '/api/config');
const writes = (card: { requests: { method: string; path: string }[] }) =>
  card.requests.filter(entry => entry.method === 'POST').map(entry => entry.path);

async function saveFromLayout(page: Page) {
  await page.getByTestId('layout-check-and-install').click();
  await expect(page).toHaveURL(/#screen=card&section=setup&task=install-project/);
  const blankSave = page.getByTestId('blank-card-save');
  await expect(blankSave).toBeVisible({ timeout: SETTLE_MS });
  await blankSave.click();
  return blankSave;
}

test('an arrangement saves to a blank card as layer lines and a mirror, and stays the card\'s project after a reload', async ({ page }) => {
  const { card, profile } = await blankCardAndWings(page, { symmetrySides: 1, layerArrangements: 1 });
  const project = await saved(page);
  expect(configPosts(card), 'nothing is written before the owner saves').toHaveLength(0);
  const pressedAt = Date.now();
  await saveFromLayout(page);
  await answerFirstInstallCheck(page, { timeout: SETTLE_MS });
  await expect(page, 'a verified save hands off to Patterns').toHaveURL(/#screen=pattern$/, { timeout: SETTLE_MS });
  await expect(page.getByText('Installed on card', { exact: true })).toBeVisible({ timeout: SETTLE_MS });
  await expect(page.getByRole('alert')).toHaveCount(0);
  console.log(`[layout-arrangement-card-save] ${profile}: confirmed ${Date.now() - pressedAt} ms after the press`);

  const posts = configPosts(card);
  expect(posts, 'one press, one write').toHaveLength(1);
  const config = posts[0].body as Record<string, any>;
  const bytes = Buffer.byteLength(JSON.stringify(config));
  console.log(`[layout-arrangement-card-save] ${profile}: config payload ${bytes} bytes of ${CARD_STORAGE_BYTES}`);
  expect(bytes).toBeLessThan(CARD_STORAGE_BYTES);
  expect(config.led.outputs.map((output: any) => output.pixels)).toEqual([2 * LEDS_PER_STRIP, 2 * LEDS_PER_STRIP]);

  const zones = config.zones as Record<string, any>[];
  const byLabel = (label: string) => zones.find(zone => zone.label === label);
  const left = byLabel('Left');
  const tip = byLabel('Tip');
  const right = byLabel('Right');
  expect(left.ranges, 'Left plays the inner strip; its tip is the sublayer').toEqual([{ start: 0, count: LEDS_PER_STRIP }]);
  expect(tip.ranges).toEqual([{ start: LEDS_PER_STRIP, count: LEDS_PER_STRIP }]);
  expect(tip.patternId).not.toBe(left.patternId);
  expect(right.ranges, 'Right is one line across both of its strips, on the second GPIO').toEqual([{ start: 2 * LEDS_PER_STRIP, count: 2 * LEDS_PER_STRIP }]);
  const line = zones.find(zone => zone.id === right.mirrorOf);
  expect(line.sourceOnly, 'Right reads all of Left, drawn by two parts').toBe(true);
  expect(line.ranges).toEqual([{ start: 0, count: 2 * LEDS_PER_STRIP }]);
  expect(zones.indexOf(line)).toBeGreaterThan(zones.indexOf(right));

  expect(card.state.projectId).toBe(project.id);
  expect(card.state.pixels).toBe(4 * LEDS_PER_STRIP);
  const installation = (await lifecycle(page))?.installation;
  expect(installation?.projectFingerprint).toBe(card.state.projectFingerprint);
  expect(installation?.projectFingerprint).toBe(config.projectFingerprint);

  // Reload Studio and reconnect: the card's project is still the open one, so
  // every path that rebuilds the config builds the same arrangement.
  // A live-preview stop (POST /api/control cancelStream) is not a write to the
  // project; nothing that changes what the card holds may be sent.
  const projectWrites = () => writes(card).filter(path => path !== '/api/control');
  const writesBeforeReload = projectWrites().length;
  await page.goto('/#screen=card', { waitUntil: 'domcontentloaded' });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect.poll(() => linkConnected(page), { timeout: SETTLE_MS }).toBe(true);
  await expect(page.getByTestId('setup-identity-installed')).toHaveText('Installed project', { timeout: SETTLE_MS });
  await expect(page.getByText('Your draft matches the installed project.', { exact: false })).toBeVisible();
  await expect(page.getByText(/differs/i)).toHaveCount(0);
  expect(projectWrites().length, 'reloading and reconnecting writes nothing to the card').toBe(writesBeforeReload);
  expect(card.unhandled, 'the journey asked the practice card nothing it does not model').toEqual([]);
});

test('a card that cannot play the arrangement is refused, and nothing is written to it', async ({ page }) => {
  const { card } = await blankCardAndWings(page, { symmetrySides: 1, layerArrangements: 0 });
  const blankSave = await saveFromLayout(page);
  const status = page.getByTestId('blank-card-save-status');
  await expect(status).toContainText('Update this card to play this arrangement', { timeout: SETTLE_MS });
  await expect(status).toHaveAttribute('role', 'alert');
  await expect(blankSave).toHaveText('Try saving again');
  expect(writes(card), 'the refusal comes before any write').toEqual([]);
  expect(card.state.projectId).toBe('');
  expect((await lifecycle(page))?.installation ?? null).toBeNull();
});

test('a playlist over two arrangements saves zone sets, and an older card is not sent them', async ({ page }) => {
  const { card } = await blankCardAndWings(page, { symmetrySides: 1, layerArrangements: 1, lookZoneSets: 1, frameReadback: 1 }, { twoArrangements: true });
  await saveFromLayout(page);
  await answerFirstInstallCheck(page, { timeout: SETTLE_MS });
  await expect(page.getByText('Installed on card', { exact: true })).toBeVisible({ timeout: SETTLE_MS });
  const posts = configPosts(card);
  expect(posts, 'one press, one write').toHaveLength(1);
  const config = posts[0].body as Record<string, any>;
  expect(Buffer.byteLength(JSON.stringify(config))).toBeLessThan(CARD_STORAGE_BYTES);
  // Set 0 is the first entry's arrangement (Wings, with its mirror).
  expect(config.zones.some((zone: any) => zone.mirrorOf)).toBe(true);
  expect(config.zoneSets, 'the second arrangement is the card\'s zone set 1').toHaveLength(1);
  const line = config.zoneSets[0].find((zone: any) => zone.label === 'Line');
  expect(line.r.length, 'a line through four strips on two outputs is at most two runs').toBeLessThanOrEqual(4);
  expect(config.zoneSets[0].every((zone: any) => !('ranges' in zone) && Array.isArray(zone.r))).toBe(true);
  const zoneSetOf = (id: string) => config.looks.find((look: any) => look.id === id)?.zoneSet ?? 0;
  expect([zoneSetOf('ocean'), zoneSetOf('fire')], 'each entry plays on its own arrangement').toEqual([0, 1]);
  expect((card.state as any).installedZoneSets, 'the practice card validated and kept the sets').toHaveLength(1);
  expect(card.unhandled).toEqual([]);
});

test('the same playlist on a card without zone sets is built the old way, with no sets', async ({ page }) => {
  const { card } = await blankCardAndWings(page, { symmetrySides: 1, layerArrangements: 1, lookZoneSets: 0 }, { twoArrangements: true });
  await saveFromLayout(page);
  await answerFirstInstallCheck(page, { timeout: SETTLE_MS });
  await expect(page.getByText('Installed on card', { exact: true })).toBeVisible({ timeout: SETTLE_MS });
  const config = configPosts(card)[0].body as Record<string, any>;
  expect(config.zoneSets).toBeUndefined();
  expect(config.looks.every((look: any) => look.zoneSet === undefined)).toBe(true);
});

test('after a save, Check the wall reads the card and says the wall matches', async ({ page }) => {
  const { card } = await blankCardAndWings(page, { symmetrySides: 1, layerArrangements: 1, frameReadback: 1 });
  await saveFromLayout(page);
  await answerFirstInstallCheck(page, { timeout: SETTLE_MS });
  await expect(page.getByText('Installed on card', { exact: true })).toBeVisible({ timeout: SETTLE_MS });
  const writes = configPosts(card).length;
  await page.goto('/#screen=card&section=setup&task=install-project', { waitUntil: 'domcontentloaded' });
  await expect.poll(() => linkConnected(page), { timeout: SETTLE_MS }).toBe(true);
  await page.getByTestId('layout-check-wall').click();
  // The practice card has no pixel model and answers a dark frame, so the
  // mirrors match pixel for pixel; what this proves is the structure: the
  // parts the card plays are the parts this project builds.
  await expect(page.getByTestId('wall-check-result')).toHaveText(/^The wall matches Studio: 3 parts in the right place, 1 mirror copying pixel for pixel\.$/, { timeout: SETTLE_MS });
  expect(configPosts(card).length, 'the check writes nothing').toBe(writes);
});
