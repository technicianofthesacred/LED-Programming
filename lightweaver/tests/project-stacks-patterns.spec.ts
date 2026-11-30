import { test, expect } from './studioTest';
import { createDefaultProject } from '../src/lib/projectModel.js';

async function openStackProject(page, id: string, looks: any[] = [], matchFirstLook = false) {
  const project = createDefaultProject();
  project.id = id;
  project.devices.standaloneController.looks = looks;
  project.devices.standaloneController.activeLookId = looks[0]?.id || '';
  if (matchFirstLook && looks[0]) {
    project.layout.starterPending = false;
    project.layout.patchBoard.patches.forEach(patch => {
      patch.playback.patternId = looks[0].sectionLooks[patch.id]?.patternId || looks[0].defaultLook.patternId;
    });
  }
  await page.addInitScript(saved => {
    if (!localStorage.getItem('lw_stack_pattern_fixture_loaded')) {
      localStorage.setItem('lw_autosave_v3', JSON.stringify(saved));
      localStorage.setItem('lw_stack_pattern_fixture_loaded', saved.id);
    }
  }, project);
  await page.route(/^https?:\/\/(?:lightweaver\.local|192\.168\.|10\.)/, route => route.abort());
  await page.goto('/#screen=pattern', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('stack-new')).toBeVisible();
}

async function newStack(page) {
  await page.getByTestId('stack-new').click();
  await expect(page.getByTestId('stack-save-bar')).toBeVisible();
}

async function editStack(page, label: string) {
  await page.getByRole('tab', { name: /Project stacks/ }).click();
  await page.getByTestId('project-stack-card').getByRole('button', { name: `Edit ${label}`, exact: true }).click();
  await expect(page.getByTestId('stack-save-bar')).toBeVisible();
}

async function backToPatterns(page) {
  await page.getByRole('tab', { name: 'Patterns', exact: true }).click();
}

async function returnToStackEditor(page) {
  await page.getByTestId('stack-return-save').click();
  await expect(page.getByTestId('stack-save-bar')).toBeVisible();
}

const namedLook = (id: string, label: string) => ({
  id, label, sectionSnapshotVersion: 1, defaultLook: { patternId: 'aurora' },
  sectionLooks: {
    'patch-default-outer-circle': { patternId: 'aurora' },
    'patch-default-inner-circle': { patternId: 'ocean' },
    'patch-default-ring-3': { patternId: 'plasma' },
  },
});

test('stack body selects locally, preserves open drafts, and targets actions independently', async ({ page }) => {
  const first = namedLook('copper', 'Copper Dusk');
  const second = namedLook('blue', 'Blue Hour Along the Eastern Frame');
  const stale = namedLook('stale', 'Older arrangement');
  delete first.sectionLooks['patch-default-ring-3'];
  delete second.sectionLooks['patch-default-ring-3'];
  let commands = 0;
  page.on('request', request => {
    if (request.method() === 'POST' && /^https?:\/\/(?:lightweaver\.local|192\.168\.|10\.)/.test(request.url())) commands += 1;
  });
  await openStackProject(page, 'stack-body-selection', [first, second, stale], true);
  const library = page.getByRole('tablist', { name: 'Lighting library' });
  const patternsTab = library.getByRole('tab', { name: 'Patterns' });
  const stacksTab = library.getByRole('tab', { name: /Project stacks/ });
  await expect(patternsTab).toHaveAttribute('tabindex', '0');
  await patternsTab.press('End');
  await expect(stacksTab).toBeFocused();
  await expect(stacksTab).toHaveAttribute('aria-selected', 'true');
  await expect(library.getByRole('tab', { name: 'Patterns' })).toHaveAttribute('tabindex', '-1');
  await expect(page.getByRole('tabpanel', { name: 'Project stacks' })).toBeVisible();

  const card = (id: string) => page.locator(`[data-stack-id="${id}"]`);
  const firstButton = card(first.id).getByRole('button', { name: `Select ${first.label}` });
  const secondButton = card(second.id).getByRole('button', { name: `Select ${second.label}` });
  await card(first.id).getByRole('button', { name: `Edit ${first.label}`, exact: true }).click();
  await page.getByTestId('look-name').fill('Copper draft');
  await card(first.id).click({ position: { x: 3, y: 3 } });
  await expect(page.getByTestId('look-name')).toHaveValue('Copper draft');
  await expect(firstButton).toHaveAttribute('aria-pressed', 'true');
  await card(stale.id).getByRole('button', { name: `Update sections for ${stale.label}` }).click();
  await expect(page.getByTestId('look-name')).toHaveValue('Copper draft');
  await expect(firstButton).toHaveAttribute('aria-pressed', 'true');

  await card(second.id).locator('.project-stack-thumbnail').first().click();
  await expect(secondButton).toHaveAttribute('aria-pressed', 'true');
  await expect(secondButton).toBeFocused();
  await expect(page.getByTestId('stack-save-bar')).toHaveCount(0);
  await card(first.id).getByRole('button', { name: `Add ${first.label} to playlist`, exact: true }).click();
  await expect(card(first.id).getByRole('status', { name: 'In playlist' })).toBeVisible();
  await expect(secondButton).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('stack-save-bar')).toHaveCount(0);

  await card(first.id).getByRole('button', { name: `Preview ${first.label}`, exact: true }).click();
  await expect(firstButton).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('stack-save-bar')).toHaveCount(0);
  await card(first.id).getByRole('button', { name: `Edit ${first.label}`, exact: true }).click();
  await expect(page.getByTestId('look-name')).toHaveValue('Copper draft');
  await expect(page.getByTestId('look-save-status')).toHaveText('Unsaved look changes');
  await secondButton.press('Space');
  await expect(secondButton).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('stack-save-bar')).toHaveCount(0);
  await stacksTab.press('ArrowLeft');
  await expect(patternsTab).toBeFocused();
  await expect(patternsTab).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tabpanel', { name: 'Patterns' })).toBeVisible();
  expect(commands).toBe(0);
});

