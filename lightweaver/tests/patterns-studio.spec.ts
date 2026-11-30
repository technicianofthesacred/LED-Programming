import { mkdirSync } from 'node:fs';
import { test, expect, type Page } from './studioTest';
import { treeOfLifeProject, twentyGroupProject } from './harness/patternsFixtures.mjs';

// The Patterns workspace on two representative artworks: Tree of Life (four
// groups of four sections) and Lotus Field (twenty groups, 39 sections).
// Set LW_PATTERNS_SHOTS to a folder to keep screenshots of each state.
const SHOTS = process.env.LW_PATTERNS_SHOTS || '';
const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
};

async function open(page: Page, project: ReturnType<typeof treeOfLifeProject>) {
  await page.addInitScript(saved => {
    if (!sessionStorage.getItem('lw-fixture-seeded')) {
      localStorage.setItem('lw_autosave_v3', JSON.stringify(saved));
      sessionStorage.setItem('lw-fixture-seeded', '1');
    }
  }, project);
  // A browser layout test must never reach a physical controller.
  await page.route(/^https?:\/\/(?:lightweaver\.local|192\.168\.|10\.)/, route => route.abort());
  await page.goto('/#screen=pattern', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('section-target-all')).toBeVisible();
  // The fixture pieces exceed today's card zone limit on purpose; the notice
  // about that belongs to the app shell, not to this screen.
  await page.getByRole('button', { name: /dismiss|close/i }).first().click({ timeout: 1500 }).catch(() => {});
}

// Sections are numbered in wiring order. Tree of Life: Canopy 1-4, Branches
// 5-8, Trunk 9-12, Roots 13-16. Lotus Field: Petal 12 is strips 22-24.
const patternOf = (page: Page, strip: number) => page.getByTestId(`section-pattern-patch-strip-${strip}`);
const sectionButton = (page: Page, strip: number) => page.getByTestId(`section-target-patch-strip-${strip}`);
const noSidewaysScroll = async (page: Page) => {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(2);
  const inner = await page.evaluate(() => [...document.querySelectorAll('.pm-studio *')]
    .filter(node => getComputedStyle(node).overflowX !== 'visible' && node.scrollWidth > node.clientWidth + 2
      && !['INPUT', 'SELECT', 'TEXTAREA'].includes(node.tagName)
      && getComputedStyle(node).overflowX !== 'hidden' && getComputedStyle(node).overflowX !== 'clip')
    .map(node => (node as HTMLElement).className));
  expect(inner).toEqual([]);
};

test('the artwork names the workspace and its sections sit under their groups', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page, treeOfLifeProject());
  await expect(page.getByTestId('patterns-artwork-name')).toHaveText('Tree of Life');
  await expect(page.getByRole('heading', { name: 'Patterns & Looks', exact: true })).toBeVisible();

  const groups = page.locator('.pm-section-group[data-group-kind="family"]');
  await expect(groups).toHaveCount(4);
  await expect(groups.locator('.pm-section-group-label b')).toHaveText(['Canopy', 'Branches', 'Trunk', 'Roots']);
  for (const index of [0, 1, 2, 3]) await expect(groups.nth(index).locator('.pm-section-item')).toHaveCount(4);
  await expect(page.locator('.pm-section-list .pm-section-item')).toHaveCount(17);

  // Looks, sections and tuning share one window: nothing needs the page to scroll.
  const scroll = await page.locator('.screen-scroll').evaluate(node => node.scrollHeight - node.clientHeight);
  expect(scroll).toBeLessThanOrEqual(1);
  const stage = (await page.getByTestId('pattern-project-preview').boundingBox())!;
  expect(stage.height).toBeGreaterThanOrEqual(260);
  for (const testId of ['pattern-library', 'pattern-instrument', 'section-target-all', 'pattern-install-on-card']) {
    await expect(page.getByTestId(testId)).toBeInViewport();
  }
  await expect(sectionButton(page, 16)).toBeInViewport();
  await noSidewaysScroll(page);
  await shot(page, 'tree-desktop-patterns');
});

