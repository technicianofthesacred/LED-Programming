import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildStarterStrips,
  distributeLedCounts,
  planStarterShapes,
  spiralPoints,
  RING_COUNT,
  GRID_ROWS,
  SPIRAL_TURNS,
} from './primitiveStarters.js';

const BOX = { cx: 320, cy: 200, w: 384, h: 240 };
const numbers = d => (d.match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
const EPS = 0.01;

test('rings are three closed circles with even radii, starting at the top', () => {
  const rings = buildStarterStrips('rings', BOX);
  assert.equal(rings.length, RING_COUNT);
  const outer = Math.min(BOX.w, BOX.h) / 2;
  rings.forEach((ring, i) => {
    const radius = outer * (i + 1) / RING_COUNT;
    assert.equal(ring.name, `Ring ${i + 1}`);
    assert.equal(ring.closed, true);
    assert.ok(Math.abs(ring.svgLength - 2 * Math.PI * radius) < EPS);
    const [x, y, rx, ry, , sweep] = (() => {
      const m = ring.pathData.match(/^M ([\d.-]+) ([\d.-]+) A ([\d.-]+) ([\d.-]+) 0 1 (\d)/);
      return [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), 0, Number(m[5])];
    })();
    assert.equal(x, BOX.cx);
    assert.ok(Math.abs(y - (BOX.cy - radius)) < EPS, 'starts at the top');
    assert.ok(Math.abs(rx - radius) < EPS && Math.abs(ry - radius) < EPS);
    assert.equal(sweep, 1, 'clockwise');
  });
  const radii = rings.map((ring, i) => (outer * (i + 1)) / RING_COUNT);
  assert.ok(radii[0] < radii[1] && radii[1] < radii[2]);
});

test('the spiral runs three turns from the centre outward with a growing radius', () => {
  const points = spiralPoints(BOX.cx, BOX.cy, 120);
  assert.deepEqual([points[0].x, points[0].y], [BOX.cx, BOX.cy]);
  const last = points.at(-1);
  assert.ok(Math.abs(Math.hypot(last.x - BOX.cx, last.y - BOX.cy) - 120) < EPS);
  let previous = -1;
  for (const p of points) {
    const radius = Math.hypot(p.x - BOX.cx, p.y - BOX.cy);
    assert.ok(radius >= previous - 1e-9, 'radius never shrinks');
    previous = radius;
  }
  assert.ok(points.length > SPIRAL_TURNS * 48, 'sampled finely enough to look smooth');
  const [strip] = buildStarterStrips('spiral', BOX);
  assert.equal(strip.name, 'Spiral');
  assert.equal(strip.closed, false);
  assert.ok(strip.svgLength > 0);
  assert.match(strip.pathData, /^M /);
});

test('the grid is four evenly spaced rows that alternate direction', () => {
  const rows = buildStarterStrips('grid', BOX);
  assert.equal(rows.length, GRID_ROWS);
  const ys = rows.map(row => numbers(row.pathData)[1]);
  const step = BOX.h / (GRID_ROWS - 1);
  ys.forEach((y, i) => assert.ok(Math.abs(y - (BOX.cy - BOX.h / 2 + step * i)) < EPS));
  rows.forEach((row, i) => {
    const [x0, , x1] = numbers(row.pathData);
    assert.equal(row.name, `Row ${i + 1}`);
    assert.ok(Math.abs(Math.abs(x1 - x0) - BOX.w) < EPS);
    if (i % 2 === 0) assert.ok(x0 < x1, `row ${i + 1} runs left to right`);
    else assert.ok(x0 > x1, `row ${i + 1} runs right to left`);
  });
});

test('every starter stays inside its box', () => {
  for (const type of ['line', 'circle', 'square', 'rings', 'spiral', 'grid']) {
    for (const strip of buildStarterStrips(type, BOX)) {
      const nums = numbers(strip.pathData);
      // Skip arc radius and flag numbers: check the endpoints and corners only.
      const points = [];
      if (type === 'rings' || type === 'circle') {
        const radius = strip.svgLength / (2 * Math.PI);
        points.push([BOX.cx - radius, BOX.cy - radius], [BOX.cx + radius, BOX.cy + radius]);
      } else if (type === 'square') {
        const side = strip.svgLength / 4;
        points.push([BOX.cx - side / 2, BOX.cy - side / 2], [BOX.cx + side / 2, BOX.cy + side / 2]);
      } else {
        for (let i = 0; i + 1 < nums.length; i += 2) points.push([nums[i], nums[i + 1]]);
      }
      for (const [x, y] of points) {
        assert.ok(x >= BOX.cx - BOX.w / 2 - EPS && x <= BOX.cx + BOX.w / 2 + EPS, `${type} x ${x}`);
        assert.ok(y >= BOX.cy - BOX.h / 2 - EPS && y <= BOX.cy + BOX.h / 2 + EPS, `${type} y ${y}`);
      }
    }
  }
});

