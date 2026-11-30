import test from 'node:test';
import assert from 'node:assert/strict';
import { PLACED_LOOK_PALETTES, normalizePlacedLook } from './placedLook.js';
import {
  PLACED_SWATCHES, isPlacedSwatchOn, placedFitStrips, placedLookFromSwatch, placedLookGradient,
} from './placedSwatches.js';

const strip = (id, x0, x1, y = 0) => ({ id, pixels: [{ x: x0, y }, { x: x1, y }] });
const strips = [strip('a', 0, 100), strip('b', 200, 300, 50), strip('c', 400, 500, 90)];

test('six swatches in the order sweep-ember, rings-ember, sweep-tide, rings-tide, sweep-moss, rings-moss', () => {
  assert.deepEqual(PLACED_SWATCHES.map(swatch => swatch.id),
    ['sweep-ember', 'rings-ember', 'sweep-tide', 'rings-tide', 'sweep-moss', 'rings-moss']);
  assert.equal(new Set(PLACED_SWATCHES.map(swatch => swatch.dragId)).size, 6);
  const first = PLACED_SWATCHES[0];
  assert.equal(first.label, 'Placed sweep, ember');
  assert.equal(first.title, 'Sweep, ember. Click to place it on the artwork.');
  assert.deepEqual(first.colours, PLACED_LOOK_PALETTES.ember);
});

test('a sweep draws as a linear gradient and rings as a radial one, from the look itself', () => {
  const sweep = PLACED_SWATCHES.find(swatch => swatch.id === 'sweep-tide');
  const rings = PLACED_SWATCHES.find(swatch => swatch.id === 'rings-tide');
  assert.match(sweep.gradient, /^linear-gradient\(90deg, rgb\(0, 0, 0\) 0\.0%/);
  assert.match(rings.gradient, /^radial-gradient\(circle closest-side, rgb\(0, 0, 0\) 0\.0%/);
  assert.match(sweep.gradient, /100\.0%\)$/);
  // The band is in the middle of one repeat: its brightest stop is the full mix of the two colours there.
  assert.equal(sweep.gradient, placedLookGradient(normalizePlacedLook({ mode: 'sweep', colours: PLACED_LOOK_PALETTES.tide })));
  assert.notEqual(sweep.gradient, rings.gradient);
  assert.notEqual(PLACED_SWATCHES[0].gradient, PLACED_SWATCHES[2].gradient);
});

test('a swatch is on only when both mode and colours match', () => {
  const [sweepEmber, ringsEmber, sweepTide] = PLACED_SWATCHES;
  const look = placedLookFromSwatch(null, sweepEmber, strips);
  assert.equal(isPlacedSwatchOn(look, sweepEmber), true);
  assert.equal(isPlacedSwatchOn(look, ringsEmber), false);
  assert.equal(isPlacedSwatchOn(look, sweepTide), false);
  assert.equal(isPlacedSwatchOn(null, sweepEmber), false);
});

test('fit strips: the named ones, else every visible strip', () => {
  assert.deepEqual(placedFitStrips({ strips, targetIds: ['b'] }).map(item => item.id), ['b']);
  assert.deepEqual(placedFitStrips({ strips, hidden: { c: true } }).map(item => item.id), ['a', 'b']);
  assert.deepEqual(placedFitStrips({ strips, hidden: { c: true }, targetIds: ['zzz'] }).map(item => item.id), ['a', 'b']);
  assert.deepEqual(placedFitStrips({ strips, targetIds: [] }).map(item => item.id), ['a', 'b', 'c']);
  // A named strip is fitted to even when it is hidden.
  assert.deepEqual(placedFitStrips({ strips, hidden: { b: true }, targetIds: ['b'] }).map(item => item.id), ['b']);
});

test('a new look is fitted to the strips it is given', () => {
  const look = placedLookFromSwatch(null, PLACED_SWATCHES[1], [strips[1]]);
  assert.equal(look.mode, 'rings');
  assert.equal(look.frame.x, 250);
  assert.equal(look.frame.y, 50);
  assert.ok(look.frame.halfWidth > 50);
});

test('with a look on, a swatch changes only mode and colours and keeps the frame and dials', () => {
  const on = normalizePlacedLook({
    mode: 'sweep', frame: { x: 10, y: 20, halfWidth: 33, halfHeight: 44, turn: 30 }, width: 0.5, repeat: 4, speed: 0.8, reverse: true,
  }, { strips });
  const next = placedLookFromSwatch(on, PLACED_SWATCHES[3], strips);
  assert.equal(next.mode, 'rings');
  assert.deepEqual(next.colours, PLACED_LOOK_PALETTES.tide);
  assert.deepEqual(next.frame, on.frame);
  assert.equal(next.width, 0.5);
  assert.equal(next.repeat, 4);
  assert.equal(next.reverse, true);
  assert.notEqual(next, on);
});

test('a drop refits the frame to its target and keeps the dials', () => {
  const on = normalizePlacedLook({ mode: 'sweep', frame: { x: 10, y: 20, halfWidth: 33, halfHeight: 44, turn: 30 }, repeat: 4 }, { strips });
  const next = placedLookFromSwatch(on, PLACED_SWATCHES[0], [strips[2]], { refit: true });
  assert.equal(next.frame.x, 450);
  assert.equal(next.frame.y, 90);
  assert.equal(next.frame.turn, 0);
  assert.equal(next.repeat, 4);
});
