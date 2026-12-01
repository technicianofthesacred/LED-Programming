import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ADD_STRIP_TOOLS, DEFAULT_ADD_STRIP_TOOL, MIN_DRAG_PX,
  boxFromPoints, constrainLineEnd, densityChoices, dragIsClick, isShapeTool, ledCountForLength,
  lineStrip, penReadout, penStripName, planDraggedShape, plannedCounts, polylineLength, readoutText, safePxPerMm,
} from './addStripTool.js';
import { distributeLedCounts } from './primitiveStarters.js';

test('the tool list has the pen and six shapes, and Line is the default', () => {
  assert.deepEqual(ADD_STRIP_TOOLS.map(tool => tool.key), ['pen', 'line', 'circle', 'square', 'rings', 'spiral', 'grid']);
  assert.equal(DEFAULT_ADD_STRIP_TOOL, 'line');
  assert.equal(isShapeTool('pen'), false);
  assert.equal(isShapeTool('grid'), true);
  assert.equal(isShapeTool('free'), false);
});

test('a drag under six screen pixels is a click', () => {
  assert.equal(MIN_DRAG_PX, 6);
  assert.equal(dragIsClick({ x: 10, y: 10 }, { x: 13, y: 10 }), true);
  assert.equal(dragIsClick({ x: 10, y: 10 }, { x: 13, y: 14 }), true);
  assert.equal(dragIsClick({ x: 10, y: 10 }, { x: 16, y: 10 }), false);
  assert.equal(dragIsClick({ x: 0, y: 0 }, { x: 0, y: 0 }), true);
});

test('boxFromPoints is the box between the points, in any drag direction', () => {
  assert.deepEqual(boxFromPoints({ x: 0, y: 0 }, { x: 100, y: 40 }), { cx: 50, cy: 20, w: 100, h: 40 });
  assert.deepEqual(boxFromPoints({ x: 100, y: 40 }, { x: 0, y: 0 }), { cx: 50, cy: 20, w: 100, h: 40 });
});

test('Shift makes the box a square that grows the way the drag went', () => {
  assert.deepEqual(boxFromPoints({ x: 0, y: 0 }, { x: 100, y: 40 }, { square: true }), { cx: 50, cy: 50, w: 100, h: 100 });
  assert.deepEqual(boxFromPoints({ x: 0, y: 0 }, { x: -30, y: -90 }, { square: true }), { cx: -45, cy: -45, w: 90, h: 90 });
});

test('Shift on a line snaps it to the nearest 45 degrees and keeps its length', () => {
  const flat = constrainLineEnd({ x: 0, y: 0 }, { x: 100, y: 10 });
  assert.ok(Math.abs(flat.y) < 1e-9);
  assert.ok(Math.abs(flat.x - Math.hypot(100, 10)) < 1e-9);
  const diagonal = constrainLineEnd({ x: 0, y: 0 }, { x: 50, y: 60 });
  assert.ok(Math.abs(diagonal.x - diagonal.y) < 1e-9);
  assert.deepEqual(constrainLineEnd({ x: 5, y: 5 }, { x: 5, y: 5 }), { x: 5, y: 5 });
});

test('a line goes from the press point to the release point', () => {
  const [line] = planDraggedShape('line', { x: 10, y: 20 }, { x: 70, y: 100 });
  assert.equal(line.name, 'Line');
  assert.equal(line.pathData, 'M 10 20 L 70 100');
  assert.ok(Math.abs(line.svgLength - 100) < 1e-9);
  assert.equal(line.closed, false);
  assert.deepEqual(lineStrip({ x: 0, y: 0 }, { x: 3, y: 4 }).svgLength, 5);
});

test('circle, square and rings are built from the box by the starter shapes', () => {
  const [circle] = planDraggedShape('circle', { x: 0, y: 0 }, { x: 100, y: 60 });
  assert.equal(circle.name, 'Circle');
  assert.ok(Math.abs(circle.svgLength - Math.PI * 60) < 1e-6);
  const [square] = planDraggedShape('square', { x: 0, y: 0 }, { x: 100, y: 60 });
  assert.equal(square.svgLength, 240);
  assert.equal(planDraggedShape('rings', { x: 0, y: 0 }, { x: 90, y: 90 }).length, 3);
  assert.equal(planDraggedShape('grid', { x: 0, y: 0 }, { x: 90, y: 90 }).length, 4);
  assert.equal(planDraggedShape('spiral', { x: 0, y: 0 }, { x: 90, y: 90 }).length, 1);
});

