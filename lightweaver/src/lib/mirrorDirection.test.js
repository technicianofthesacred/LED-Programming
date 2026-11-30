import test from 'node:test';
import assert from 'node:assert/strict';
import { mirrorNeedsFlip } from './mirrorDirection.js';

const row = (x0, x1, y = 0, n = 5) => Array.from({ length: n }, (_, i) => ({ x: x0 + (x1 - x0) * i / (n - 1), y }));
const column = (x, y0, y1, n = 5) => Array.from({ length: n }, (_, i) => ({ x, y: y0 + (y1 - y0) * i / (n - 1) }));

test('side by side, both drawn left to right: a copy, so it needs a flip', () => {
  assert.equal(mirrorNeedsFlip(row(0, 10), row(20, 30)), true);
});
test('side by side, right one drawn right to left: already a reflection', () => {
  assert.equal(mirrorNeedsFlip(row(0, 10), row(30, 20)), false);
});
test('vertical strips side by side, both drawn upward: reflection keeps vertical direction', () => {
  assert.equal(mirrorNeedsFlip(column(0, 10, 0), column(20, 10, 0)), false);
});
test('vertical strips side by side, one drawn downward: needs a flip', () => {
  assert.equal(mirrorNeedsFlip(column(0, 10, 0), column(20, 0, 10)), true);
});
test('one strip above another, both left to right: reflection keeps horizontal direction', () => {
  assert.equal(mirrorNeedsFlip(row(0, 10, 0), row(0, 10, 20)), false);
});
test('degenerate input says no flip', () => {
  assert.equal(mirrorNeedsFlip([], row(0, 10)), false);
  assert.equal(mirrorNeedsFlip(row(0, 10), [{ x: 1, y: 1 }]), false);
  assert.equal(mirrorNeedsFlip(null, row(0, 10)), false);
  assert.equal(mirrorNeedsFlip(row(0, 10), row(0, 10)), false, 'same centroid');
  assert.equal(mirrorNeedsFlip(column(0, 0, 10), row(20, 30)), false, 'perpendicular lines have no direction to compare');
});
