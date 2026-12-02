// What "Open <project>" on Card Home actually brings across.
//
// A signed-in owner sits at a computer whose browser has never seen the
// project. The card holds it. The owner presses the project link row's main
// action. Then Layout and Patterns must show the real project, not a rebuild.
//
//   library path   the card's project id is in the owner's online library
//   fallback path  signed out, so only the card's own copy is reachable
//
// The fallback test pins the honest difference: the card keeps strips, wiring,
// arrangements, looks and playlist, and drops only the artwork.
// Custom patterns are account assets, so they come with a sign-in, not with
// the card's copy (it stays small on purpose). The project file does carry them:
// see the last test.
//
// Practice card, Fast timing: this is content, not timing.
import type { Page } from '@playwright/test';
import { test, expect } from './studioTest';
import { createCardSimulator } from './harness/cardSimulator';
import { LAYOUT_BACKUP_CARD_STATE } from './harness/cardStates';
import { openCardHome } from './harness/cardHomeSetup';
import { LibraryFixture } from './harness/libraryFixture';
import { createDefaultProject } from '../src/lib/projectModel.js';
import { layoutBackupFromProject } from '../src/lib/cardLayoutBackup.js';
import { embedCustomPatterns, EMBEDDED_CUSTOM_PATTERNS_FIELD } from '../src/lib/embeddedCustomPatterns.js';
import { canonicalProjectJson, createProjectEnvelope } from '../src/lib/projectRepository.js';

test.describe.configure({ timeout: 120000 });

const PROJECT_ID = 'lwproj-gallery-lotus';
const PROJECT_NAME = 'Gallery Lotus';
const ARTWORK_LAYER_NAME = 'Lotus outline';
const OUTER = { name: 'Petal ring', pixels: 27 };
const INNER = { name: 'Bud ring', pixels: 17 };
const ARRANGEMENTS = ['Whole lotus', 'Petals and bud'];
const LOOK_LABEL = 'Lotus at dusk';
const PLAYLIST_LABELS = ['Fire entry', 'Ocean entry'];
const CUSTOM_PATTERN = { id: 'custom-lotus-glow', name: 'Lotus glow' };
const ARTWORK_PATH = 'M 176 200 A 144 144 0 1 0 464 200 A 144 144 0 1 0 176 200 Z';

// The owner's real project: the default two-ring piece with its own names,
// imported artwork, two arrangements, a saved look and a playlist.
function lotusProject() {
  const project: any = createDefaultProject();
  project.id = PROJECT_ID;
  project.name = PROJECT_NAME;
  const [outer, inner] = project.layout.strips;
  outer.name = OUTER.name;
  inner.name = INNER.name;
  project.layout.starterPending = false;
  project.layout.svgText = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 400"><g id="lotus-outline" data-name="${ARTWORK_LAYER_NAME}"><path d="${ARTWORK_PATH}" fill="none" stroke="#fff"/></g></svg>`;
  project.layout.layers = [{
    layerId: 'lotus-outline',
    name: ARTWORK_LAYER_NAME,
    pathData: ARTWORK_PATH,
    subPaths: [{ pathId: 'lotus-outline-path', name: ARTWORK_LAYER_NAME, pathData: ARTWORK_PATH }],
  }];
  project.layout.groupings = {
    version: 3,
    activeId: 'g1',
    swatches: {},
    groupings: [
      { id: 'g1', name: ARRANGEMENTS[0], layers: [{ id: 'l1', name: 'Everything', mirrorOf: null, look: { swatchId: 'fire' }, children: [{ stripId: outer.id }, { stripId: inner.id }] }], stripLooks: {} },
      { id: 'g2', name: ARRANGEMENTS[1], layers: [
        { id: 'l2', name: 'Petals', mirrorOf: null, look: { swatchId: 'ocean' }, children: [{ stripId: outer.id }] },
        { id: 'l3', name: 'Bud', mirrorOf: null, look: { swatchId: 'fire' }, children: [{ stripId: inner.id }] },
      ], stripLooks: {} },
    ],
  };
  const controller = project.devices.standaloneController;
  controller.looks = [{ id: 'lotus-dusk', label: LOOK_LABEL, defaultLook: { patternId: 'fire', brightness: 0.4 } }];
  controller.playlist = [
    { id: 'pl-fire', type: 'pattern', patternId: 'fire', label: PLAYLIST_LABELS[0], enabled: true },
    { id: 'pl-ocean', type: 'pattern', patternId: 'ocean', label: PLAYLIST_LABELS[1], enabled: true },
  ];
  return project;
}

