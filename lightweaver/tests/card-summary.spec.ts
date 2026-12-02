// The "this is your card" summary: one popover on the footer chip that names the
// card, its firmware and the project it plays. Practice card, Fast timing: this
// is wording, routing and open/close rules, not timing.
import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { createCardSimulator, readyInstallProject } from './harness/cardSimulator';
import { LAYOUT_BACKUP_CARD_STATE, cardState } from './harness/cardStates';

test.describe.configure({ timeout: 120000 });

const release = JSON.parse(await readFile(new URL('../public/firmware/release-manifest.json', import.meta.url), 'utf8'));
const CARD_ID = 'lw-b0fe81f64f7c';

const onRelease = { buildId: release.buildId, buildNumber: release.buildNumber, firmwareVersion: release.firmwareVersion };
const olderRelease = { buildId: 'a'.repeat(40), buildNumber: release.buildNumber - 4, firmwareVersion: release.firmwareVersion };

const REMEMBER_CARD = ({ id, firmwareVersion, buildId }: Record<string, string>) => {
  if (window !== window.top) return;
  localStorage.setItem('lw_card_identity_v1', JSON.stringify({ version: 1, id, firmwareVersion, buildId }));
  localStorage.setItem('lw_card_host', 'lightweaver.local');
  localStorage.setItem('lw_chip_card_host', 'lightweaver.local');
};

// A card holding the same project Studio has open (it matches).
async function matchingCard(page: any, firmware: Record<string, unknown>) {
  const spec = { ...cardState('installed-match'), ...firmware } as any;
  const card = createCardSimulator(spec, { cardId: CARD_ID });
  await card.install(page);
  await readyInstallProject(page, project => { project.id = spec.projectId; project.name = spec.projectName; });
  return card;
}

// A card holding Gallery Lotus (offline copy on the card) while Studio has another project open.
async function differingCard(page: any, firmware: Record<string, unknown>) {
  const spec = { ...LAYOUT_BACKUP_CARD_STATE, ...firmware } as any;
  const card = createCardSimulator(spec, { cardId: CARD_ID });
  await card.install(page);
  await readyInstallProject(page, project => { project.id = 'lwproj-test-strip'; project.name = 'Test Strip'; });
  return card;
}

async function openAt(page: any, card: any, hash: string) {
  await page.addInitScript(REMEMBER_CARD, { id: card.state.cardId, firmwareVersion: card.state.firmwareVersion, buildId: card.state.buildId });
  await page.goto(`/${hash}`, { waitUntil: 'domcontentloaded' });
  await page.reload({ waitUntil: 'domcontentloaded' });
}

const chip = (page: any) => page.getByTestId('card-project-chip');
const summary = (page: any) => page.getByTestId('card-summary');

