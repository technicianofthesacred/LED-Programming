// How the project open in Studio and the project the card plays are named to
// each other on Card Home (card-project-link row) and in the footer chip.
// Practice card, Fast timing: this is wording and routing, not timing.
import { test, expect } from '@playwright/test';
import { createCardSimulator, readyInstallProject } from './harness/cardSimulator';
import { BENCH_DISCOVERY_STATE, BENCH_DISCOVERY_OUTPUTS } from './harness/benchDiscoveryCard';
import { LAYOUT_BACKUP_CARD_STATE } from './harness/cardStates';
import { openCardHome } from './harness/cardHomeSetup';
import { LibraryFixture } from './harness/libraryFixture';
import { MATRIX_PROJECT_ID, cardState } from './harness/cardStates';

test.describe.configure({ timeout: 120000 });

// The strip-finding setup as the incident card held it: 41 lights on GPIO 18.
function strip41Card() {
  const outputs = [{ id: 'bench-18', pin: 18, pixels: 41, segments: [{ id: 'bench-18-full', count: 41, direction: 'forward' }] }];
  void BENCH_DISCOVERY_OUTPUTS;
  return createCardSimulator({ ...BENCH_DISCOVERY_STATE, pixels: 41 }, { initialOutputs: outputs });
}

async function seedTestStrip(page: any) {
  return readyInstallProject(page, project => {
    project.id = 'lwproj-test-strip';
    project.name = 'Test Strip';
    project.layout.strips[0].pixelCount = 21;
    project.layout.strips[1].pixelCount = 20;
  });
}

const libraryNames = (page: any) => page.evaluate(() => {
  const found: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)!;
    if (!/lw_/.test(key)) continue;
    const value = localStorage.getItem(key) || '';
    for (const m of value.matchAll(/"name":"([^"]+)"/g)) found.push(m[1]);
  }
  return found;
});

test('incident replay: Test Strip open, card holds the strip-finding setup', async ({ page }) => {
  const card = strip41Card();
  await card.install(page);
  const project = await seedTestStrip(page);
  expect(project.layout.strips.length).toBe(2);
  await openCardHome(page, card);

  const row = page.getByTestId('card-project-link');
  await expect(row).toBeVisible({ timeout: 40000 });
  await expect(page.getByTestId('card-project-link-line')).toHaveText('This card has the strip-finding setup: 41 lights on one output');
  await expect(page.getByTestId('card-project-link-primary')).toHaveText('Save Test Strip to card');
  await expect(page.getByTestId('card-project-link-secondary')).toHaveText('Make a project from these strips');

  await page.getByTestId('card-project-link-secondary').click();
  await expect.poll(async () => (await libraryNames(page)).some(n => /^Card \S+ strips$/.test(n)), { timeout: 30000 }).toBe(true);
  const autosave = await page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}'));
  expect(autosave.name).toMatch(/^Card \S+ strips$/);
  const pixels = (autosave.layout.strips as any[]).reduce((s, x) => s + (x.pixelCount || 0), 0);
  expect(pixels).toBe(41);
  // Test Strip is still in the browser library.
  expect(await libraryNames(page)).toContain('Test Strip');
});

test('incident replay: the footer chip marks the strip-finding setup as differing from Test Strip', async ({ page }) => {
  const card = strip41Card();
  await card.install(page);
  await seedTestStrip(page);
  await openCardHome(page, card);
  await expect(page.getByTestId('card-project-link')).toBeVisible({ timeout: 40000 });
  const chip = page.getByTestId('card-project-chip');
  await expect(chip).toBeVisible();
  await expect(chip).toContainText('differs');
});