// What the card holds for that project: its own layout copy (no artwork).
function cardHolding(project: any) {
  const card = createCardSimulator({
    ...LAYOUT_BACKUP_CARD_STATE,
    projectId: PROJECT_ID,
    projectName: PROJECT_NAME,
    pixels: OUTER.pixels + INNER.pixels,
    storedLayoutBackup: undefined,
  });
  const envelope = createProjectEnvelope(
    layoutBackupFromProject(project, { owner: { accountId: 'account-owner', name: 'owner@example.test' }, at: 1 }),
    { source: { kind: 'card', cardId: card.state.cardId } },
  );
  card.state.projectStore = { projectId: envelope.projectId, head: envelope.contentHash, text: canonicalProjectJson(envelope) };
  return card;
}

function ownerLibrary(project: any) {
  const fixture = new LibraryFixture('owner');
  fixture.seed(PROJECT_NAME, { revisions: [project] });
  fixture.seedAsset('custom-patterns', {
    version: 1,
    customPatterns: [{ id: CUSTOM_PATTERN.id, name: CUSTOM_PATTERN.name, code: 'return rgb(0.9, 0.4, 0.6);', custom: true }],
    customPatternRevisions: {},
  });
  return fixture;
}

// A computer that has other work open but has never seen the card's project.
// A browser holding only the untouched starter project would pick the card's
// project up by itself on connect, so the owner would never see the row.
async function browserWithOtherWork(page: Page) {
  const other: any = createDefaultProject();
  other.id = 'lwproj-earlier-sketch';
  other.name = 'Earlier sketch';
  other.layout.starterPending = false;
  await page.addInitScript(value => {
    if (window === window.top && !localStorage.getItem('lw_autosave_v3')) localStorage.setItem('lw_autosave_v3', value);
  }, JSON.stringify(other));
}

async function openArrangements(page: Page) {
  await page.getByTestId('mode-arrange').click();
  await expect(page.getByTestId('layers-panel')).toBeVisible();
}

const arrangementTab = (page: Page, name: string) => page.getByTestId('arrangement-tabs').locator('[role="tab"]')
  .filter({ has: page.locator('.arr-tab-name').getByText(name, { exact: true }) });

async function goTo(page: Page, screen: string) {
  await page.evaluate(value => { window.location.hash = `#screen=${value}`; }, screen);
  await expect(page).toHaveURL(new RegExp(`#screen=${screen}`));
}

test('signed-in owner on a new computer: Open brings the library project, artwork and all', async ({ page }) => {
  const project = lotusProject();
  const card = cardHolding(project);
  const library = ownerLibrary(project);
  await library.install(page);
  await card.install(page);
  await browserWithOtherWork(page);
  await openCardHome(page, card);

  const primary = page.getByTestId('card-project-link-primary');
  await expect(page.getByTestId('card-project-link')).toBeVisible({ timeout: 40000 });
  await expect(primary).toHaveText(`Open ${PROJECT_NAME}`);
  await primary.click();

  // Layout: the real artwork, the real strips with their counts, the arrangements.
  await goTo(page, 'layout');
  await expect(page.getByTestId('project-name-edit')).toHaveText(PROJECT_NAME, { timeout: 30000 });
  await expect(page.locator(`g[data-name="${ARTWORK_LAYER_NAME}"] path`)).toHaveCount(1);
  // The canvas names every strip with its count.
  await expect(page.locator('svg title', { hasText: `${OUTER.name} \u00b7 ${OUTER.pixels} LEDs` })).toHaveCount(1);
  await expect(page.locator('svg title', { hasText: `${INNER.name} \u00b7 ${INNER.pixels} LEDs` })).toHaveCount(1);
  await openArrangements(page);
  for (const name of ARRANGEMENTS) await expect(arrangementTab(page, name)).toBeVisible();

  // Patterns: the project's saved look, and the account's custom pattern.
  await goTo(page, 'pattern');
  await expect(page.locator(`.pm-cards .pmcard[data-pattern-id="${CUSTOM_PATTERN.id}"]`)).toHaveCount(1);
  await page.getByRole('tab', { name: /Project stacks/ }).click();
  await expect(page.getByTestId('project-stack-card').filter({ hasText: LOOK_LABEL })).toBeVisible();

  // Playlist: the project's entries.
  await goTo(page, 'playlist');
  for (const label of PLAYLIST_LABELS) await expect(page.getByText(label).first()).toBeVisible();
});