test('the chip opens and closes the summary on Layout, and Escape and an outside click close it', async ({ page }) => {
  const card = await matchingCard(page, onRelease);
  await openAt(page, card, '#screen=layout');
  await expect(chip(page)).toBeVisible({ timeout: 40000 });
  await expect(summary(page)).toHaveCount(0);

  await chip(page).click();
  await expect(summary(page)).toBeVisible();
  await expect(chip(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(summary(page)).toHaveAttribute('role', 'dialog');
  await expect(page.getByTestId('card-summary-name')).toHaveText('Card 4f7c');
  await expect(page.getByTestId('card-summary-id')).toHaveText(CARD_ID);
  await expect(page.getByTestId('card-summary-firmware')).toContainText(`Firmware ${release.firmwareVersion}, build ${release.buildNumber}`);
  await expect(page.getByTestId('card-summary-firmware-verdict')).toHaveText('Up to date');
  await expect(page.getByTestId('card-summary-project')).toContainText('is on this card');
  // Nothing to do: no buttons except the quiet Manage cards link.
  await expect(page.getByTestId('card-summary-update')).toHaveCount(0);
  await expect(page.getByTestId('card-summary-project-primary')).toHaveCount(0);

  await chip(page).click();
  await expect(summary(page)).toHaveCount(0);

  await chip(page).click();
  await expect(summary(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(summary(page)).toHaveCount(0);
  await expect(chip(page)).toBeFocused();

  await chip(page).click();
  await expect(summary(page)).toBeVisible();
  await page.mouse.click(300, 300);
  await expect(summary(page)).toHaveCount(0);
});

test('the summary uses the label from the card picker when there is one', async ({ page }) => {
  const card = await matchingCard(page, onRelease);
  await page.addInitScript(id => { localStorage.setItem(`lw_card_picker_label_v1:${id}`, 'Hall lotus'); }, CARD_ID);
  await openAt(page, card, '#screen=layout');
  await chip(page).click();
  await expect(page.getByTestId('card-summary-name')).toHaveText('Hall lotus');
  await expect(page.getByTestId('card-summary-id')).toHaveText(CARD_ID);
});

test('a differing project alone does not open it on Card Home; the dot does, and a click shows the project action', async ({ page }) => {
  const card = await differingCard(page, onRelease);
  await openAt(page, card, '#screen=card');
  // Card Home already carries the project line and its buttons.
  await expect(page.getByTestId('card-summary-dot')).toBeVisible({ timeout: 40000 });
  await page.waitForTimeout(800);
  await expect(summary(page)).toHaveCount(0);

  await chip(page).click();
  await expect(page.getByTestId('card-summary-project')).toContainText('Gallery Lotus');
  // The offline copy is read a moment after connect; until then the link offers sign-in.
  await expect(page.getByTestId('card-summary-project-primary')).toHaveText(/^(Open the offline copy|Sign in)$/);
  await expect(page.getByTestId('card-summary-project-primary')).toHaveClass(/primary/);
  await expect(page.getByTestId('card-summary-update')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(summary(page)).toHaveCount(0);
});

test('it never opens by itself on Patterns; the chip shows a dot instead', async ({ page }) => {
  const card = await differingCard(page, onRelease);
  await openAt(page, card, '#screen=pattern');
  await expect(chip(page)).toBeVisible({ timeout: 40000 });
  await expect(page.getByTestId('card-summary-dot')).toBeVisible();
  await page.waitForTimeout(1000);
  await expect(summary(page)).toHaveCount(0);
  await chip(page).click();
  await expect(summary(page)).toBeVisible();
});

test('an older build shows Update ready as the one primary, and the separate update box stays away', async ({ page }) => {
  const card = await matchingCard(page, olderRelease);
  await openAt(page, card, '#screen=card');
  await expect(summary(page)).toBeVisible({ timeout: 40000 });
  await expect(page.getByTestId('card-summary-firmware')).toContainText(`build ${olderRelease.buildNumber}`);
  await expect(page.getByTestId('card-summary-firmware-verdict')).toHaveText(`Update ready: build ${release.buildNumber}`);
  await expect(page.getByTestId('card-summary-update')).toHaveText('Update card');
  await expect(page.getByTestId('card-summary-update')).toHaveClass(/primary/);
  await expect(page.getByText('Card update ready')).toHaveCount(0);
  await expect(page.getByTestId('card-update-prompt')).toHaveCount(0);
});

test('on a phone an older build never opens it by itself; the dot shows and a tap opens it', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const card = await matchingCard(page, olderRelease);
  await openAt(page, card, '#screen=card');
  await expect(page.getByTestId('card-summary-dot')).toBeVisible({ timeout: 40000 });
  await page.waitForTimeout(800);
  await expect(summary(page)).toHaveCount(0);
  await chip(page).click();
  await expect(page.getByTestId('card-summary-update')).toHaveText('Update card');
});

test('with an older build and a differing project, the project gets the primary and Update card steps down', async ({ page }) => {
  const card = await differingCard(page, olderRelease);
  await openAt(page, card, '#screen=card');
  await expect(summary(page)).toBeVisible({ timeout: 40000 });
  await expect(page.getByTestId('card-summary-project-primary')).toHaveClass(/primary/);
  await expect(page.getByTestId('card-summary-update')).not.toHaveClass(/primary/);
  await expect(summary(page).locator('button.primary')).toHaveCount(1);
});

test('Card Home carries one health line: project, firmware and online, with nothing stacked above it', async ({ page }) => {
  const card = await matchingCard(page, onRelease);
  await openAt(page, card, '#screen=card');
  const line = page.getByTestId('card-health-line');
  await expect(line).toBeVisible({ timeout: 40000 });
  await expect(page.getByTestId('card-health-project')).toHaveText('Project matches');
  await expect(page.getByTestId('card-health-firmware')).toHaveText('Firmware current');
  await expect(page.getByTestId('card-detected-state')).toHaveCount(0);
  await expect(line).toHaveCount(1);
});

test('the health line says Update available for an older build and Project differs for another project', async ({ page }) => {
  const card = await differingCard(page, olderRelease);
  await openAt(page, card, '#screen=card');
  await expect(page.getByTestId('card-health-line')).toBeVisible({ timeout: 40000 });
  await expect(page.getByTestId('card-health-project')).toHaveText('Project differs');
  await expect(page.getByTestId('card-health-project')).toHaveAttribute('data-tone', 'attention');
  await expect(page.getByTestId('card-health-firmware')).toHaveText('Update available');
});
