// The test station's signed-in browser, for live checks that need a real
// Studio account (online library, "Save this project online", opening a
// project on a second computer). Only on the station Mac; see
// docs/test-station.md. Specs that use it must skip when it is missing, so
// they never run on GitHub's machines.
//
//   const station = await openStationBrowser();
//   test.skip(!station, 'Needs the test station profile (npm run station:signin).');

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { chromium, type BrowserContext } from '@playwright/test';

export const STATION_DIR = process.env.LW_STATION_DIR || join(homedir(), '.lightweaver-test-station');
export const STATION_PROFILE = join(STATION_DIR, 'chrome-profile');

export function stationApprovedCards(): string[] {
  try {
    const json = JSON.parse(readFileSync(join(STATION_DIR, 'approval.json'), 'utf8'));
    return (json.cards || []).map((c: { id?: string }) => c.id).filter((id: unknown) => typeof id === 'string');
  } catch {
    return [];
  }
}

// Writing to a physical card is allowed only for a card named in the
// approval file. Call this before any write in a live spec.
export function assertCardApproved(cardId: string) {
  if (!stationApprovedCards().includes(cardId)) {
    throw new Error(`${cardId} has no standing approval on this station. Ask Adrian before writing to it.`);
  }
}

export async function openStationBrowser(options: { headless?: boolean } = {}): Promise<BrowserContext | null> {
  if (!existsSync(STATION_PROFILE) || !existsSync(join(STATION_DIR, 'signed-in.json'))) return null;
  // Real Chrome, so the Web Serial policy from setup-mac.sh applies.
  return chromium.launchPersistentContext(STATION_PROFILE, {
    channel: 'chrome',
    headless: options.headless ?? true,
    viewport: { width: 1280, height: 860 },
  });
}
