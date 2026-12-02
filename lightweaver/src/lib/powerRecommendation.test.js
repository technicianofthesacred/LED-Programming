import test from 'node:test';
import assert from 'node:assert/strict';

import {
  NO_POWER_LIMIT_MILLIAMPS, describePowerDraw, formatSupplyRange, nearestSupplyAmps, recommendPowerRange, supplyFit,
} from './powerRecommendation.js';
import { buildCardRuntimePackageFromProject } from './cardRuntimeProject.js';
import { defaultStandaloneController } from './projectModel.js';

test('recommends a supply span from the LED count, most looks to all white', () => {
  const range = recommendPowerRange({ ledCount: 41, milliampsPerPixel: 60 });
  assert.equal(range.fullWhiteAmps, 2.46);
  assert.equal(range.typicalAmps, 0.74);
  assert.equal(range.supplyLowAmps, 1);
  assert.equal(range.supplyHighAmps, 4);
  assert.equal(formatSupplyRange(range), '1 A to 4 A supply');
  assert.equal(describePowerDraw(range), 'Most looks draw about 0.74 A, all white 2.46 A.');
});

test('no lights means no recommendation', () => {
  assert.equal(recommendPowerRange({ ledCount: 0, milliampsPerPixel: 12 }), null);
  assert.equal(formatSupplyRange(null), '');
});

test('rounds up to supply sizes people buy', () => {
  assert.equal(nearestSupplyAmps(0.1), 0.5);
  assert.equal(nearestSupplyAmps(2), 2);
  assert.equal(nearestSupplyAmps(2.1), 3);
  assert.equal(nearestSupplyAmps(61), 70);
});

test('a stated supply is placed in the span, never rejected', () => {
  const range = recommendPowerRange({ ledCount: 100, milliampsPerPixel: 60 });
  assert.equal(supplyFit(range, 10), 'covers-all-white');
  assert.equal(supplyFit(range, 3), 'covers-most-looks');
  assert.equal(supplyFit(range, 0.5), 'below-most-looks');
});

test('every project tells the card not to dim for power', () => {
  const controller = defaultStandaloneController({ led: { maxMilliamps: 2000, psuAmps: 2 } });
  assert.equal(controller.led.maxMilliamps, NO_POWER_LIMIT_MILLIAMPS);
  const runtime = buildCardRuntimePackageFromProject({
    projectId: 'power-test', projectName: 'Power test', strips: [], standaloneController: controller,
  });
  assert.equal((runtime.config || runtime).led.maxMilliamps, NO_POWER_LIMIT_MILLIAMPS);
});
