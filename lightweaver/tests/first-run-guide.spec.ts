// First run on a new computer: a browser holding only the untouched starter,
// with no card answering, is shown three short steps on Card Home. It is
// dismissable, never gates anything, and never returns once it is put away,
// or once the browser holds the owner's own work.
import { test, expect } from '@playwright/test';
import { createCardSimulator, readyInstallProject } from './harness/cardSimulator';
import { cardState, MATRIX_CARD_ID, MATRIX_BUILD_ID, MATRIX_FIRMWARE_VERSION } from './harness/cardStates';

const guide = (page: any) => page.getByTestId('first-run-guide');

test('a new computer with no card answering sees the guide, and putting it away is permanent', async ({ page }) => {
  await page.goto('/#screen=card', { waitUntil: 'domcontentloaded' });
  await expect(guide(page)).toBeVisible({ timeout: 30000 });
  await expect(guide(page)).toContainText('First time on this computer');
  await expect(page.getByTestId('first-run-sign-in')).toBeVisible();
  await expect(page.getByTestId('first-run-card')).toHaveAttribute('data-done', 'false');
  await expect(page.getByTestId('first-run-project')).toHaveAttribute('data-done', 'false');
  // One door to find the card, and it is an ordinary button.
  await expect(page.getByTestId('first-run-card-door')).toBeEnabled();

  await page.getByTestId('first-run-guide-dismiss').click();
  await expect(guide(page)).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('lw_first_run_guide_v1'))).toBe('done');

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('setup-progress')).toBeVisible({ timeout: 30000 });
  await expect(guide(page)).toHaveCount(0);
});

test('a browser that holds the owner’s own project never sees the guide', async ({ page }) => {
  await readyInstallProject(page, project => { project.name = 'My own piece'; });
  await page.goto('/#screen=card', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('setup-progress')).toBeVisible({ timeout: 30000 });
  await page.waitForTimeout(800);
  await expect(guide(page)).toHaveCount(0);
});

test('blocked storage leaves the guide showing and does not break the page', async ({ page }) => {
  await page.addInitScript(() => {
    const real = Storage.prototype.setItem;
    Storage.prototype.setItem = function setItem(key: string, value: string) {
      if (key === 'lw_first_run_guide_v1') throw new Error('blocked');
      return real.call(this, key, value);
    };
  });
  await page.goto('/#screen=card', { waitUntil: 'domcontentloaded' });
  await expect(guide(page)).toBeVisible({ timeout: 30000 });
  await page.getByTestId('first-run-guide-dismiss').click();
  await expect(guide(page)).toHaveCount(0);
});

test('a fresh browser meeting a card that holds a project picks it up and the guide goes away', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const card = createCardSimulator(cardState('playing'));
  await card.install(page);
  await page.addInitScript(({ id, firmwareVersion, buildId }) => {
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({ version: 1, id, firmwareVersion, buildId }));
    localStorage.setItem('lw_card_host', 'lightweaver.local');
    localStorage.setItem('lw_chip_card_host', 'lightweaver.local');
  }, { id: MATRIX_CARD_ID, firmwareVersion: MATRIX_FIRMWARE_VERSION, buildId: MATRIX_BUILD_ID });
  await page.goto('/#screen=card', { waitUntil: 'domcontentloaded' });
  await expect.poll(() => page.evaluate(() => {
    try { return JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}')?.id || ''; } catch { return ''; }
  }), { timeout: 25000 }).toBe('lwproj-matrix-piece');
  await expect(guide(page)).toHaveCount(0);
});

test('the sign-in step opens Google sign-in, not the old library login that answers 401 to a signed-out owner', async ({ page }) => {
  const visited: string[] = [];
  await page.route('**/api/library/login**', route => { visited.push('library/login'); return route.fulfill({ status: 401, body: '{}' }); });
  await page.route('**/api/account/google/start**', route => {
    visited.push('google/start');
    return route.fulfill({ status: 200, contentType: 'text/html', body: '<p>google</p>' });
  });
  await page.goto('/#screen=card', { waitUntil: 'domcontentloaded' });
  await expect(guide(page)).toBeVisible({ timeout: 30000 });
  await page.getByTestId('first-run-sign-in-door').click();
  await expect.poll(() => visited).toEqual(['google/start']);
  // The screen to come back to is kept for the return from Google.
  expect(await page.evaluate(() => sessionStorage.getItem('lw_studio_google_return_v1'))).toContain('#screen=card');
});
