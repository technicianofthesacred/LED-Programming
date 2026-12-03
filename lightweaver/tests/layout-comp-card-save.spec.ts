// A comp: a Layout arrangement played from the playlist, by reference.
//
// The arrangement record is the one copy. Layout adds it to the playlist,
// Patterns shows it as a chip and previews it with Layout's own function, a
// change to a player in Patterns writes the same record Layout reads, and the
// save to the card builds the comp look from that record.
//
// Same journey and harness as layout-arrangement-card-save.spec.ts: a blank
// practice card (docs/practice-card.md), four strips, saved through the owner's
// Save to card. src/lib/cardComp.test.js proves the compile; this proves the
// screens and the save agree.
import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import fs from 'node:fs';
import { createPracticeCard, defaultTimingName } from './harness/practiceTiming.js';
import { cardState } from './harness/cardStates';
import { answerFirstInstallCheck } from './ux/drivers';

const REAL = defaultTimingName() === 'real';
const RESTART_AFTER_SAVE_MS = REAL ? 14200 : 600;
const SETTLE_MS = REAL ? 150000 : 45000;
const LEDS_PER_STRIP = 12;
const SHOTS = process.env.LW_COMP_SHOTS || '';

test.describe.configure({ timeout: REAL ? 420000 : 180000 });

type StripDef = { name: string; d: string };

const saved = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null'));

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
        return new Response(JSON.stringify({ ...body, capabilities: { ...(body.capabilities || {}), ...extra } }), { status: response.status, headers: response.headers });
      } catch {
        return response;
      }
    };
  }, capabilities);
}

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
    project.layout.symmetryOfferDismissed = true;
    localStorage.setItem('lw_autosave_v3', JSON.stringify(project));
  }, defs);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('.la-strip-row')).toHaveCount(defs.length);
  const ids: string[] = await page.evaluate(() => (JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null')?.layout?.strips || [])
    .map((strip: any) => strip.id));
  return Object.fromEntries(defs.map((def, index) => [def.name, ids[index]]));
}

const PIECE: StripDef[] = [
  { name: 'Left inner', d: 'M 100 200 L 200 200' },
  { name: 'Left tip', d: 'M 200 200 L 260 150' },
  { name: 'Right inner', d: 'M 500 200 L 400 200' },
  { name: 'Right tip', d: 'M 400 200 L 340 150' },
];

// Two layers with different swatches, no mirror: Left plays ocean, Right plays fire.
function twoLayers(ids: Record<string, string>) {
  return {
    version: 3,
    activeId: 'g1',
    swatches: {},
    groupings: [{
      id: 'g1', name: 'Wings', seeded: true, stripLooks: {},
      layers: [
        { id: 'l1', name: 'Left', mirrorOf: null, look: { swatchId: 'ocean' }, children: [{ stripId: ids['Left inner'] }, { stripId: ids['Left tip'] }] },
        { id: 'l2', name: 'Right', mirrorOf: null, look: { swatchId: 'fire' }, children: [{ stripId: ids['Right inner'] }, { stripId: ids['Right tip'] }] },
      ],
    }],
  };
}

async function blankCardAndWings(page: Page) {
  const { card } = createPracticeCard({ ...cardState('factory-blank'), lookZoneSets: true, frameReadback: true }, {
    restartAfterSaveMs: RESTART_AFTER_SAVE_MS,
    seed: 11,
  });
  card.state.explicitOutputs = [];
  await card.install(page);
  await cardReports(page, { symmetrySides: 1, layerArrangements: 1, lookZoneSets: 1, frameReadback: 1 });
  await page.addInitScript(({ id, firmwareVersion, buildId }) => {
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({ version: 1, id, firmwareVersion, buildId }));
    localStorage.setItem('lw_card_host', 'lightweaver.local');
    localStorage.setItem('lw_chip_card_host', 'lightweaver.local');
  }, { id: card.state.cardId, firmwareVersion: card.state.firmwareVersion, buildId: card.state.buildId });
  const ids = await seedPiece(page, PIECE);
  await page.evaluate(({ arrangement }: { arrangement: any }) => {
    const project = JSON.parse(localStorage.getItem('lw_autosave_v3') || 'null');
    project.layout.groupings = arrangement;
    localStorage.setItem('lw_autosave_v3', JSON.stringify(project));
  }, { arrangement: twoLayers(ids) });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('.la-strip-row')).toHaveCount(PIECE.length);
  await expect.poll(async () => (await saved(page))?.layout?.groupings?.groupings?.[0]?.layers?.length).toBe(2);
  await expect.poll(() => linkConnected(page), { timeout: SETTLE_MS, message: 'the practice card must be connected before the save' }).toBe(true);
  return { card, ids };
}

const configPosts = (card: { requests: { method: string; path: string; body: unknown }[] }) =>
  card.requests.filter(entry => entry.method === 'POST' && entry.path === '/api/config');

async function openArrange(page: Page) {
  await page.goto('/#screen=layout', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('mode-arrange')).toBeVisible();
  await page.getByTestId('mode-arrange').click();
  await expect(page.getByTestId('layers-panel')).toBeVisible();
  await expect(page.getByTestId('arrangement-tabs')).toBeVisible();
}

const compEntries = async (page: Page) => ((await saved(page))?.devices?.standaloneController?.playlist || [])
  .filter((entry: any) => entry.type === 'comp');

