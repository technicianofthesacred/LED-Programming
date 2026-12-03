import test from 'node:test';
import assert from 'node:assert/strict';

import { WIRING_MARKER_MAX_LEVEL, cutPreviewColours, wiringMarkerColours, wiringMarkerOnArtwork, wiringMarkerPhysicalFrame, wiringMarkerWithCut } from './wiringMarker.js';
import { compileWiring } from './wiringCompiler.js';
import { makeDefaultWiring } from './wiringModel.js';

const strip = (id, count) => ({ id, pixels: Array.from({ length: count }, (_, x) => ({ x, y: 0 })) });
const A = strip('a', 5);
const B = strip('b', 3);
const C = strip('c', 1);

test('a selected strip is white with its first pixel blue and its last red; the others are dim', () => {
  const marks = wiringMarkerColours([A, B], { selectedIds: ['a'] });
  assert.deepEqual(marks.get('a'), ['blue', 'white', 'white', 'white', 'red']);
  assert.deepEqual(marks.get('b'), ['dim', 'dim', 'dim']);
});

test('a one-pixel strip is red, and a two-pixel strip is blue then red', () => {
  assert.deepEqual(wiringMarkerColours([C], { selectedIds: new Set(['c']) }).get('c'), ['red']);
  assert.deepEqual(wiringMarkerColours([strip('d', 2)], { selectedIds: ['d'] }).get('d'), ['blue', 'red']);
});

test('with nothing selected every strip shows its cut points', () => {
  const marks = wiringMarkerColours([A, B], { selectedIds: [] });
  assert.deepEqual(marks.get('a'), ['blue', 'white', 'white', 'white', 'red']);
  assert.deepEqual(marks.get('b'), ['blue', 'white', 'red']);
  assert.equal(wiringMarkerColours([A, B]).get('b')[1], 'white');
});

// Physical order a0..a4 then b0..b2, straight through.
const straight = {
  ok: true,
  runs: [{ start: 0, count: 8 }],
  pixels: [...A.pixels.map((_, i) => ({ stripId: 'a', sourceLed: i })), ...B.pixels.map((_, i) => ({ stripId: 'b', sourceLed: i }))],
};

test('the physical frame lights the selected strip white, blue first and red last, the rest off', () => {
  const frame = wiringMarkerPhysicalFrame([A, B], straight, { selectedIds: ['a'], level: 64 });
  assert.deepEqual(frame, ['000040', '404040', '404040', '404040', '400000', '000000', '000000', '000000']);
});

test('a reversed run puts its blue and red on the right physical ends', () => {
  // One run fed from the far end: physical slot 0 holds the last logical light.
  const reversed = { ok: true, runs: [{ start: 0, count: 8, reversed: true, playbackReversed: true }], pixels: straight.pixels };
  const frame = wiringMarkerPhysicalFrame([A, B], reversed, { selectedIds: ['a'], level: 64 });
  assert.deepEqual(frame, ['000000', '000000', '000000', '400000', '404040', '404040', '404040', '000040']);
});

test('strips wired in another order than they were drawn light the right slots', () => {
  const mapped = {
    ok: true,
    runs: [],
    pixels: [{ stripId: 'b', sourceLed: 2 }, { stripId: 'b', sourceLed: 1 }, { stripId: 'b', sourceLed: 0 }, { stripId: 'a', sourceLed: 4 }],
  };
  assert.deepEqual(wiringMarkerPhysicalFrame([A, B], mapped, { selectedIds: ['b'], level: 64 }), ['400000', '404040', '000040', '000000']);
});

test('a strip split across two runs lights both its ends, wherever the pieces sit', () => {
  // Strip a: LEDs 0-1 go at physical 0-1, then strip b, then LEDs 2-4 at the end.
  const split = {
    ok: true,
    runs: [],
    pixels: [
      { stripId: 'a', sourceLed: 0 }, { stripId: 'a', sourceLed: 1 },
      { stripId: 'b', sourceLed: 0 }, { stripId: 'b', sourceLed: 1 }, { stripId: 'b', sourceLed: 2 },
      { stripId: 'a', sourceLed: 2 }, { stripId: 'a', sourceLed: 3 }, { stripId: 'a', sourceLed: 4 },
    ],
  };
  const frame = wiringMarkerPhysicalFrame([A, B], split, { selectedIds: ['a'], level: 64 });
  assert.deepEqual(frame, ['000040', '404040', '000000', '000000', '000000', '404040', '404040', '400000']);
});

