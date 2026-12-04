import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clampFloating, defaultDock, dockedOrder, dockPanel, floatPanel, insertionIndex, moveDocked, normaliseDock, resetDock, setHeight,
} from './panelDock.js';

test('the default order is patterns, comps, layers, advanced', () => {
  assert.deepEqual(defaultDock().order, ['patterns', 'comps', 'layers', 'advanced']);
  assert.deepEqual(resetDock(), defaultDock());
});

test('normalise drops unknown ids, repeats, and adds missing panels in their default place', () => {
  const state = normaliseDock({ order: ['advanced', 'bogus', 'layers', 'advanced'] });
  // advanced and layers keep the saved order; the missing two go back in front of them.
  assert.deepEqual(state.order, ['patterns', 'comps', 'advanced', 'layers']);
  // comps follows patterns when patterns is present
  assert.deepEqual(normaliseDock({ order: ['patterns', 'layers', 'advanced'] }).order, ['patterns', 'comps', 'layers', 'advanced']);
  assert.deepEqual(normaliseDock({ order: ['layers', 'advanced'] }).order, ['patterns', 'comps', 'layers', 'advanced']);
});

test('normalise survives garbage and clamps numbers', () => {
  assert.deepEqual(normaliseDock(null), defaultDock());
  assert.deepEqual(normaliseDock('x'), defaultDock());
  const state = normaliseDock({
    floating: { patterns: { x: 10, y: 20, w: 9999, h: 5 }, layers: { x: 'a', y: 1 }, nope: { x: 1, y: 1 } },
    heights: { advanced: 3, layers: -4, comps: 'x' },
  });
  assert.deepEqual(state.floating.patterns, { x: 10, y: 20, w: 560, h: 80 });
  assert.equal(state.floating.layers, undefined);
  assert.equal(state.floating.nope, undefined);
  assert.equal(state.heights.advanced, 60);
  assert.equal(state.heights.layers, undefined);
});

test('moveDocked reorders and un-floats', () => {
  let state = defaultDock();
  state = moveDocked(state, 'patterns', 2);
  assert.deepEqual(state.order, ['comps', 'layers', 'patterns', 'advanced']);
  state = floatPanel(state, 'comps', { x: 5, y: 5, w: 300, h: null });
  assert.deepEqual(dockedOrder(state), ['layers', 'patterns', 'advanced']);
  state = dockPanel(state, 'comps', 0);
  assert.deepEqual(dockedOrder(state), ['comps', 'layers', 'patterns', 'advanced']);
  assert.equal(state.floating.comps, undefined);
  assert.deepEqual(moveDocked(state, 'bogus', 0), state);
});

test('moveDocked counts only docked panels for the index', () => {
  let state = floatPanel(defaultDock(), 'comps', { x: 5, y: 5, w: 300, h: null });
  state = moveDocked(state, 'advanced', 1);
  assert.deepEqual(dockedOrder(state), ['patterns', 'advanced', 'layers']);
});

test('setHeight sets, clamps and clears', () => {
  let state = setHeight(defaultDock(), 'advanced', 200);
  assert.equal(state.heights.advanced, 200);
  assert.equal(setHeight(state, 'advanced', 10).heights.advanced, 60);
  assert.equal(setHeight(state, 'advanced', null).heights.advanced, undefined);
});

test('clampFloating keeps the title bar on screen and leaves a fine state alone', () => {
  const fine = floatPanel(defaultDock(), 'patterns', { x: 100, y: 100, w: 300, h: null });
  assert.equal(clampFloating(fine, { width: 1440, height: 900 }), fine);
  const off = floatPanel(defaultDock(), 'patterns', { x: 5000, y: 5000, w: 300, h: 400 });
  const clamped = clampFloating(off, { width: 1000, height: 700 });
  assert.ok(clamped.floating.patterns.x + 300 <= 1000);
  assert.ok(clamped.floating.patterns.y <= 700 - 26);
  assert.ok(clamped.floating.patterns.h >= 80);
});

test('insertionIndex compares the pointer with each midpoint', () => {
  assert.equal(insertionIndex(5, [30, 90, 200]), 0);
  assert.equal(insertionIndex(100, [30, 90, 200]), 2);
  assert.equal(insertionIndex(999, [30, 90, 200]), 3);
});
