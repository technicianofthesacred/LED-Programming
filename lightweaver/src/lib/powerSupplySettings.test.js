import test from 'node:test';
import assert from 'node:assert/strict';

import { readPowerSupplySettings, withPowerSupplySettings } from './powerSupplySettings.js';

test('persists the supply estimate without writing a card current limit', () => {
  const next = withPowerSupplySettings({ led: { colorOrder: 'GRB' } }, {
    psuAmps: 5,
    milliampsPerPixel: 12,
  });

  assert.deepEqual(readPowerSupplySettings(next), {
    psuAmps: 5,
    milliampsPerPixel: 12,
  });
  assert.equal(next.led.maxMilliamps, undefined);
  assert.equal(next.led.colorOrder, 'GRB');
});