test('opening a saved look on a phone keeps its preview and save action in view', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openStackProject(page, 'phone-look-preview', [namedLook('amber-tides', 'Amber Tides')], true);
  await editStack(page, 'Amber Tides');

  const piece = page.getByTestId('pattern-piece-preview');
  await expect(piece).toHaveAttribute('data-preview-mode', 'piece');
  await expect(piece.locator('canvas')).toBeInViewport({ ratio: 0.9 });
  await expect(page.getByTestId('look-save-preset')).toBeInViewport({ ratio: 0.9 });
  await expect(page.getByTestId('section-target-patch-default-outer-circle').locator('.pm-section-palette'))
    .toHaveAttribute('data-pattern-id', 'aurora');
  await expect(page.getByTestId('section-target-patch-default-inner-circle').locator('.pm-section-palette'))
    .toHaveAttribute('data-pattern-id', 'ocean');

  await page.getByLabel('Preview target').selectOption('patch-default-inner-circle');
  await expect(piece).toHaveAttribute('data-preview-mode', 'strip');
  await expect(piece).toHaveAttribute('data-preview-patterns', 'ocean');
  await page.getByRole('button', { name: 'On my piece' }).click();
  await expect(piece).toHaveAttribute('data-preview-mode', 'piece');
});

test('a Lab-only saved look opens the Lab directly from its preview', async ({ page }) => {
  const saved = { ...namedLook('lab-nocturne', 'Lab Nocturne'), projectOnly: true };
  await openStackProject(page, 'lab-only-preview', [saved], true);
  await editStack(page, saved.label);
  const preview = page.getByTestId('pattern-piece-preview');
  await expect(preview.locator('canvas')).toHaveCount(0);
  await preview.getByRole('button', { name: 'Preview in Lab' }).click();
  await expect(page).toHaveURL(/screen=pattern-lab/);
  await expect(page.getByTestId('pattern-lab-draft-name')).toHaveValue(saved.label);
});