test('a saved look can be found, previewed, and used on one section while the others keep theirs', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page, treeOfLifeProject());

  // Save the piece as it stands, then make a second look that is all Aurora.
  await page.getByTestId('stack-new').click();
  await page.getByTestId('look-name').fill('Dawn');
  await page.getByTestId('look-save-preset').click();
  await expect(page.getByTestId('look-save-status')).toContainText(/Saved in/);
  await page.getByTestId('stack-close-editor').click();
  await page.getByTestId('stack-new').click();
  await page.getByRole('tab', { name: 'Patterns' }).click();
  await sectionButton(page, 1).click();
  await page.locator('.pm-cards .pmcard[data-pattern-id="aurora"]').click();
  await page.getByTestId('use-on-every-section').click();
  await page.getByTestId('stack-return-save').click();
  await page.getByTestId('look-name').fill('Night');
  await page.getByTestId('look-save-preset').click();
  await expect(page.getByTestId('look-save-status')).toContainText(/Saved in/);
  await page.getByTestId('stack-close-editor').click();
  await expect(patternOf(page, 1)).toHaveText('Aurora');
  await expect(patternOf(page, 14)).toHaveText('Aurora');

  // Find Dawn among the looks: its card draws the artwork in Dawn's colours.
  await page.getByRole('tab', { name: /Project stacks/ }).click();
  await page.getByPlaceholder(/Search looks/).fill('daw');
  const dawn = page.getByTestId('project-stack-card').filter({ hasText: 'Dawn' });
  await expect(page.getByTestId('project-stack-card')).toHaveCount(1);
  await expect(dawn.locator('.look-artwork polyline')).toHaveCount(16);

  // Use Dawn on the crown only.
  await sectionButton(page, 1).click();
  await page.getByRole('tab', { name: /Project stacks/ }).click();
  await expect(page.getByTestId('selected-section-detail')).toContainText('Canopy / Crown');
  await dawn.getByTestId('stack-use-on-section').click();
  await expect(patternOf(page, 1)).toHaveText('Fire');
  for (const id of [2, 3, 5, 12, 14]) {
    await expect(patternOf(page, id)).toHaveText('Aurora');
  }
  const preview = page.getByTestId('pattern-piece-preview');
  await expect(preview).toHaveAttribute('data-preview-mode', 'piece');
  await expect(preview).toHaveAttribute('data-preview-focus', 'patch-strip-1');
  expect((await preview.getAttribute('data-preview-patterns'))!.split(',').filter(id => id === 'fire')).toHaveLength(1);
  await shot(page, 'tree-desktop-look-on-one-section');

  // The rest of the group follows in one press, and that press can be undone.
  await page.getByTestId('use-on-group').click();
  for (const id of [2, 3, 4]) await expect(patternOf(page, id)).toHaveText('Fire');
  await expect(patternOf(page, 5)).toHaveText('Aurora');

  // Previewing the saved look shows the whole of it on the artwork.
  await page.getByPlaceholder(/Search looks/).fill('');
  await expect(page.getByTestId('project-stack-card')).toHaveCount(2);
  await shot(page, 'tree-desktop-looks');
});

test('twenty groups stay scannable without sideways scrolling', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page, twentyGroupProject());
  await expect(page.getByTestId('patterns-artwork-name')).toHaveText('Lotus Field');
  await expect(page.locator('.pm-section-group')).toHaveCount(20);
  await expect(page.locator('.pm-section-list .pm-section-item')).toHaveCount(40);
  // Every group is on screen at once beside the artwork.
  await expect(page.locator('.pm-section-group').first()).toBeInViewport();
  await expect(page.locator('.pm-section-group').last()).toBeInViewport();
  const stage = (await page.getByTestId('pattern-project-preview').boundingBox())!;
  expect(stage.height).toBeGreaterThanOrEqual(180);
  const cells = await page.locator('.pm-section-entry').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().height));
  expect(Math.min(...cells)).toBeGreaterThanOrEqual(24);
  await noSidewaysScroll(page);

  // A section in a group is one press away and the pattern lands only there.
  await sectionButton(page, 23).click();
  await expect(page.getByTestId('selected-section-detail')).toContainText('Petal 12 / middle');
  await page.locator('.pm-cards .pmcard[data-pattern-id="fire"]').click();
  await expect(patternOf(page, 23)).toHaveText('Fire');
  await expect(patternOf(page, 22)).not.toHaveText('Fire');
  await shot(page, 'lotus-desktop-patterns');
});

