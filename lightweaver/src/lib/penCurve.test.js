import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SNAP_RADIUS_PX, findSnapTarget, flattenCubic, flattenPenPath, penPathCurves, penPathLength,
  penSnapTargets, pathEndpoints, polylinePathData, resolveSnap, stripEndpointTargets,
} from './penCurve.js';
import { penReadout, polylineLength, trayHint } from './addStripTool.js';

test('plain clicks flatten to exactly the clicked points', () => {
  const clicks = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }];
  assert.deepEqual(flattenPenPath(clicks), clicks);
  assert.equal(penPathCurves(clicks), false);
  assert.equal(penPathLength(clicks), 20);
});

test('a smooth point bends the segment into a dense polyline ending on the anchor', () => {
  const anchors = [{ x: 0, y: 0, hx: 0, hy: 50 }, { x: 100, y: 0 }];
  const points = flattenPenPath(anchors);
  assert.ok(points.length > 10);
  assert.deepEqual(points[0], { x: 0, y: 0 });
  assert.deepEqual(points[points.length - 1], { x: 100, y: 0 });
  assert.ok(Math.max(...points.map(p => p.y)) > 10);
  assert.equal(penPathCurves(anchors), true);
});

test('the curved length is longer than the chord and matches a known quarter circle', () => {
  const k = 0.5522847498;
  const r = 100;
  const points = [{ x: r, y: 0 }, ...flattenCubic({ x: r, y: 0 }, { x: r, y: k * r }, { x: k * r, y: r }, { x: 0, y: r })];
  const length = polylineLength(points);
  assert.ok(Math.abs(length - (Math.PI * r) / 2) < 0.2, `length ${length}`);
  assert.ok(length > Math.hypot(r, r));
});

test('the incoming handle mirrors the outgoing one', () => {
  const symmetric = flattenPenPath([{ x: 0, y: 0 }, { x: 100, y: 0, hx: 150, hy: 40 }, { x: 200, y: 0 }]);
  const mid = symmetric.findIndex(p => p.x === 100 && p.y === 0);
  assert.ok(mid > 0);
  // Before the anchor the curve arrives from below the line, after it leaves above.
  assert.ok(symmetric[mid - 1].y < 0);
  assert.ok(symmetric[mid + 1].y > 0);
});

test('the LED readout counts the curved length', () => {
  const straight = penReadout([{ x: 0, y: 0 }, { x: 100, y: 0 }], 1, 60);
  const curved = penReadout([{ x: 0, y: 0, hx: 0, hy: 100 }, { x: 100, y: 0 }], 1, 60);
  assert.ok(curved.metres > straight.metres);
  assert.ok(curved.leds >= straight.leds);
});

test('polylinePathData writes M then L commands', () => {
  assert.equal(polylinePathData([{ x: 1, y: 2 }, { x: 3.12345, y: 4 }]), 'M 1 2 L 3.123 4');
});

test('pathEndpoints reads both ends, including relative and closed paths', () => {
  assert.deepEqual(pathEndpoints('M 0 0 L 10 0 L 10 10'), { first: { x: 0, y: 0 }, last: { x: 10, y: 10 } });
  assert.deepEqual(pathEndpoints('m 5 5 l 10 0'), { first: { x: 5, y: 5 }, last: { x: 15, y: 5 } });
  assert.deepEqual(pathEndpoints('M 0 0 L 10 0 L 10 10 Z').last, { x: 0, y: 0 });
  assert.equal(pathEndpoints(''), null);
});

test('strip endpoints include the strip offset', () => {
  const targets = stripEndpointTargets([{ pathData: 'M 0 0 L 10 0', x: 100, y: 50 }, { pathData: 'M 5 5 L 5 5' }]);
  assert.deepEqual(targets.map(t => [t.x, t.y]), [[100, 50], [110, 50], [5, 5]]);
});

test('findSnapTarget picks the nearest target inside the radius only', () => {
  const targets = [{ x: 10, y: 0 }, { x: 4, y: 0 }];
  assert.deepEqual(findSnapTarget({ x: 5, y: 0 }, targets, 2), { x: 4, y: 0 });
  assert.equal(findSnapTarget({ x: 5, y: 0 }, targets, 0.5), null);
  assert.equal(findSnapTarget({ x: 5, y: 0 }, [], 5), null);
  assert.equal(SNAP_RADIUS_PX, 8);
});

test('Option (bypass) turns snapping off', () => {
  const targets = [{ x: 4, y: 0 }];
  assert.deepEqual(resolveSnap({ x: 5, y: 0 }, targets, 3).point, { x: 4, y: 0 });
  const bypassed = resolveSnap({ x: 5, y: 0 }, targets, 3, { bypass: true });
  assert.deepEqual(bypassed.point, { x: 5, y: 0 });
  assert.equal(bypassed.target, null);
});

test('the pen can snap to the start of its own path only once it could close a loop', () => {
  const strips = [{ pathData: 'M 0 0 L 10 0' }];
  assert.equal(penSnapTargets(strips, [{ x: 50, y: 50 }]).some(t => t.kind === 'start'), false);
  const loop = penSnapTargets(strips, [{ x: 50, y: 50 }, { x: 80, y: 50 }]);
  assert.deepEqual(loop.find(t => t.kind === 'start'), { x: 50, y: 50, kind: 'start' });
});

test('the tray hint names curving and Option for the pen, Option for the line, nothing else', () => {
  assert.equal(trayHint('pen'), 'Drag to curve. Hold Option to draw without snapping.');
  assert.equal(trayHint('line'), 'Hold Option to draw without snapping.');
  assert.equal(trayHint('circle'), '');
});