test('signed out: the card has only its own copy, so everything but the artwork arrives', async ({ page }) => {
  const project = lotusProject();
  const card = cardHolding(project);
  const library = new LibraryFixture(null);
  await library.install(page);
  await card.install(page);
  await browserWithOtherWork(page);
  await openCardHome(page, card);

  const primary = page.getByTestId('card-project-link-primary');
  await expect(page.getByTestId('card-project-link')).toBeVisible({ timeout: 40000 });
  await expect(primary).toHaveText('Open the offline copy');
  await primary.click();

  // Layout: strips, counts and arrangements are there. The artwork is not.
  await goTo(page, 'layout');
  await expect(page.getByTestId('project-name-edit')).toHaveText(PROJECT_NAME, { timeout: 30000 });
  // The canvas names every strip with its count.
  await expect(page.locator('svg title', { hasText: `${OUTER.name} \u00b7 ${OUTER.pixels} LEDs` })).toHaveCount(1);
  await expect(page.locator('svg title', { hasText: `${INNER.name} \u00b7 ${INNER.pixels} LEDs` })).toHaveCount(1);
  await expect(page.locator(`g[data-name="${ARTWORK_LAYER_NAME}"]`)).toHaveCount(0);
  await openArrangements(page);
  // The arrangements live in the project's own layout, which the card's copy keeps.
  for (const name of ARRANGEMENTS) await expect(arrangementTab(page, name)).toBeVisible();

  // Patterns: the saved look came with the copy. The custom pattern is an account asset.
  await goTo(page, 'pattern');
  await expect(page.locator(`.pm-cards .pmcard[data-pattern-id="${CUSTOM_PATTERN.id}"]`)).toHaveCount(0);
  await page.getByRole('tab', { name: /Project stacks/ }).click();
  await expect(page.getByTestId('project-stack-card').filter({ hasText: LOOK_LABEL })).toBeVisible();

  // Playlist: the entries came with the copy.
  await goTo(page, 'playlist');
  for (const label of PLAYLIST_LABELS) await expect(page.getByText(label).first()).toBeVisible();
});

// A browser holding only the untouched starter project picks the card's
// project up by itself the moment the card connects (CardPickup, no click).
// That can happen before the owner's online library has listed its projects.
// The pick-up asks the library first, so a signed-in owner gets the library
// project with its artwork, never a bare rebuild from the card.
test('a new computer picks the card up by itself, and a signed-in owner gets the library project', async ({ page }) => {
  const project = lotusProject();
  const card = cardHolding(project);
  const library = ownerLibrary(project);
  await library.install(page);
  await card.install(page);
  await openCardHome(page, card);

  await goTo(page, 'layout');
  await expect(page.getByTestId('project-name-edit')).toHaveText(PROJECT_NAME, { timeout: 30000 });
  await expect(page.locator(`g[data-name="${ARTWORK_LAYER_NAME}"] path`)).toHaveCount(1);
  await page.getByTestId('mode-arrange').click();
  for (const name of ARRANGEMENTS) await expect(arrangementTab(page, name)).toBeVisible();
});

// The project file is the path that does carry the custom pattern. The card's
// offline copy cannot (it has a hard size budget on the card, so the source is
// dropped from it on purpose), but a saved project embeds a copy of each custom
// pattern it uses, and opening it restores any the browser lacks.
test('signed out: a project file brings its custom pattern to a browser that never had it', async ({ page }) => {
  const project = lotusProject();
  project.devices.standaloneController.looks[0].defaultLook.patternId = CUSTOM_PATTERN.id;
  project.devices.standaloneController.playlist[0].patternId = CUSTOM_PATTERN.id;
  const withCopy = embedCustomPatterns(project, {
    patterns: [{ id: CUSTOM_PATTERN.id, name: CUSTOM_PATTERN.name, code: 'return rgb(0.9, 0.4, 0.6);', custom: true }],
  });
  expect(withCopy[EMBEDDED_CUSTOM_PATTERNS_FIELD].patterns).toHaveLength(1);

  const library = new LibraryFixture(null);
  await library.install(page);
  await page.goto('/#screen=pattern', { waitUntil: 'domcontentloaded' });
  // Nothing yet: this browser has no custom pattern.
  await expect(page.locator('.pm-cards .pmcard').first()).toBeVisible({ timeout: 40000 });
  await expect(page.locator(`.pm-cards .pmcard[data-pattern-id="${CUSTOM_PATTERN.id}"]`)).toHaveCount(0);

  await page.getByTestId('project-file-input').setInputFiles({
    name: 'gallery-lotus.lw.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(withCopy)),
  }, { timeout: 20000 });
  await expect(page.locator(`.pm-cards .pmcard[data-pattern-id="${CUSTOM_PATTERN.id}"]`)).toHaveCount(1, { timeout: 30000 });

  // The pattern is now this browser's own, and the project keeps carrying it.
  const stored = await page.evaluate(() => {
    const read = (key: string) => { try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch { return null; } };
    return {
      local: (read('lw_custom_patterns') || []).map((pattern: any) => pattern.id),
      autosaved: (read('lw_autosave_v3')?.embeddedCustomPatterns?.patterns || []).map((pattern: any) => pattern.id),
    };
  });
  expect(stored.local).toEqual([CUSTOM_PATTERN.id]);
  await expect.poll(() => page.evaluate(() => {
    try { return (JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}')?.embeddedCustomPatterns?.patterns || []).length; } catch { return 0; }
  }), { timeout: 20000 }).toBe(1);
});