test('chip selection stays local while Preview, Edit, and Add remain explicit', async ({ page }) => {
  const project = createDefaultProject();
  project.id = 'project-stack-chip-actions';
  const saved = namedLook('calm-stack', 'Calm stack');
  delete saved.sectionLooks['patch-default-ring-3'];
  project.devices.standaloneController.looks = [saved];
  project.devices.standaloneController.activeLookId = '';
  await page.addInitScript(value => localStorage.setItem('lw_autosave_v3', JSON.stringify(value)), project);
  let previewRequests = 0;
  await page.route(/^https?:\/\/(?:lightweaver\.local|192\.168\.|10\.)/, route => { previewRequests += 1; return route.abort(); });
  await page.goto('/#screen=pattern', { waitUntil: 'domcontentloaded' });
  await page.getByRole('tab', { name: /Project stacks/ }).click();
  const chip = page.getByTestId('project-stack-card').filter({ hasText: 'Calm stack' });
  await expect(chip.locator('.project-stack-thumbnail')).toHaveCount(2);
  await expect(chip.getByRole('img', { name: 'Inner circle: Ocean' })).toBeVisible();
  const actions = chip.locator('.project-stack-card-actions > button');
  const desktopBoxes = await Promise.all([0, 1, 2].map(index => actions.nth(index).boundingBox()));
  expect(desktopBoxes.every(box => box && Math.abs(box.y - desktopBoxes[0]!.y) < 2 && box.height <= 32)).toBe(true);
  const before = await page.evaluate(() => window.scrollY);
  const requestsBeforeSelect = previewRequests;
  await chip.getByRole('button', { name: 'Select Calm stack' }).click();
  await expect(chip.getByRole('button', { name: 'Select Calm stack' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('stack-save-bar')).toHaveCount(0);
  expect(await page.evaluate(() => window.scrollY)).toBe(before);
  expect(previewRequests).toBe(requestsBeforeSelect);
  await chip.getByRole('button', { name: 'Preview Calm stack' }).click();
  await expect(page.getByTestId('stack-save-bar')).toHaveCount(0);
  expect(previewRequests).toBe(requestsBeforeSelect);
  await chip.getByRole('button', { name: 'Add Calm stack to playlist' }).click();
  await expect(chip.getByRole('status', { name: 'In playlist' })).toContainText('Playlist');
  await expect.poll(async () => {
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}'));
    return stored.devices.standaloneController.playlist.filter((item: any) => item.lookId === saved.id).length;
  }).toBe(1);
  await chip.getByRole('button', { name: 'Edit Calm stack' }).click();
  await expect(page.getByTestId('stack-save-bar')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  const phoneBoxes = await Promise.all([
    chip.getByRole('button', { name: 'Preview Calm stack' }).boundingBox(),
    chip.getByRole('button', { name: 'Edit Calm stack' }).boundingBox(),
    chip.getByRole('status', { name: 'In playlist' }).boundingBox(),
  ]);
  expect(phoneBoxes.every(box => box && Math.abs(box.y - phoneBoxes[0]!.y) < 2 && box.height <= 32)).toBe(true);
  const cardBox = await chip.boundingBox();
  expect(phoneBoxes.every(box => box && box.x >= cardBox!.x && box.x + box.width <= cardBox!.x + cardBox!.width)).toBe(true);
  expect(await chip.locator('.project-stack-card-actions').evaluate(row =>
    [...row.children].every(control => control.scrollWidth <= control.clientWidth + 1))).toBe(true);
});

test('section choices save as a named project stack outside built-in patterns', async ({ page }) => {
  const project = createDefaultProject();
  project.id = 'project-stack-patterns-test';
  await page.addInitScript(saved => localStorage.setItem('lw_autosave_v3', JSON.stringify(saved)), project);
  await page.route(/^https?:\/\/(?:lightweaver\.local|192\.168\.|10\.)/, route => route.abort());
  await page.goto('/#screen=pattern', { waitUntil: 'domcontentloaded' });
  await newStack(page);
  await backToPatterns(page);
  await page.getByTestId('section-target-patch-default-outer-circle').click();
  await page.locator('.pm-cards .pmcard[data-pattern-id="fire"]').click();
  await page.getByTestId('section-target-patch-default-inner-circle').click();
  await page.locator('.pm-cards .pmcard[data-pattern-id="ocean"]').click();
  await returnToStackEditor(page);
  await page.getByTestId('look-name').fill('Ember garden');
  await page.getByTestId('look-save-preset').click();
  await expect(page.getByTestId('look-save-status')).toContainText('Saved');
  await page.getByRole('tab', { name: /Project stacks/ }).click();
  const stack = page.getByTestId('project-stack-card').filter({ hasText: 'Ember garden' });
  await expect(stack).toBeVisible();
  await expect(page.getByTestId('stack-save-bar')).toContainText('Outer circle');
  await expect(page.getByTestId('stack-save-bar')).toContainText('Fire');
  await expect(page.getByTestId('stack-save-bar')).toContainText('Inner circle');
  await expect(page.getByTestId('stack-save-bar')).toContainText('Ocean');
  await page.getByRole('tab', { name: 'Patterns', exact: true }).click();
  await expect(page.locator('.pm-cards .pmcard[data-pattern-id="fire"]')).toBeVisible();
  await expect(page.getByTestId('project-stack-card')).toHaveCount(0);
});

test('Save and add records one stack playlist reference', async ({ page }) => {
  const project = createDefaultProject();
  project.id = 'project-stack-save-add-test';
  await page.addInitScript(saved => localStorage.setItem('lw_autosave_v3', JSON.stringify(saved)), project);
  await page.route(/^https?:\/\/(?:lightweaver\.local|192\.168\.|10\.)/, route => route.abort());
  await page.goto('/#screen=pattern', { waitUntil: 'domcontentloaded' });
  await newStack(page);
  await page.getByTestId('look-name').fill('First stack');
  await page.getByTestId('stack-save-add').click();
  await expect(page.getByTestId('look-save-status')).toContainText('Saved');
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}'));
  const look = saved.devices.standaloneController.looks.find((item: any) => item.label === 'First stack');
  expect(look).toBeTruthy();
  expect(saved.devices.standaloneController.playlist.filter((item: any) => item.type === 'combo' && item.lookId === look.id)).toHaveLength(1);
});

test('a stack already in the playlist offers Arrange instead of adding again', async ({ page }) => {
  const project = createDefaultProject();
  project.id = 'stack-already-in-playlist';
  project.devices.standaloneController.looks = [namedLook('stack-used', 'Used stack')];
  project.devices.standaloneController.activeLookId = 'stack-used';
  project.devices.standaloneController.playlist = [{ id: 'combo-used', type: 'combo', lookId: 'stack-used', label: 'Used stack', enabled: true }];
  await page.addInitScript(saved => localStorage.setItem('lw_autosave_v3', JSON.stringify(saved)), project);
  await page.route(/^https?:\/\/(?:lightweaver\.local|192\.168\.|10\.)/, route => route.abort());
  await page.goto('/#screen=pattern', { waitUntil: 'domcontentloaded' });
  await editStack(page, 'Used stack');
  await expect(page.getByTestId('look-save-preset')).toHaveText('Update look in project');
  await expect(page.getByTestId('stack-save-add')).toHaveCount(0);
  await page.getByTestId('stack-arrange-playlist').click();
  await expect(page).toHaveURL(/#screen=playlist/);
});

test('drafts stay attached to their stack when switching and reloading', async ({ page }) => {
  await openStackProject(page, 'stack-draft-isolation', [namedLook('stack-one', 'One'), namedLook('stack-two', 'Two')]);
  await page.getByTestId('section-target-patch-default-outer-circle').click();
  await page.locator('.pm-cards .pmcard[data-pattern-id="fire"]').click();
  await expect(page.getByTestId('section-pattern-patch-default-outer-circle')).toContainText('Fire');
  await page.getByRole('tab', { name: /Project stacks/ }).click();
  await page.getByTestId('project-stack-card').filter({ hasText: 'Two' }).getByRole('button', { name: /^Edit / }).click();
  await expect(page.getByTestId('look-name')).toHaveValue('Two');
  await page.getByTestId('project-stack-card').filter({ has: page.locator('.project-stack-card-head strong').filter({ hasText: /^One$/ }) }).getByRole('button', { name: /^Edit / }).click();
  await expect(page.getByTestId('section-pattern-patch-default-outer-circle')).toContainText('Fire');
  await expect(page.getByTestId('look-save-status')).toContainText('Unsaved');
  await page.reload();
  await expect(page.getByTestId('section-pattern-patch-default-outer-circle')).toContainText('Fire');
});

test('stack editor keeps tuning and secondary actions directly visible', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openStackProject(page, 'stack-editor-focus', [namedLook('stack-one', 'One')]);
  await editStack(page, 'One');
  await expect(page.getByTestId('look-name')).toBeVisible();
  await expect(page.getByTestId('look-save-preset')).toBeVisible();
  await expect(page.getByTestId('stack-save-add')).toBeVisible();
  await expect(page.getByTestId('look-brightness-slider')).toBeInViewport();
  await expect(page.getByTestId('stack-save-bar')).toContainText('Outer circle');
  await expect(page.getByTestId('look-save-as-new')).toBeVisible();
  await expect(page.getByTestId('stack-revert')).toBeVisible();
  await expect(page.getByTestId('look-delete')).toBeVisible();
  await expect(page.getByTestId('stack-more-actions')).toHaveCount(0);
});

test('duplicate, revert and delete undo keep separate identities', async ({ page }) => {
  await openStackProject(page, 'stack-lifecycle', [namedLook('stack-one', 'One')]);
  await editStack(page, 'One');
  await page.getByRole('button', { name: 'Duplicate look' }).click();
  await expect(page.getByTestId('project-stack-card')).toHaveCount(2);
  await expect(page.getByTestId('look-name')).toHaveValue('One 2');
  await page.getByTestId('section-target-patch-default-outer-circle').click();
  await backToPatterns(page);
  await page.locator('.pm-cards .pmcard[data-pattern-id="fire"]').click();
  await returnToStackEditor(page);
  await page.getByTestId('stack-revert').click();
  await expect(page.getByTestId('section-pattern-patch-default-outer-circle')).not.toContainText('Fire');
  await page.getByTestId('look-delete').click();
  await expect(page.getByTestId('project-stack-card')).toHaveCount(1);
  await page.getByTestId('look-delete-undo').click();
  await expect(page.getByTestId('project-stack-card')).toHaveCount(2);
  const ids = await page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}').devices.standaloneController.looks.map((item: any) => item.id));
  expect(new Set(ids).size).toBe(2);
});