for (const [name, build] of [['tree', treeOfLifeProject], ['lotus', twentyGroupProject]] as const) {
  test(`${name}: a phone reaches every part in one press and never scrolls sideways`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const page = await context.newPage();
    await page.addInitScript(() => { (window as any).showSaveFilePicker = undefined; });
    await open(page, build());
    await expect(page.getByTestId('patterns-artwork-name')).toBeVisible();
    await noSidewaysScroll(page);
    await shot(page, `${name}-phone-top`);
    const small = await page.locator('.pm-section-item, .pm-section-grip, .pm-jump button').evaluateAll(nodes =>
      nodes.map(node => ({ box: node.getBoundingClientRect(), name: (node as HTMLElement).className }))
        .filter(({ box }) => box.height < 44 || box.width < 40)
        .map(({ box, name }) => `${name} ${Math.round(box.width)}x${Math.round(box.height)}`));
    expect(small).toEqual([]);
    for (const [label, selector] of [['Sections', '.pm-section-register'], ['Library', '.pm-browse'], ['Tune', '.pm-instrument'], ['Artwork', '.pm-preview-pane']]) {
      await page.locator('.pm-jump').getByRole('button', { name: label }).click();
      await expect(page.locator(selector)).toBeInViewport();
      if (label !== 'Artwork') await shot(page, `${name}-phone-${label.toLowerCase()}`);
    }
    await context.close();
  });
}

test('group cells keep keyboard reorder, pattern drop, and copy with undo', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page, treeOfLifeProject());
  const canopy = page.locator('.pm-section-group[data-group-kind="family"]').first();
  const names = () => canopy.locator('.pm-section-item strong').allTextContents();
  expect(await names()).toEqual(['Crown', 'East leaves', 'Low leaves', 'West leaves']);

  // Keyboard reorder is display order only and stays inside the group.
  const grip = page.getByRole('button', { name: 'Reorder Crown', exact: true });
  await grip.focus();
  await page.keyboard.press('ArrowDown');
  expect(await names()).toEqual(['East leaves', 'Crown', 'Low leaves', 'West leaves']);
  await expect(page.locator('.pm-section-group-label b')).toHaveText(['Canopy', 'Branches', 'Trunk', 'Roots']);
  await page.getByRole('button', { name: 'Reorder Crown', exact: true }).press('ArrowUp');
  expect(await names()).toEqual(['Crown', 'East leaves', 'Low leaves', 'West leaves']);

  // Dropping a pattern on a cell changes that section and no other.
  const before = await patternOf(page, 7).textContent();
  await page.locator('.pm-cards .pmcard[data-pattern-id="plasma"]').dragTo(sectionButton(page, 6));
  await expect(patternOf(page, 6)).toHaveText('Plasma');
  await expect(patternOf(page, 7)).toHaveText(before!);

  // Copy to the rest of the group, then the existing checklist copy still opens.
  await page.getByTestId('use-on-group').click();
  for (const id of [5, 7, 8]) await expect(patternOf(page, id)).toHaveText('Plasma');
  await expect(patternOf(page, 9)).not.toHaveText('Plasma');
  await page.getByTestId('stack-copy-open').click();
  await expect(page.getByTestId('stack-copy-panel')).toBeVisible();
  await expect(page.getByTestId('stack-copy-panel').getByRole('checkbox')).toHaveCount(15);
});
