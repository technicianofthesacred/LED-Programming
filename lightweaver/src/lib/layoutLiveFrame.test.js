import test from 'node:test';
import assert from 'node:assert/strict';

import { layoutPhysicalFrame } from './layoutLiveFrame.js';
import { ledRgb } from './previewVisuals.js';

const strip = (id, count) => ({ id, pixels: Array.from({ length: count }, (_, x) => ({ x, y: 0 })) });
const A = strip('a', 3);
const B = strip('b', 2);
const wiring = pixels => ({ ok: true, runs: [{ start: 0, count: pixels.length }], pixels });
const ledsOf = (id, count) => Array.from({ length: count }, (_, i) => ({ r: 10 * (i + 1), g: 0, b: id === 'a' ? 200 : 0 }));
const frame = new Map([['a', { leds: ledsOf('a', 3) }], ['b', { leds: ledsOf('b', 2) }]]);
const straight = wiring([
  ...A.pixels.map((_, i) => ({ stripId: 'a', sourceLed: i })),
  ...B.pixels.map((_, i) => ({ stripId: 'b', sourceLed: i })),
]);

test('colours follow the wiring order', () => {
  assert.deepEqual(layoutPhysicalFrame(frame, [A, B], straight), ['0a00c8', '1400c8', '1e00c8', '0a0000', '140000']);
});

test('a strip wired backwards, or split across runs, lands on the right lights', () => {
  const backwards = wiring([
    ...B.pixels.map((_, i) => ({ stripId: 'b', sourceLed: i })),
    ...[2, 1, 0].map(sourceLed => ({ stripId: 'a', sourceLed })),
  ]);
  assert.deepEqual(layoutPhysicalFrame(frame, [A, B], backwards), ['0a0000', '140000', '1e00c8', '1400c8', '0a00c8']);
  const split = wiring([
    { stripId: 'a', sourceLed: 2 }, { stripId: 'b', sourceLed: 0 },
    { stripId: 'a', sourceLed: 0 }, { stripId: 'a', sourceLed: 1 }, { stripId: 'b', sourceLed: 1 },
  ]);
  assert.deepEqual(layoutPhysicalFrame(frame, [A, B], split), ['1e00c8', '0a0000', '0a00c8', '1400c8', '140000']);
});

test('a strip the canvas does not show, an LED with no colour, and a near-off LED are black', () => {
  const partial = new Map([['a', { leds: [{ r: 255, g: 255, b: 255 }, null, { r: 2, g: 1, b: 1 }] }]]);
  assert.deepEqual(layoutPhysicalFrame(partial, [A, B], straight), ['ffffff', '000000', '000000', '000000', '000000']);
});

test('colours match what the canvas reads, including averaged strip colours', () => {
  const led = { avgR: 12, avgG: 34, avgB: 56 };
  const { r, g, b } = ledRgb(led);
  const one = layoutPhysicalFrame(new Map([['b', { leds: [led, led] }]]), [B], wiring(B.pixels.map((_, i) => ({ stripId: 'b', sourceLed: i }))));
  assert.deepEqual(one, Array(2).fill([r, g, b].map(v => v.toString(16).padStart(2, '0')).join('')));
});

test('unusable wiring or no frame gives nothing or black', () => {
  assert.deepEqual(layoutPhysicalFrame(frame, [A, B], { ok: false, pixels: [] }), []);
  assert.deepEqual(layoutPhysicalFrame(frame, [A, B], null), []);
  assert.deepEqual(layoutPhysicalFrame(null, [A, B], straight), Array(5).fill('000000'));
});
