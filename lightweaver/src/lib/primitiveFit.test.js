import test from 'node:test';
import assert from 'node:assert/strict';

import { fitPrimitiveBox, visibleRectFromView } from './primitiveFit.js';

test('the box is centred on the visible area and takes 60% of each side', () => {
  const box = fitPrimitiveBox({ x: 100, y: 50, w: 640, h: 400 });
  assert.equal(box.cx, 420);
  assert.equal(box.cy, 250);
  assert.ok(Math.abs(box.w - 384) < 1e-9);
  assert.ok(Math.abs(box.h - 240) < 1e-9);
});

test('a zoomed-in view gives a smaller box, never a bigger one', () => {
  const wide = fitPrimitiveBox({ x: 0, y: 0, w: 640, h: 400 });
  const close = fitPrimitiveBox({ x: 200, y: 100, w: 160, h: 100 });
  assert.ok(close.w < wide.w && close.h < wide.h);
  assert.ok(close.w <= 160 * 0.6 + 1e-9 && close.h <= 100 * 0.6 + 1e-9);
});

test('min is a floor for each side', () => {
  const box = fitPrimitiveBox({ x: 0, y: 0, w: 10, h: 10 }, { min: 20 });
  assert.equal(box.w, 20);
  assert.equal(box.h, 20);
});

test('a custom fraction is honoured and capped at the whole view', () => {
  assert.equal(fitPrimitiveBox({ x: 0, y: 0, w: 100, h: 100 }, { fraction: 0.5 }).w, 50);
  assert.equal(fitPrimitiveBox({ x: 0, y: 0, w: 100, h: 100 }, { fraction: 3 }).w, 100);
});

test('a missing or broken view falls back to the default artboard', () => {
  for (const bad of [undefined, null, { x: 0, y: 0, w: 0, h: 10 }, { x: NaN, y: 0, w: 5, h: 5 }]) {
    const box = fitPrimitiveBox(bad);
    assert.equal(box.cx, 320);
    assert.equal(box.cy, 200);
    assert.ok(Math.abs(box.w - 384) < 1e-9);
  }
});

test('visibleRectFromView follows zoom and pan', () => {
  assert.deepEqual(visibleRectFromView('0 0 640 400'), { x: 0, y: 0, w: 640, h: 400 });
  const zoomed = visibleRectFromView('0 0 640 400', { zoom: 2, panX: 100, panY: -50 });
  assert.equal(zoomed.w, 320);
  assert.equal(zoomed.h, 200);
  assert.equal(zoomed.x + zoomed.w / 2, 420);
  assert.equal(zoomed.y + zoomed.h / 2, 150);
});