test('renaming and deleting another stack preserve this stack draft through Undo and reload', async ({ page }) => {
  await openStackProject(page, 'stack-unrelated-draft', [namedLook('stack-a', 'A'), namedLook('stack-b', 'B')]);
  await page.getByTestId('section-target-patch-default-outer-circle').click();
  await page.locator('.pm-cards .pmcard[data-pattern-id="fire"]').click();
  await expect(page.getByTestId('section-pattern-patch-default-outer-circle')).toContainText('Fire');
  await page.getByRole('tab', { name: /Project stacks/ }).click();
  await page.getByTestId('project-stack-card').getByRole('button', { name: 'Edit B' }).click();
  await page.getByTestId('look-name').fill('B renamed');
  await page.getByTestId('look-rename').click();
  await expect(page.getByTestId('section-pattern-patch-default-outer-circle')).toContainText('Aurora');
  await page.getByTestId('look-delete').click();
  await page.getByTestId('look-delete-undo').click();
  await page.reload();
  await page.getByRole('tab', { name: /Project stacks/ }).click();
  await page.getByTestId('project-stack-card').getByRole('button', { name: 'Edit A' }).click();
  await expect(page.getByTestId('look-name')).toHaveValue('A');
  await expect(page.getByTestId('section-pattern-patch-default-outer-circle')).toContainText('Fire');
});

