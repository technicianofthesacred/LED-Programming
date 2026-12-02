import test from 'node:test';
import assert from 'node:assert/strict';
import { rowGap, rowShifts } from './usePointerDrag.js';

const row = (height, extra = {}) => ({ height, lifted: false, drop: null, ...extra });

test('rows between the carried row and its landing place slide up to open the gap there', () => {
  // Carrying row 2 down to land after row 5.
  const shifts = rowShifts([row(20), row(20, { lifted: true }), row(20), row(20), row(20, { drop: 'after' }), row(20)]);
  assert.deepEqual(shifts, [0, 0, -20, -20, -20, 0]);
});

test('carrying a row up slides the rows it passes down', () => {
  const shifts = rowShifts([row(20), row(20, { drop: 'before' }), row(20), row(20, { lifted: true }), row(20)]);
  assert.deepEqual(shifts, [0, 20, 20, 0, 0]);
});

test('several carried rows open a gap as tall as all of them, and rows of different heights are respected', () => {
  const shifts = rowShifts([row(20, { lifted: true }), row(30, { lifted: true }), row(20), row(20, { drop: 'after' }), row(20)]);
  assert.deepEqual(shifts, [0, 0, -50, -50, 0]);
});

test('with no landing place beside a row, nothing slides', () => {
  assert.equal(rowShifts([row(20, { lifted: true }), row(20, { drop: 'into' }), row(20)]), null);
});

test('the gap sits where the carried rows will land, allowing for the rows that closed up above it', () => {
  // Carrying row 2 down to land after row 5: the gap is one row up from row 6's resting place.
  assert.deepEqual(rowGap([row(20), row(20, { lifted: true }), row(20), row(20), row(20, { drop: 'after' }), row(20)]), { insertAt: 5, offset: -20, height: 20 });
  // Carrying a row up: nothing above the landing place has closed.
  assert.deepEqual(rowGap([row(20), row(20, { drop: 'before' }), row(20), row(20, { lifted: true })]), { insertAt: 1, offset: 0, height: 20 });
  assert.equal(rowGap([row(20, { lifted: true }), row(20)]), null);
});