test('signed out, card holds Gallery Lotus with the layout backup: open the offline copy', async ({ page }) => {
  const card = createCardSimulator(LAYOUT_BACKUP_CARD_STATE);
  await card.install(page);
  await seedTestStrip(page);
  await openCardHome(page, card);

  await expect(page.getByTestId('card-project-link')).toBeVisible({ timeout: 40000 });
  await expect(page.getByTestId('card-project-link-line')).toContainText('Gallery Lotus');
  const primary = page.getByTestId('card-project-link-primary');
  await expect(primary).toHaveText('Open the offline copy');

  const chip = page.getByTestId('card-project-chip');
  await expect(chip).toContainText('Gallery Lotus');
  await expect(chip).toContainText('differs');

  await primary.click();
  await expect.poll(async () => page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}').name), { timeout: 30000 }).toBe('Gallery Lotus');
  const autosave = await page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}'));
  expect(autosave.layout.strips.length).toBeGreaterThan(0);
});

// The open project is the one the card holds. Whether the account's library
// has it decides if Card Home offers to save it online.
async function openMatchingProject(page: any, library: LibraryFixture, afterInstall?: () => Promise<void>) {
  const card = createCardSimulator(cardState('installed-match'));
  await library.install(page);
  await afterInstall?.();
  await card.install(page);
  await readyInstallProject(page, project => {
    project.id = MATRIX_PROJECT_ID;
    project.name = 'Innerstellar';
  });
  await openCardHome(page, card);
  return card;
}

test('signed in, project not in the library: one click saves it online under the card\'s project id', async ({ page }) => {
  const library = new LibraryFixture('owner');
  await openMatchingProject(page, library);

  const row = page.getByTestId('card-project-link');
  await expect(row).toBeVisible({ timeout: 40000 });
  await expect(page.getByTestId('card-project-link-line')).toHaveText('Innerstellar is on this card');
  const primary = page.getByTestId('card-project-link-primary');
  await expect(primary).toHaveText('Save this project online');
  expect(library.projects.size).toBe(0);

  await primary.click();
  await expect(page.getByRole('status').filter({ hasText: 'Saved online. Other computers will now open it with its artwork.' })).toBeVisible({ timeout: 30000 });
  expect(library.projects.size).toBe(1);
  const saved = [...library.projects.values()][0];
  expect(saved.title).toBe('Innerstellar');
  expect(saved.document.id).toBe(MATRIX_PROJECT_ID);
  // Now in the library: no second offer.
  await expect(primary).toHaveCount(0);
});

test('signed out, project not in a library: offers to sign in to save it online', async ({ page }) => {
  const library = new LibraryFixture(null);
  await openMatchingProject(page, library);

  await expect(page.getByTestId('card-project-link')).toBeVisible({ timeout: 40000 });
  await expect(page.getByTestId('card-project-link-primary')).toHaveText('Sign in to save this project online');
  expect(library.projects.size).toBe(0);
});

test('signed in, project already in the library: nothing new is offered', async ({ page }) => {
  const library = new LibraryFixture('owner');
  const open: any = (await import('../src/lib/projectModel.js')).createDefaultProject();
  open.id = MATRIX_PROJECT_ID;
  open.name = 'Innerstellar';
  library.seed('Innerstellar', { revisions: [open] });
  await openMatchingProject(page, library);

  // The row stays quiet for a matching card; give the library list time to arrive.
  await expect(page.getByTestId('card-project-chip')).toBeVisible({ timeout: 40000 });
  await page.waitForTimeout(2000);
  await expect(page.getByTestId('card-project-link')).toHaveCount(0);
  await expect(page.getByText('Save this project online')).toHaveCount(0);
});

test('signed in, library list still loading: nothing is offered until it arrives', async ({ page }) => {
  const library = new LibraryFixture('owner');
  let release: () => void = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  // Registered after the fixture's own handler, so it runs first and holds the list.
  await openMatchingProject(page, library, async () => {
    await page.route('**/api/library/projects?*', async route => {
      if (route.request().method() === 'GET') await gate;
      await route.fallback();
    });
  });

  await expect(page.getByTestId('card-project-chip')).toBeVisible({ timeout: 40000 });
  await page.waitForTimeout(1500);
  await expect(page.getByTestId('card-project-link')).toHaveCount(0);
  release();
  await expect(page.getByTestId('card-project-link-primary')).toHaveText('Save this project online', { timeout: 30000 });
});