test('copy to selected sections is a draft and can be undone', async ({ page }) => {
  await openStackProject(page, 'stack-copy');
  await page.getByTestId('section-target-patch-default-outer-circle').click();
  await page.locator('.pm-cards .pmcard[data-pattern-id="fire"]').click();
  await page.getByTestId('stack-copy-open').click();
  await page.getByTestId('stack-copy-panel').getByLabel('Inner circle').check();
  await page.getByTestId('stack-copy-panel').getByRole('button', { name: 'Copy settings' }).click();
  await expect(page.getByTestId('section-pattern-patch-default-inner-circle')).toContainText('Fire');
  await newStack(page);
  await page.getByTestId('stack-copy-undo').click();
  await expect(page.getByTestId('section-pattern-patch-default-inner-circle')).not.toContainText('Fire');
});

test('a changed section map blocks saving and can be corrected directly in the stack editor', async ({ page }) => {
  const broken = { ...namedLook('stack-needs-review', 'Ember trail'), sectionLooks: { 'section-that-no-longer-exists': { patternId: 'fire' } } };
  await openStackProject(page, 'stack-review', [broken]);
  await editStack(page, broken.label);
  const correction = page.getByTestId('stack-review');
  await expect(correction).toBeVisible();
  await expect(page.getByTestId('look-save-preset')).toBeDisabled();
  await expect(page.getByTestId('stack-save-add')).toBeDisabled();
  await page.getByRole('button', { name: 'Close look editor' }).click();
  await expect(correction).toHaveCount(0);
  const saved = page.getByTestId('project-stack-card').filter({ hasText: broken.label });
  await expect(saved.getByRole('button', { name: `Update sections for ${broken.label}` })).toBeVisible();
  await saved.getByRole('button', { name: `Edit ${broken.label}`, exact: true }).click();
  await correction.getByRole('button', { name: `Update sections for ${broken.label}` }).click();
  await expect(correction).toHaveCount(0);
  await expect(page.getByTestId('look-save-preset')).toBeEnabled();
});