test('Shift squares up the box a circle is built in', () => {
  const [plain] = planDraggedShape('circle', { x: 0, y: 0 }, { x: 100, y: 60 });
  const [shifted] = planDraggedShape('circle', { x: 0, y: 0 }, { x: 100, y: 60 }, { shift: true });
  assert.ok(shifted.svgLength > plain.svgLength);
  assert.ok(Math.abs(shifted.svgLength - Math.PI * 100) < 1e-6);
});

test('a degenerate drag or an unknown tool plans nothing', () => {
  assert.deepEqual(planDraggedShape('circle', { x: 0, y: 0 }, { x: 100, y: 0 }), []);
  assert.deepEqual(planDraggedShape('line', { x: 4, y: 4 }, { x: 4, y: 4 }), []);
  assert.deepEqual(planDraggedShape('pen', { x: 0, y: 0 }, { x: 9, y: 9 }), []);
  assert.deepEqual(planDraggedShape('line', null, { x: 9, y: 9 }), []);
});

test('the LED count is length over scale times density, rounded, at least one', () => {
  // 500 px at 1 px per mm is 0.5 m; at 60 per metre that is 30.
  assert.equal(ledCountForLength(500, 1, 60), 30);
  assert.equal(ledCountForLength(0, 1, 60), 1);
  assert.equal(ledCountForLength(1, 1, 30), 1);
  assert.equal(ledCountForLength(333, 1, 30), 10);
  assert.equal(ledCountForLength(500, 0, 60), Math.round(500 / 3.7795 / 1000 * 60) || 1);
  assert.equal(safePxPerMm(NaN), 3.7795);
  assert.equal(safePxPerMm(2), 2);
});

test('one strip is counted from its own length', () => {
  const planned = [lineStrip({ x: 0, y: 0 }, { x: 500, y: 0 })];
  const result = plannedCounts(planned, 1, 60);
  assert.deepEqual(result.counts, [30]);
  assert.equal(result.leds, 30);
  assert.equal(result.requested, 30);
  assert.equal(result.metres, 0.5);
  assert.equal(readoutText(result), '30 LEDs, 0.50 m');
});

test('several strips share the total the way creation shares it', () => {
  const planned = planDraggedShape('rings', { x: 0, y: 0 }, { x: 600, y: 600 });
  const result = plannedCounts(planned, 1, 60);
  const lengths = planned.map(strip => strip.svgLength);
  const total = Math.max(1, Math.round(lengths.reduce((a, b) => a + b, 0) / 1000 * 60));
  assert.equal(result.requested, total);
  assert.deepEqual(result.counts, distributeLedCounts(total, lengths));
  assert.equal(result.leds, result.counts.reduce((a, b) => a + b, 0));
  assert.equal(readoutText(result), `3 strips, ${result.leds} LEDs`);
});

test('the readout says LED for one and keeps two decimals of metres', () => {
  assert.equal(readoutText({ leds: 1, metres: 0.014, strips: 1 }), '1 LED, 0.01 m');
  assert.equal(readoutText({ leds: 32, metres: 0.5333, strips: 1 }), '32 LEDs, 0.53 m');
  assert.match(readoutText({ leds: 96, metres: 1.6, strips: 1 }), /^\d+ LEDs?, \d+(\.\d+)? m$/);
});

test('the pen counts straight segments and waits for a second point', () => {
  assert.equal(penReadout([], 1, 60), null);
  assert.equal(penReadout([{ x: 0, y: 0 }], 1, 60), null);
  assert.equal(penReadout([{ x: 0, y: 0 }, { x: 0, y: 0 }], 1, 60), null);
  assert.equal(polylineLength([{ x: 0, y: 0 }, { x: 300, y: 0 }, { x: 300, y: 400 }]), 700);
  const readout = penReadout([{ x: 0, y: 0 }, { x: 300, y: 0 }, { x: 300, y: 400 }], 1, 60);
  assert.equal(readout.leds, 42);
  assert.equal(readout.text, '42 LEDs, 0.70 m');
});

test('the pen names its strip the way the naming step does', () => {
  assert.equal(penStripName(0), 'Strip 1');
  assert.equal(penStripName(4), 'Strip 5');
});

test('the density choices keep the standard reels and add the project when it is odd', () => {
  assert.deepEqual(densityChoices([30, 60, 96, 144], 60), [30, 60, 96, 144]);
  assert.deepEqual(densityChoices([30, 60, 96, 144], 72), [30, 60, 72, 96, 144]);
  assert.deepEqual(densityChoices([30, 60], undefined), [30, 60]);
});