test('circle and square keep the shapes they always had', () => {
  const [circle] = buildStarterStrips('circle', { cx: 320, cy: 200, w: 216, h: 216 });
  assert.equal(circle.pathData, 'M 212 200 A 108 108 0 1 0 428 200 A 108 108 0 1 0 212 200 Z');
  const [square] = buildStarterStrips('square', { cx: 320, cy: 200, w: 216, h: 216 });
  assert.equal(square.pathData, 'M 212 92 H 428 V 308 H 212 Z');
});

test('a plan fills the fitted box when the physical length is longer than the view', () => {
  const plan = planStarterShapes({ type: 'line', visible: { x: 0, y: 0, w: 640, h: 400 }, lengthM: 2, pxPerMm: 3.7795 });
  assert.equal(plan.viewLimited, true);
  assert.ok(Math.abs(plan.totalLength - 384) < EPS);
  assert.ok(plan.strips.every(strip => strip.svgLength > 0));
});

test('a plan keeps a short physical length and stays centred', () => {
  const plan = planStarterShapes({ type: 'circle', visible: { x: 0, y: 0, w: 640, h: 400 }, lengthM: 0.1, pxPerMm: 1 });
  assert.equal(plan.viewLimited, false);
  assert.ok(Math.abs(plan.totalLength - 100) < EPS);
  const [m] = plan.strips[0].pathData.match(/^M ([\d.-]+) ([\d.-]+)/).slice(1).map(Number);
  assert.ok(Math.abs(m - (320 - 100 / (2 * Math.PI))) < 0.01);
});

test('a tiny physical length is raised to a usable minimum', () => {
  const plan = planStarterShapes({ type: 'line', visible: { x: 0, y: 0, w: 640, h: 400 }, lengthM: 0.001, pxPerMm: 1 });
  assert.ok(plan.totalLength >= 20);
});

test('a zoomed-in view sizes shapes to the zoomed view', () => {
  const plan = planStarterShapes({ type: 'rings', visible: { x: 300, y: 180, w: 40, h: 40 }, lengthM: 5, pxPerMm: 3.7795 });
  assert.ok(plan.box.w <= 40 * 0.6 + EPS || plan.box.w === 20);
  assert.equal(plan.strips.length, RING_COUNT);
});

test('LED counts split by length and always add up', () => {
  const counts = distributeLedCounts(100, [10, 20, 30, 40]);
  assert.equal(counts.reduce((a, b) => a + b, 0), 100);
  assert.ok(counts[0] < counts[1] && counts[1] < counts[2] && counts[2] < counts[3], 'longer strips get more');
  assert.ok(counts.every(count => count >= 2));
  const odd = distributeLedCounts(37, [1, 1, 1]);
  assert.equal(odd.reduce((a, b) => a + b, 0), 37);
  assert.deepEqual(distributeLedCounts(37, [123]), [37]);
  assert.ok(distributeLedCounts(9, [1, 5, 50]).every(count => count >= 2));
  assert.equal(distributeLedCounts(9, [1, 5, 50]).reduce((a, b) => a + b, 0), 9);
});

test('true size: length is physical at the piece scale, density and count are untouched', () => {
  const visible = { x: 0, y: 0, w: 640, h: 400 };
  const pxPerMm = 3.7795;
  const plan = planStarterShapes({ type: 'circle', visible, lengthM: 2, pxPerMm, trueSize: true });
  assert.ok(Math.abs(plan.strips[0].svgLength - 2000 * pxPerMm) < 0.01);
  assert.equal(plan.exceedsView, true, 'a 2 m circle is larger than the view, so the view must change');
  const small = planStarterShapes({ type: 'line', visible, lengthM: 0.05, pxPerMm, trueSize: true });
  assert.ok(Math.abs(small.totalLength - 50 * pxPerMm) < 0.01);
  assert.equal(small.exceedsView, false);
  assert.equal(small.box.cx, 320);
  assert.equal(small.box.cy, 200);
  const rings = planStarterShapes({ type: 'rings', visible, lengthM: 1, pxPerMm, trueSize: true });
  assert.ok(Math.abs(rings.totalLength - 1000 * pxPerMm) < 0.01, 'summed ring length is the physical total');
  const counts = distributeLedCounts(60, rings.strips.map(s => s.svgLength));
  assert.equal(counts.reduce((a, b) => a + b, 0), 60);
});