test('a saved library card can update stale sections without opening its editor', async ({ page }) => {
  const project = createDefaultProject();
  project.id = 'playlist-stack-needs-section-review';
  const look = {
    ...namedLook('outdated-stack', 'Old arrangement'),
    sectionLooks: { 'section-that-no-longer-exists': { patternId: 'fire' } },
  };
  project.devices.standaloneController.looks = [look];
  project.devices.standaloneController.playlist = [
    { id: 'combo-outdated', type: 'combo', lookId: look.id, label: look.label, enabled: true },
  ];
  await page.addInitScript(saved => localStorage.setItem('lw_autosave_v3', JSON.stringify(saved)), project);
  await page.route(/^https?:\/\/(?:lightweaver\.local|192\.168\.|10\.)/, route => route.abort());
  await page.goto('/#screen=pattern');

  await page.getByRole('tab', { name: /Project stacks/ }).click();
  const libraryCard = page.getByTestId('project-stack-card').filter({ hasText: look.label });
  await expect(page.getByTestId('stack-save-bar')).toHaveCount(0);
  await libraryCard.getByRole('button', { name: `Update sections for ${look.label}` }).click();
  await expect(page.getByTestId('pattern-install-blockers')).toHaveCount(0);
  await expect(libraryCard.getByRole('button', { name: `Edit ${look.label}`, exact: true })).toBeVisible();
  await expect(page.getByTestId('stack-save-bar')).toHaveCount(0);
});

test('failed browser persistence keeps the stack draft and offers retry', async ({ page }) => {
  await openStackProject(page, 'stack-quota-retry');
  await newStack(page);
  await backToPatterns(page);
  await page.getByTestId('section-target-patch-default-outer-circle').click();
  await page.locator('.pm-cards .pmcard[data-pattern-id="fire"]').click();
  await returnToStackEditor(page);
  await page.getByTestId('look-name').fill('Quota trial');
  await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    (window as any).__restoreStorageWrite = () => { Storage.prototype.setItem = original; };
    Storage.prototype.setItem = function (key, value) {
      if (key === 'lw_autosave_v3') throw new DOMException('Quota exceeded', 'QuotaExceededError');
      return original.call(this, key, value);
    };
  });
  await page.getByTestId('look-save-preset').click();
  await expect(page.getByTestId('look-save-status')).toContainText('Could not save');
  await expect(page.getByTestId('section-pattern-patch-default-outer-circle')).toContainText('Fire');
  await page.evaluate(() => (window as any).__restoreStorageWrite());
  await page.getByTestId('stack-save-retry').click();
  await expect(page.getByTestId('look-save-status')).toContainText('Saved');
});