test('the level is clamped and defaults to a quarter', () => {
  const brightest = wiringMarkerPhysicalFrame([A, B], straight, { selectedIds: ['a'], level: 255 });
  assert.equal(brightest[1], '606060');
  assert.equal(WIRING_MARKER_MAX_LEVEL, 96);
  assert.equal(wiringMarkerPhysicalFrame([A, B], straight, { selectedIds: ['a'], level: 99999 })[4], '600000');
  assert.equal(wiringMarkerPhysicalFrame([A, B], straight, { selectedIds: ['a'], level: -5 })[1], '000000');
  assert.equal(wiringMarkerPhysicalFrame([A, B], straight, { selectedIds: ['a'] })[1], '404040');
});

test('an unusable wiring gives no frame', () => {
  assert.deepEqual(wiringMarkerPhysicalFrame([A], null), []);
  assert.deepEqual(wiringMarkerPhysicalFrame([A], { ok: false, pixels: [] }), []);
});

test('a cut preview is white up to the cut, red on the next LED, dim after', () => {
  assert.deepEqual(cutPreviewColours(6, 2), ['white', 'white', 'red', 'dim', 'dim', 'dim']);
  assert.deepEqual(cutPreviewColours(2, 1), ['white', 'red']);
});

test('a cut preview needs a whole LED from 1 to count - 1', () => {
  for (const bad of [0, 6, 7, -1, 2.5, NaN, null, undefined, 'x']) assert.equal(cutPreviewColours(6, bad), null);
  assert.equal(cutPreviewColours(1, 1), null);
  assert.equal(cutPreviewColours(0, 1), null);
});

test('the cut marker shows the cut on its strip and dims every other strip', () => {
  const marks = wiringMarkerWithCut([A, B], { stripId: 'a', afterLed: 3 });
  assert.deepEqual(marks.get('a'), ['white', 'white', 'white', 'red', 'dim']);
  assert.deepEqual(marks.get('b'), ['dim', 'dim', 'dim']);
  assert.equal(wiringMarkerWithCut([A, B], { stripId: 'zzz', afterLed: 1 }), null);
  assert.equal(wiringMarkerWithCut([A, B], { stripId: 'a', afterLed: 5 }), null);
  assert.equal(wiringMarkerWithCut([A, B], null), null);
});

test('on the artwork a flipped strip shows blue and red where the real strip does', () => {
  const strips = [{ ...A, name: 'A', pixelCount: 5 }, { ...B, name: 'B', pixelCount: 3 }];
  const wiring = makeDefaultWiring(strips);
  const marks = wiringMarkerColours(strips);
  const plain = compileWiring({ strips, wiring });
  assert.equal(wiringMarkerOnArtwork(marks, plain), marks, 'nothing flipped, nothing moves');
  wiring.runs.find(run => run.source.stripId === 'b').physicalDirection = 'source-reverse';
  const flipped = compileWiring({ strips, wiring });
  const shown = wiringMarkerOnArtwork(marks, flipped);
  assert.deepEqual(shown.get('a'), ['blue', 'white', 'white', 'white', 'red']);
  assert.deepEqual(shown.get('b'), ['red', 'white', 'blue']);
  // The card's frame agrees: drawn LED i of b is physical LED i of b.
  const frame = wiringMarkerPhysicalFrame(strips, flipped);
  const colour = { '404040': 'white', '400000': 'red', '000040': 'blue' };
  assert.deepEqual(frame.slice(5).map(hex => colour[hex]), shown.get('b'));
  assert.equal(wiringMarkerOnArtwork(marks, null), marks);
});
