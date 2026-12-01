// The card keeps a small offline backup of the layout (strips and wiring, no
// artwork) in its existing project store. Save to card writes it as a quiet
// second stage, and readCardLayoutBackup brings it back for an install with no
// internet or sign-in. No firmware change: this is the /api/projects/* store.
import { test, expect } from '@playwright/test';
import { createCardSimulator } from './harness/cardSimulator';
import { readyInstallProject } from './harness/cardSimulator';
import { prepareCardDeployment } from '../src/lib/cardDeployment.js';
import { cardState, LAYOUT_BACKUP_CARD_STATE, MATRIX_PROJECT_ID, MATRIX_CARD_ID, MATRIX_BUILD_ID, MATRIX_FIRMWARE_VERSION } from './harness/cardStates';

async function openStudioOn(page: any, card: ReturnType<typeof createCardSimulator>) {
  await card.install(page);
  await page.addInitScript(({ id, firmwareVersion, buildId }: Record<string, string>) => {
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({ version: 1, id, firmwareVersion, buildId }));
    localStorage.setItem('lw_card_host', 'lightweaver.local');
    localStorage.setItem('lw_chip_card_host', 'lightweaver.local');
  }, { id: MATRIX_CARD_ID, firmwareVersion: MATRIX_FIRMWARE_VERSION, buildId: MATRIX_BUILD_ID });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
}

const readBackup = (page: any) => page.evaluate(async () => {
  const { getActiveCardTransportAuthority } = await import('/src/lib/cardTransport.js');
  const { readCardLayoutBackup } = await import('/src/lib/cardLayoutBackup.js');
  const authority = getActiveCardTransportAuthority('lightweaver.local');
  return authority ? readCardLayoutBackup({ authority, card: { capabilities: { ownerNoTouch: 1 } } }) : 'no-authority';
});

test('Save to card writes a layout-only backup to the card, and it reads back', async ({ page }) => {
  const card = createCardSimulator({ ...cardState('installed-match'), ownerNoTouch: true });
  await card.install(page);
  await page.addInitScript(({ id, firmwareVersion, buildId }: Record<string, string>) => {
    if (window !== window.top) return;
    localStorage.clear();
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({ version: 1, id, firmwareVersion, buildId }));
    localStorage.setItem('lw_card_host', 'lightweaver.local');
    localStorage.setItem('lw_chip_card_host', 'lightweaver.local');
  }, { id: MATRIX_CARD_ID, firmwareVersion: MATRIX_FIRMWARE_VERSION, buildId: MATRIX_BUILD_ID });
  const project = await readyInstallProject(page, edited => {
    edited.id = MATRIX_PROJECT_ID;
    edited.name = 'Matrix piece';
    edited.layout.svgText = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M0 0L10 10"/></svg>';
    edited.devices.standaloneController.led.type = 'WS2812B';
    edited.devices.standaloneController.led.maxMilliamps = 2000;
  });
  // Match the card's installed topology to this project so Save to card is a plain write.
  const prepared = prepareCardDeployment({
    projectId: project.id, projectName: project.name, projectRevision: 0, strips: project.layout.strips,
    patchBoard: project.layout.patchBoard, wiring: project.layout.wiring, standaloneController: project.devices.standaloneController,
  });
  card.state.explicitOutputs = prepared.config.led.outputs;
  card.state.pin = prepared.config.led.outputs[0].pin;
  card.state.pixels = prepared.config.led.pixels;
  expect(card.state.projectStore).toBeNull();

  await page.getByTestId('layout-send-to-card').click();
  await expect(page.getByText(/Installed revision .* on card/)).toBeVisible({ timeout: 30000 });
  await expect.poll(() => card.state.projectStore?.projectId, { timeout: 30000 }).toBe(MATRIX_PROJECT_ID);
  const stored = JSON.parse(card.state.projectStore!.text);
  expect(stored.project.backup.kind).toBe('layout-only');
  expect(stored.project.layout.svgText).toBeNull();
  expect(stored.project.layout.strips.length).toBeGreaterThan(0);
  expect(card.state.projectStore!.text.length).toBeLessThan(768 * 1024);

  await expect.poll(async () => (await readBackup(page))?.projectId, { timeout: 15000 }).toBe(MATRIX_PROJECT_ID);
  const found = await readBackup(page);
  expect(found.project.backup.kind).toBe('layout-only');
  expect(found.owner).toBeNull();
  expect(found.head).toBe(card.state.projectStore!.head);
});

test('a card that already holds a backup hands it back with its owner', async ({ page }) => {
  const card = createCardSimulator(LAYOUT_BACKUP_CARD_STATE);
  await openStudioOn(page, card);
  await expect.poll(() => page.evaluate(async () => {
    const { getActiveCardTransportAuthority } = await import('/src/lib/cardTransport.js');
    return !!getActiveCardTransportAuthority('lightweaver.local');
  }), { timeout: 30000 }).toBe(true);
  const found = await readBackup(page);
  expect(found.project.name).toBe('Gallery Lotus');
  expect(found.owner).toEqual({ accountId: 'adrian', name: 'Adrian' });
});