test('ten project stacks fit desktop and phone without horizontal overflow', async ({ page }) => {
  await openStackProject(page, 'stack-visual-density', Array.from({ length: 10 }, (_, index) => {
    const look = namedLook(`stack-${index + 1}`, `Stack ${String(index + 1).padStart(2, '0')}`);
    delete look.sectionLooks['patch-default-ring-3'];
    return look;
  }), true);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByRole('tab', { name: /Project stacks/ }).click();
  await expect(page.getByTestId('project-stack-card')).toHaveCount(10);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(2);
  await page.screenshot({ path: '/tmp/lightweaver-stacks-patterns-desktop.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByTestId('project-stack-card').first().scrollIntoViewIfNeeded();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(2);
  await expect(page.getByTestId('project-stack-card').first().getByRole('button', { name: /^Edit / })).toBeVisible();
  await page.getByTestId('project-stack-card').first().getByRole('button', { name: /^Edit / }).click();
  const saveBox = await page.getByTestId('stack-save-bar').boundingBox();
  const deleteBox = await page.getByTestId('look-delete').boundingBox();
  expect(saveBox && deleteBox && deleteBox.x >= saveBox.x - 1 && deleteBox.x + deleteBox.width <= saveBox.x + saveBox.width + 1).toBe(true);
  await page.screenshot({ path: '/tmp/lightweaver-stacks-patterns-phone.png' });
});

test('ten saved stack chips wrap and keep the open editor near the artwork', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openStackProject(page, 'stack-compact-density', Array.from({ length: 10 }, (_, index) => {
    const look = namedLook(`compact-${index}`, `Garden ${index + 1}`);
    delete look.sectionLooks['patch-default-ring-3'];
    return look;
  }), true);
  await page.getByRole('tab', { name: /Project stacks/ }).click();
  const chips = page.getByTestId('project-stack-card');
  await expect(chips).toHaveCount(10);
  // Looks are cards that show the artwork in their colours, laid out in rows.
  const first = await chips.nth(0).boundingBox();
  const second = await chips.nth(1).boundingBox();
  expect(first && second && Math.abs(first.y - second.y) < 3 && second.x > first.x).toBe(true);
  expect((await chips.first().locator('.look-artwork').boundingBox())?.height).toBeGreaterThanOrEqual(60);
  await expect(chips.first().locator('.project-stack-thumbnail')).toHaveCount(2);
  await chips.first().getByRole('button', { name: /^Edit / }).click();
  const editor = page.getByTestId('stack-save-bar');
  await expect(editor).toBeVisible();
  const canvas = await page.getByTestId('pattern-piece-preview').boundingBox();
  const editorBox = await editor.boundingBox();
  const savedLook = await chips.first().boundingBox();
  // The open editor sits beside the artwork and above the looks it belongs to.
  expect(canvas && editorBox && savedLook && editorBox.x + editorBox.width <= canvas.x
    && editorBox.y + editorBox.height <= savedLook.y).toBe(true);
  await expect(editor).toBeInViewport();
  await page.setViewportSize({ width: 390, height: 844 });
  const phoneFirst = await chips.nth(0).boundingBox();
  const phoneSecond = await chips.nth(1).boundingBox();
  const phoneThird = await chips.nth(2).boundingBox();
  expect(phoneFirst && phoneSecond && phoneThird && Math.abs(phoneFirst.y - phoneSecond.y) < 3 && phoneSecond.x > phoneFirst.x && phoneThird.y > phoneFirst.y).toBe(true);
  expect(phoneFirst!.width).toBeLessThanOrEqual(190);
  expect(await chips.first().locator('.project-stack-card-actions').evaluate(row =>
    [...row.children].every(control => control.scrollWidth <= control.clientWidth + 1))).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(2);
});

test('New stack saves a separate full-section snapshot without overwriting the source', async ({ page }) => {
  await openStackProject(page, 'stack-new-from-saved', [namedLook('source-stack', 'Source stack')], true);
  await expect(page.getByTestId('section-pattern-patch-default-inner-circle')).toContainText('Ocean');
  await page.getByTestId('section-target-patch-default-outer-circle').click();
  await page.locator('.pm-cards .pmcard[data-pattern-id="fire"]').click();
  await page.getByTestId('stack-new').click();
  await expect(page.getByTestId('look-name')).toHaveValue('');
  await page.getByTestId('look-name').fill('Second garden');
  await page.getByTestId('look-save-preset').click();
  await expect(page.getByTestId('look-save-status')).toContainText('Saved');
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}').devices.standaloneController);
  expect(saved.looks).toHaveLength(2);
  expect(saved.looks.find(look => look.id === 'source-stack')?.sectionLooks['patch-default-outer-circle']?.patternId).toBe('aurora');
  const created = saved.looks.find(look => look.label === 'Second garden');
  expect(created.id).not.toBe('source-stack');
  expect(created.sectionLooks['patch-default-outer-circle'].patternId).toBe('fire');
  expect(created.sectionLooks['patch-default-inner-circle'].patternId).toBe('ocean');
  await editStack(page, 'Source stack');
  await expect(page.getByTestId('section-pattern-patch-default-outer-circle')).toContainText('Fire');
});

test('opening a saved chip before New captures that stack instead of the untouched blank slot', async ({ page }) => {
  const project = createDefaultProject();
  project.id = 'stack-new-after-untouched-blank';
  const source = namedLook('source', 'Source');
  delete source.sectionLooks['patch-default-ring-3'];
  project.devices.standaloneController.looks = [source];
  project.devices.standaloneController.activeLookId = '';
  await page.addInitScript(saved => localStorage.setItem('lw_autosave_v3', JSON.stringify(saved)), project);
  await page.route(/^https?:\/\/(?:lightweaver\.local|192\.168\.|10\.)/, route => route.abort());
  await page.goto('/#screen=pattern', { waitUntil: 'domcontentloaded' });
  await editStack(page, 'Source');
  await expect(page.getByTestId('section-pattern-patch-default-inner-circle')).toContainText('Ocean');
  await page.getByTestId('stack-new').click();
  await page.getByTestId('look-name').fill('Copied source');
  await page.getByTestId('look-save-preset').click();
  await expect.poll(async () => page.evaluate(() => {
    const looks = JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}').devices?.standaloneController?.looks || [];
    return looks.find(look => look.label === 'Copied source')?.sectionLooks?.['patch-default-inner-circle']?.patternId;
  })).toBe('ocean');
});

