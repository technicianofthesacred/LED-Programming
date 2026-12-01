import test from 'node:test';
import assert from 'node:assert/strict';

import { projectSkeletonFromCardStatus } from './discoveryCommit.js';
import {
  isCardPlaceholderStrip, unplacedStripIds, pathEntryForId, hasArtworkPaths, stripOnPath, allPathEntries, traceStripsToLines } from './cardPlaceholderStrip.js';

function skeletonStrips() {
  const result = projectSkeletonFromCardStatus({
    outputs: [{ id: 'out1', pin: 18, pixels: 30 }],
    knownGoodProject: true,
    outputReady: true,
  });
  return result.strips || result.project?.strips || [];
}

test('a strip from the card skeleton is a placeholder', () => {
  const strips = skeletonStrips();
  assert.ok(strips.length >= 1);
  assert.equal(isCardPlaceholderStrip(strips[0]), true);
  assert.deepEqual(unplacedStripIds(strips), strips.map(strip => strip.id));
});

test('a curved path, a placed strip and null are not placeholders', () => {
  const [base] = skeletonStrips();
  assert.equal(isCardPlaceholderStrip({ ...base, pathData: 'M 80 100 C 100 120 200 120 300 100' }), false);
  assert.equal(isCardPlaceholderStrip({ ...base, sourcePathId: 'p1' }), false);
  assert.equal(isCardPlaceholderStrip({ ...base, sourceLayerId: 'l1' }), false);
  assert.equal(isCardPlaceholderStrip({ ...base, calibratedFromArtwork: true }), false);
  assert.equal(isCardPlaceholderStrip({ ...base, pathData: 'M 80 100 L 400 130' }), false);
  assert.equal(isCardPlaceholderStrip({ ...base, pathData: 'M 80 120 L 400 120' }), false);
  assert.equal(isCardPlaceholderStrip({ ...base, pathData: 'M 80 170.5 L 400.25 170.5' }), false);
  assert.equal(isCardPlaceholderStrip({ ...base, pathData: 'M 80 170 L 400.25 170' }), true);
  assert.equal(isCardPlaceholderStrip(null), false);
  assert.equal(isCardPlaceholderStrip(undefined), false);
});

test('pathEntryForId finds sub paths and whole layers', () => {
  const layers = [
    { layerId: 'a', name: 'Moon', pathData: 'M0 0 L1 1', svgLength: 5, subPaths: [{ pathId: 'a-1', name: 'Arc', pathData: 'M0 0 L1 1', svgLength: 5 }] },
    { layerId: 'b', name: 'Sun', pathData: 'M2 2 L3 3', svgLength: 7 },
  ];
  assert.deepEqual(pathEntryForId(layers, 'a-1'), { layerId: 'a', pathId: 'a-1', pathData: 'M0 0 L1 1', name: 'Moon · Arc', svgLength: 5 });
  assert.equal(pathEntryForId(layers, 'b').name, 'Sun');
  assert.equal(pathEntryForId(layers, 'nope'), null);
  assert.equal(hasArtworkPaths(layers), true);
  assert.equal(hasArtworkPaths([]), false);
});

test('stripOnPath keeps identity and wiring facts, replaces geometry', () => {
  const [base] = skeletonStrips();
  const strip = { ...base, reversed: true, name: 'Left wing', patternId: 'ocean' };
  const pixels = [{ x: 1, y: 2, index: 0 }];
  const placed = stripOnPath(strip, { pathData: 'M 5 5 L 50 50', svgLength: 63, layerId: 'a', pathId: 'a-1' }, pixels, false);
  assert.equal(placed.id, strip.id);
  assert.equal(placed.pixelCount, strip.pixelCount);
  assert.equal(placed.name, 'Left wing');
  assert.equal(placed.reversed, true);
  assert.equal(placed.patternId, 'ocean');
  assert.equal(placed.pathData, 'M 5 5 L 50 50');
  assert.equal(placed.sourcePathId, 'a-1');
  assert.equal(placed.sourceLayerId, 'a');
  assert.equal(placed.calibratedFromArtwork, true);
  assert.equal(isCardPlaceholderStrip(placed), false);
});

const row = (id, pixelCount, index) => ({ id, pixelCount, pathData: `M 80 ${100 + index * 70} L 400 ${100 + index * 70}` });
const line = (pathId, svgLength) => ({ pathId, layerId: 'l', pathData: 'M 0 0 C 1 1 2 2 3 3', svgLength });

test('trace pairs card strips with lines by size and leaves the wiring fields alone', () => {
  const strips = [row('a', 30, 0), row('b', 120, 1), row('c', 60, 2)];
  const lines = [line('short', 300), line('long', 1200), line('mid', 610)];
  const { pairs, left } = traceStripsToLines(strips, lines);
  assert.deepEqual(pairs.map(pair => [pair.stripId, pair.path.pathId, pair.check]), [['b', 'long', false], ['c', 'mid', false], ['a', 'short', false]]);
  assert.deepEqual(left, []);
});

test('trace leaves a strip unplaced when its spacing does not fit the rest, and when there are no lines left', () => {
  const strips = [row('a', 100, 0), row('b', 50, 1), row('c', 25, 2), row('d', 10, 3)];
  // The shortest line is far too long for 25 LEDs at the spacing the others share.
  const result = traceStripsToLines(strips, [line('x', 1000), line('y', 500), line('z', 480)]);
  assert.deepEqual(result.pairs.map(pair => pair.stripId), ['a', 'b']);
  assert.deepEqual(result.left, ['c', 'd']);
});

test('trace marks strips with the same LED count to be checked, and skips lines and strips already placed', () => {
  const strips = [row('a', 40, 0), row('b', 40, 1), { id: 'placed', pixelCount: 40, pathData: 'M 7 7 C 8 8 9 9 6 6', sourcePathId: 'used' }];
  const { pairs } = traceStripsToLines(strips, [line('used', 400), line('p', 410), line('q', 400)]);
  assert.deepEqual(pairs.map(pair => [pair.stripId, pair.path.pathId, pair.check]), [['a', 'p', true], ['b', 'q', true]]);
});

test('allPathEntries lists every sub path and whole-layer line with a length', () => {
  const layers = [
    { layerId: 'one', name: 'One', pathData: 'M0 0L1 1', svgLength: 5 },
    { layerId: 'two', name: 'Two', pathData: 'M0 0L1 1', subPaths: [{ pathId: 'two-a', name: 'A', pathData: 'M0 0L1 1', svgLength: 3 }, { pathId: 'two-b', name: 'B', pathData: 'M0 0L1 1', svgLength: 0 }] },
  ];
  assert.deepEqual(allPathEntries(layers).map(entry => entry.pathId), ['one', 'two-a']);
});

test('trace does not offer a line that a whole-layer strip or a strip on the same path already runs along', () => {
  const strips = [
    row('a', 30, 0),
    { id: 'whole', pixelCount: 30, pathData: 'M 9 9 H 99', sourceLayerId: 'trunk' },
    { id: 'drawn', pixelCount: 30, pathData: 'M 5 5 H 55' },
  ];
  const lines = [
    { pathId: 'trunk-p0', layerId: 'trunk', pathData: 'M 9 9 H 99', svgLength: 900 },
    { pathId: 'x', layerId: 'other', pathData: 'M 5 5 H 55', svgLength: 800 },
    { pathId: 'free', layerId: 'other', pathData: 'M 1 1 H 2', svgLength: 300 },
  ];
  assert.deepEqual(traceStripsToLines(strips, lines).pairs.map(pair => pair.path.pathId), ['free']);
});
