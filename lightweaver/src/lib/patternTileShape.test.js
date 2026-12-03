import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TILE_SHAPE_BOX,
  TILE_SHAPE_MAX_POINTS,
  clearTileShapeCache,
  tileShapeCacheSize,
  tileShapeDots,
  tileShapeHash,
  tileShapePoints,
} from './patternTileShape.js';

function ring(n) {
  return Array.from({ length: n }, (_, i) => ({
    x: 200 + 120 * Math.cos((i / n) * Math.PI * 2),
    y: 150 + 120 * Math.sin((i / n) * Math.PI * 2),
  }));
}

test('thins placed lights to about 48 and fits them in the tile box', () => {
  const points = tileShapePoints(ring(300));
  assert.ok(points.length <= TILE_SHAPE_MAX_POINTS && points.length >= 40);
  for (const pt of points) {
    assert.ok(pt.x >= 0 && pt.x <= TILE_SHAPE_BOX.w);
    assert.ok(pt.y >= 0 && pt.y <= TILE_SHAPE_BOX.h);
  }
});

test('keeps every light when there are few, skips off and unplaced ones', () => {
  const pts = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: NaN, y: 1 }, { x: 20, y: 0 }];
  assert.equal(tileShapePoints(pts).length, 3);
  assert.equal(tileShapePoints(pts, { offIndexes: [0] }).length, 2);
  assert.deepEqual(tileShapePoints([]), []);
  assert.deepEqual(tileShapePoints(null), []);
});

test('lights stacked on one spot have no shape', () => {
  assert.deepEqual(tileShapePoints([{ x: 0, y: 0 }, { x: 0, y: 0 }, { x: null, y: null }]), []);
});

test('keeps the aspect ratio of the layout', () => {
  const wide = tileShapePoints([{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 10 }]);
  const xs = wide.map(pt => pt.x);
  const ys = wide.map(pt => pt.y);
  const ratio = (Math.max(...xs) - Math.min(...xs)) / (Math.max(...ys) - Math.min(...ys));
  assert.ok(Math.abs(ratio - 10) < 0.8);
});

test('geometry hash changes with the shape', () => {
  assert.equal(tileShapeHash(tileShapePoints(ring(60))), tileShapeHash(tileShapePoints(ring(60))));
  assert.notEqual(tileShapeHash(tileShapePoints(ring(60))), tileShapeHash(tileShapePoints(ring(20))));
});

test('renders one cached still per pattern and geometry', () => {
  clearTileShapeCache();
  const points = tileShapePoints(ring(120));
  const palette = ['#ff0000', '#00ff00', '#0000ff'];
  const first = tileShapeDots({ patternId: 'aurora', palette, points });
  assert.equal(first.length, points.length);
  assert.match(first[0].color, /^rgb\(\d+,\d+,\d+\)$/);
  assert.equal(tileShapeCacheSize(), 1);
  assert.equal(tileShapeDots({ patternId: 'aurora', palette, points }), first);
  assert.equal(tileShapeCacheSize(), 1);
  tileShapeDots({ patternId: 'aurora', palette, points: tileShapePoints(ring(30)) });
  assert.equal(tileShapeCacheSize(), 2);
});

test('a pattern with no runnable code gives no dots', () => {
  assert.equal(tileShapeDots({ patternId: 'no-such-pattern', palette: [], points: tileShapePoints(ring(10)) }), null);
});