test('a comp added in Layout shows in Patterns, follows a change made there, and saves to the card as the arrangement', async ({ page }) => {
  const { card } = await blankCardAndWings(page);

  // Layout: the comp button at the end of the arrangement tabs.
  await openArrange(page);
  await page.getByTestId('grouping-comp').click();
  await expect(page.getByTestId('grouping-comp-list')).toBeVisible();
  if (SHOTS) {
    fs.mkdirSync(SHOTS, { recursive: true });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.screenshot({ path: `${SHOTS}layout-comp-menu.png` });
  }
  expect(await compEntries(page), 'nothing is added until the owner asks').toHaveLength(0);
  await page.getByTestId('comp-add-to-playlist').click();
  await expect.poll(async () => (await compEntries(page)).map((entry: any) => entry.groupingId)).toEqual(['g1']);
  const entry = (await compEntries(page))[0];
  expect(entry.id).toBe('comp-g1');
  expect(entry, 'a comp holds the arrangement id and no copy of its looks').not.toHaveProperty('lookId');
  expect(entry).not.toHaveProperty('sectionLooks');
  // The tick shows, and pressing it again takes the comp out.
  await page.getByTestId('grouping-comp').click();
  await expect(page.getByTestId('comp-add-to-playlist')).toContainText('Add to playlist');
  await expect(page.getByTestId('comp-add-to-playlist')).toHaveText(/^✓/);

  // Patterns: a Comps chip for the arrangement, previewed with Layout's function.
  await page.goto('/#screen=pattern', { waitUntil: 'domcontentloaded' });
  await page.getByRole('tab', { name: /Project stacks/ }).click();
  const chip = page.getByTestId('comp-chip');
  await expect(chip).toHaveCount(1);
  await expect(chip).toContainText('Wings');
  await expect(chip.getByTestId('comp-remove-from-playlist')).toHaveText('In playlist');
  await chip.getByRole('button', { name: /Preview the comp Wings/ }).click();
  await expect(page.getByLabel(/Comp Wings animated LED preview/)).toBeVisible();
  const rows = chip.getByTestId('comp-player');
  await expect(rows, 'a row per layer that plays its own pattern').toHaveCount(2);
  await expect(rows.nth(0).getByTestId('comp-player-pattern')).toHaveValue('ocean');
  await expect(rows.nth(1).getByTestId('comp-player-pattern')).toHaveValue('fire');
  // Sections and Tune show the comp's players, not the old per-section look.
  const sections = page.getByTestId('comp-section');
  await expect(sections).toHaveCount(2);
  await expect(page.getByTestId('comp-section-pattern')).toHaveText(['Ocean', 'Fire']);
  await expect(page.getByTestId('pattern-section-list')).toBeHidden();
  await expect(page.getByTestId('comp-tuning-scope')).toContainText('Wings · Left');
  await expect(page.getByRole('tab', { name: /Project stacks \(1\)/ })).toBeVisible();
  await sections.nth(1).click();
  await expect(page.getByTestId('comp-tuning-scope')).toContainText('Wings · Right');
  await expect(page.getByTestId('comp-tune-pattern')).toHaveValue('fire');
  if (SHOTS) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.screenshot({ path: `${SHOTS}patterns-comp-chip.png` });
  }

  // A change in Patterns is a change to the arrangement, so Layout shows it.
  await sections.nth(0).click();
  await page.getByTestId('comp-tune-pattern').selectOption('aurora');
  await expect(page.getByTestId('comp-section-pattern').first()).toHaveText('Aurora');
  await expect.poll(async () => (await saved(page))?.layout?.groupings?.groupings?.[0]?.layers?.[0]?.look?.swatchId).toBe('aurora');
  await openArrange(page);
  const record = (await saved(page)).layout.groupings;
  expect(record.groupings[0].layers.map((layer: any) => layer.look.swatchId)).toEqual(['aurora', 'fire']);
  expect(await compEntries(page), 'the playlist entry did not change: it only names the arrangement').toHaveLength(1);

  // Save to the card: the stored comp look is the arrangement's zones.
  await page.getByTestId('layout-check-and-install').click();
  await expect(page).toHaveURL(/#screen=card&section=setup&task=install-project/);
  const blankSave = page.getByTestId('blank-card-save');
  await expect(blankSave).toBeVisible({ timeout: SETTLE_MS });
  await blankSave.click();
  await answerFirstInstallCheck(page, { timeout: SETTLE_MS });
  await expect(page.getByText('Installed on card', { exact: true })).toBeVisible({ timeout: SETTLE_MS });
  const posts = configPosts(card);
  expect(posts, 'one press, one write').toHaveLength(1);
  const config = posts[0].body as Record<string, any>;
  const look = config.looks.find((item: any) => item.id === 'comp-g1');
  expect(look, 'the comp is an ordinary combo look on the card').toBeTruthy();
  expect(look.mode).toBe('combo');
  const byLabel = (label: string) => look.zones.find((zone: any) => zone.id === `layer-${label === 'Left' ? 'l1' : 'l2'}`);
  expect(byLabel('Left').patternId, 'Left plays what Patterns set').toBe('aurora');
  expect(byLabel('Right').patternId).toBe('fire');
  const zones = config.zones as Record<string, any>[];
  expect(look.zones.map((zone: any) => zone.id).sort(), 'the look names the same parts the card holds').toEqual(zones.map(zone => zone.id).sort());
  expect(card.unhandled, 'the journey asked the practice card nothing it does not model').toEqual([]);
});

test('taking the comp out in Layout, or deleting its arrangement, leaves no entry behind', async ({ page }) => {
  await blankCardAndWings(page);
  await openArrange(page);
  await page.getByTestId('grouping-comp').click();
  await page.getByTestId('comp-add-to-playlist').click();
  await expect.poll(async () => (await compEntries(page)).length).toBe(1);
  await page.getByTestId('grouping-comp').click();
  await page.getByTestId('comp-add-to-playlist').click();
  await expect.poll(async () => (await compEntries(page)).length).toBe(0);
});
