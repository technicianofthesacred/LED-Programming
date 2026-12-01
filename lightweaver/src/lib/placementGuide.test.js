import assert from 'node:assert/strict';
import test from 'node:test';
import { guideQueue, joinedPathEntry, nextInQueue, previousInQueue } from './placementGuide.js';

const placeholder = (id, index) => ({ id, pixelCount: 10, pathData: `M 80 ${100 + index * 70} L 400 ${100 + index * 70}` });
const placed = id => ({ id, pixelCount: 10, pathData: 'M 0 0 L 10 10', sourceLayerId: 'layer', calibratedFromArtwork: true });
const wiring = {
  outputs: [{ id: 'o1', pin: 16, runIds: ['r2', 'r1'] }, { id: 'o2', pin: 17, runIds: ['r3'] }],
  runs: [
    { id: 'r1', source: { stripId: 'a' } },
    { id: 'r2', source: { stripId: 'b' } },
    { id: 'r3', source: { stripId: 'c' } },
  ],
};

test('the queue follows the wire and puts strips the wiring does not name last', () => {
  const strips = [placeholder('a', 0), placeholder('b', 1), placeholder('c', 2), placeholder('d', 3)];
  assert.deepEqual(guideQueue(strips, wiring), ['b', 'a', 'c', 'd']);
});

test('the queue leaves out strips that are already on the artwork', () => {
  const strips = [placeholder('a', 0), placed('b'), placeholder('c', 2)];
  assert.deepEqual(guideQueue(strips, wiring), ['a', 'c']);
  assert.deepEqual(guideQueue(strips, null), ['a', 'c']);
  assert.deepEqual(guideQueue([], wiring), []);
});

test('nextInQueue skips strips placed meanwhile and ends with null', () => {
  const queue = ['b', 'a', 'c'];
  const strips = [placeholder('a', 0), placeholder('b', 1), placeholder('c', 2)];
  assert.equal(nextInQueue(queue, strips, 'b'), 'a');
  assert.equal(nextInQueue(queue, [placed('a'), placeholder('b', 1), placeholder('c', 2)], 'b'), 'c');
  assert.equal(nextInQueue(queue, strips, 'c'), null);
  assert.equal(nextInQueue(queue, [placed('a'), placed('b'), placed('c')], 'b'), null);
  assert.equal(nextInQueue(queue, strips, 'zzz'), 'b');
});

test('previousInQueue steps back and stops at the first', () => {
  assert.equal(previousInQueue(['b', 'a', 'c'], 'c'), 'a');
  assert.equal(previousInQueue(['b', 'a', 'c'], 'b'), null);
  assert.equal(previousInQueue(['b', 'a', 'c'], 'zzz'), null);
});

test('joinedPathEntry joins the lines in pick order and adds their lengths', () => {
  const joined = joinedPathEntry([
    { layerId: 'L1', pathId: 'p1', pathData: 'M 0 0 L 10 0', svgLength: 10 },
    { layerId: 'L2', pathId: 'p2', pathData: 'M 0 5 L 20 5', svgLength: 20 },
  ]);
  assert.equal(joined.pathData, 'M 0 0 L 10 0 M 0 5 L 20 5');
  assert.equal(joined.svgLength, 30);
  assert.equal(joined.layerId, 'L1');
  assert.equal(joined.pathId, null);
  assert.equal(joinedPathEntry([]), null);
});
