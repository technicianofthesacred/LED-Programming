import test from 'node:test';
import assert from 'node:assert/strict';
import { splitHalves } from './mirrorHalves.js';

const across = (id, x0, x1, y = 0) => ({ id, pixels: [{ x: x0, y }, { x: (x0 + x1) / 2, y }, { x: x1, y }] });
const down = (id, y0, y1, x = 0) => ({ id, pixels: [{ x, y: y0 }, { x, y: (y0 + y1) / 2 }, { x, y: y1 }] });

test('two strips side by side split left and right', () => {
  const out = splitHalves([across('a', 0, 40), across('b', 60, 100)]);
  assert.deepEqual(out, { axis: 'vertical', first: ['a'], second: ['b'], middle: [] });
});

test('four strips keep listed order and a centred strip is middle', () => {
  const out = splitHalves([across('r1', 60, 100), across('l1', 0, 40), across('c', 45, 55, 30), across('r2', 70, 100, 10), across('l2', 0, 30, 10)]);
  assert.equal(out.axis, 'vertical');
  assert.deepEqual(out.first, ['l1', 'l2']);
  assert.deepEqual(out.second, ['r1', 'r2']);
  assert.deepEqual(out.middle, ['c']);
});

test('a stacked pair splits top and bottom', () => {
  const out = splitHalves([across('top', 0, 100, 0), across('bottom', 0, 100, 50)]);
  assert.deepEqual(out, { axis: 'horizontal', first: ['top'], second: ['bottom'], middle: [] });
});

test('a single strip, or strips all on one side, do not split', () => {
  assert.equal(splitHalves([across('a', 0, 100)]).axis, null);
  assert.equal(splitHalves([]).axis, null);
  assert.equal(splitHalves(null).axis, null);
  // Both on the left of a wide box set by a third, centred strip: nothing on the right.
  assert.equal(splitHalves([across('a', 0, 10, 0), across('b', 5, 15, 0), across('c', 0, 100, 0)]).axis, null);
});

test('strips with no readable pixels are ignored', () => {
  const out = splitHalves([across('a', 0, 40), { id: 'x', pixels: [] }, across('b', 60, 100)]);
  assert.deepEqual(out.first, ['a']);
  assert.deepEqual(out.second, ['b']);
});