test('saved stack chips sit side by side and toggle one inline editor', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openStackProject(page, 'stack-chip-expand', [namedLook('one', 'One'), namedLook('two', 'Two')]);
  await page.getByRole('tab', { name: /Project stacks/ }).click();
  const chips = page.getByTestId('project-stack-card');
  const first = await chips.nth(0).boundingBox();
  const second = await chips.nth(1).boundingBox();
  expect(first && second && Math.abs(first.y - second.y) < 3 && second.x > first.x).toBe(true);
  await chips.nth(1).getByRole('button', { name: 'Edit Two' }).click();
  await expect(page.getByTestId('stack-save-bar')).toBeVisible();
  await expect(page.getByTestId('look-name')).toHaveValue('Two');
  await chips.nth(1).getByRole('button', { name: 'Select Two' }).click();
  await expect(page.getByTestId('stack-save-bar')).toHaveCount(0);
});

test('unfinished new stack restores every section after opening another chip and reloading', async ({ page }) => {
  const source = namedLook('source', 'Source');
  delete source.sectionLooks['patch-default-ring-3'];
  await openStackProject(page, 'stack-new-draft-resume', [source], true);
  await newStack(page);
  await backToPatterns(page);
  await page.getByTestId('section-target-patch-default-outer-circle').click();
  await page.locator('.pm-cards .pmcard[data-pattern-id="fire"]').click();
  await page.getByRole('tab', { name: /Project stacks/ }).click();
  await page.getByTestId('project-stack-card').getByRole('button', { name: 'Edit Source' }).click();
  await page.reload();
  await expect(page.getByTestId('stack-new')).toContainText('Resume new draft');
  await page.getByTestId('stack-new').click();
  await expect(page.getByTestId('section-pattern-patch-default-outer-circle')).toContainText('Fire');
  await expect(page.getByTestId('section-pattern-patch-default-inner-circle')).toContainText('Ocean');
});

test('returning a setting to its saved value clears dirty state with a canonical section key', async ({ page }) => {
  const project = createDefaultProject();
  project.id = 'canonical-look-dirty';
  project.layout.starterPending = false;
  const board = project.layout.patchBoard;
  const originalId = board.patches[0].id;
  const liveId = 'patch-Outer_Ring';
  board.patches[0].id = liveId;
  for (const chain of board.chains) chain.rowIds = chain.rowIds.map(id => id === originalId ? liveId : id);
  const defaultLook = project.devices.standaloneController.defaultLook;
  project.devices.standaloneController.looks = [{
    id: 'canonical', label: 'Copper rings', sectionSnapshotVersion: 1, defaultLook,
    sectionLooks: {
      'patch-outer-ring': { ...defaultLook, patternId: 'fire', customHue: 72 },
      'patch-default-inner-circle': defaultLook,
    },
  }];
  await page.addInitScript(saved => localStorage.setItem('lw_autosave_v3', JSON.stringify(saved)), project);
  await page.route(/^https?:\/\/(?:lightweaver\.local|192\.168\.|10\.)/, route => route.abort());
  await page.goto('/#screen=pattern');
  await editStack(page, 'Copper rings');
  await expect(page.getByTestId('look-name')).toHaveValue('Copper rings');
  await page.getByTestId('section-target-patch-Outer_Ring').click();
  const hue = page.getByTestId('look-hue-slider');
  await expect(hue).toHaveValue('72');
  await expect(page.getByTestId('pattern-tuning-scope')).toContainText('Tune · Outer circle');
  await expect(page.getByTestId('pattern-tuning-scope')).toContainText('Fire');
  await hue.press('ArrowRight');
  await expect(hue).toHaveValue('73');
  await expect(page.getByTestId('look-save-status')).toContainText('Unsaved');
  await hue.press('ArrowLeft');
  await expect(hue).toHaveValue('72');
  const status = page.getByTestId('look-save-status');
  await expect(status).toBeVisible();
  await expect(status).toHaveText('Saved in project');
});
