import { test } from 'node:test';
import assert from 'node:assert/strict';
import { footerVersionReport, studioBuildLabel } from './footerVersionReport.js';

const release = { buildNumber: 3310, buildId: 'abcdef123456', sourceRevision: 'abcdef123456'.padEnd(40, '0') };

test('the Studio label says whether this is the newest build', () => {
  assert.equal(studioBuildLabel(release, { status: 'current' }), 'Studio 3310 ✓');
  assert.equal(studioBuildLabel(release, { status: 'update-ready', buildNumber: 3312 }), 'Studio 3310 → 3312');
  assert.equal(studioBuildLabel(release, { status: 'checking' }), 'Studio 3310');
  assert.equal(studioBuildLabel(release, { status: 'unknown' }), 'Studio 3310');
  assert.equal(studioBuildLabel(release, { status: 'current' }, { local: true }), 'Studio 3310 local');
});

test('the report names Studio, card, firmware and whether the card is live', () => {
  const line = footerVersionReport({
    release,
    freshness: { status: 'current' },
    connected: true,
    cardId: 'lw-b0fe81f61b44',
    connectionLabel: 'Connected, via Wi-Fi',
    firmwareStatus: { label: 'Card firmware 3307 ✓', releaseBuildNumber: 3307 },
    installedBuildId: '0123456789abcdef0123456789abcdef01234567',
    origin: 'https://led.mandalacodes.com',
  });
  assert.equal(line, 'Lightweaver: Studio build 3310 (abcdef123456), newest · card lw-b0fe81f61b44 live (Connected, via Wi-Fi), firmware 3307 ✓ (0123456789ab) · https://led.mandalacodes.com');
});

test('a card that is not connected is reported as such, with the newest firmware', () => {
  const line = footerVersionReport({
    release,
    freshness: { status: 'update-ready', buildNumber: 3311 },
    connectionLabel: 'Not connected',
    firmwareStatus: { label: 'Card firmware unknown · latest 3307', releaseBuildNumber: 3307 },
  });
  assert.equal(line, 'Lightweaver: Studio build 3310 (abcdef123456), newer build 3311 waiting to load · card not connected (Not connected); newest firmware 3307');
});
