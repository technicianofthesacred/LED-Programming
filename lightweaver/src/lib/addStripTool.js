import { buildStarterStrips, distributeLedCounts } from './primitiveStarters.js';
import { flattenPenPath } from './penCurve.js';

// The Add strip tool on the Layout canvas: pure helpers. Nothing here touches
// the DOM or React, so the geometry, the counts and the readout words can be
// tested, previewed and created from the same numbers.

// The shape tools drag out to size; the pen clicks out a path.
export const ADD_STRIP_TOOLS = Object.freeze([
  { key: 'pen', label: 'Pen', hint: 'Click points, drag to curve, double-click or press Enter to finish' },
  { key: 'line', label: 'Line', hint: 'Drag a straight strip' },
  { key: 'circle', label: 'Circle', hint: 'Drag a box for a circle' },
  { key: 'square', label: 'Square', hint: 'Drag a box for a square' },
  { key: 'rings', label: 'Rings', hint: 'Drag a box for three rings' },
  { key: 'spiral', label: 'Spiral', hint: 'Drag a box for a spiral' },
  { key: 'grid', label: 'Grid', hint: 'Drag a box for four rows' },
]);
export const DEFAULT_ADD_STRIP_TOOL = 'line';
export const isShapeTool = key => ADD_STRIP_TOOLS.some(tool => tool.key === key) && key !== 'pen';

// A drag shorter than this many screen pixels is a click, not a shape.
export const MIN_DRAG_PX = 6;
const FALLBACK_PX_PER_MM = 3.7795;

export const safePxPerMm = pxPerMm => (Number.isFinite(pxPerMm) && pxPerMm > 0 ? pxPerMm : FALLBACK_PX_PER_MM);

// Screen-pixel distance between two client points.
export function dragDistance(a, b) {
  return Math.hypot((b?.x ?? 0) - (a?.x ?? 0), (b?.y ?? 0) - (a?.y ?? 0));
}
export const dragIsClick = (a, b, min = MIN_DRAG_PX) => dragDistance(a, b) < min;

// The box between two points, as { cx, cy, w, h } (what buildStarterStrips
// takes). With `square`, both sides become the longer one and the box grows
// away from the press point in the direction of the drag.
export function boxFromPoints(a, b, { square = false } = {}) {
  let dx = b.x - a.x;
  let dy = b.y - a.y;
  if (square) {
    const side = Math.max(Math.abs(dx), Math.abs(dy));
    dx = (dx < 0 ? -1 : 1) * side;
    dy = (dy < 0 ? -1 : 1) * side;
  }
  return { cx: a.x + dx / 2, cy: a.y + dy / 2, w: Math.abs(dx), h: Math.abs(dy) };
}

// A line's end snapped to the nearest 45 degrees about the start (Shift).
export function constrainLineEnd(a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = Math.hypot(dx, dy);
  if (!length) return { x: b.x, y: b.y };
  const step = Math.PI / 4;
  const angle = Math.round(Math.atan2(dy, dx) / step) * step;
  return { x: a.x + Math.cos(angle) * length, y: a.y + Math.sin(angle) * length };
}

const n = value => Number(value.toFixed(3));

// One planned strip for a line from a to b, in the shape planStarterShapes
// returns, so it goes through the same creation path.
export function lineStrip(a, b) {
  return {
    name: 'Line',
    pathData: `M ${n(a.x)} ${n(a.y)} L ${n(b.x)} ${n(b.y)}`,
    svgLength: Math.hypot(b.x - a.x, b.y - a.y),
    closed: false,
    emit: 'dir',
  };
}

// The strips a drag from `a` to `b` makes for `tool`, in planned-strip form
// ([{ name, pathData, svgLength, closed, emit }]). Empty for a degenerate drag.
export function planDraggedShape(tool, a, b, { shift = false } = {}) {
  if (!isShapeTool(tool) || !a || !b) return [];
  let planned;
  if (tool === 'line') {
    planned = [lineStrip(a, shift ? constrainLineEnd(a, b) : b)];
  } else {
    const box = boxFromPoints(a, b, { square: shift });
    if (!(box.w > 0 && box.h > 0)) return [];
    planned = buildStarterStrips(tool, box);
  }
  return planned.every(strip => strip.svgLength > 0) ? planned : [];
}

// LEDs for one length: length in px over px per mm, times LEDs per metre over
// 1000, rounded, never fewer than one. The same formula the pen's naming step
// and the strip list use.
export function ledCountForLength(lengthPx, pxPerMm, density) {
  const metres = (Number(lengthPx) || 0) / safePxPerMm(pxPerMm) / 1000;
  return Math.max(1, Math.round(metres * density));
}

// What creating `planned` would give, worked out the way creation does it:
// the total comes from the combined length, then is shared across the strips
// in proportion to their lengths (distributeLedCounts).
export function plannedCounts(planned, pxPerMm, density) {
  const lengths = planned.map(strip => strip.svgLength);
  const totalLength = lengths.reduce((sum, length) => sum + length, 0);
  const requested = ledCountForLength(totalLength, pxPerMm, density);
  const counts = distributeLedCounts(requested, lengths);
  return {
    requested,
    counts,
    leds: counts.reduce((sum, count) => sum + count, 0),
    metres: totalLength / safePxPerMm(pxPerMm) / 1000,
    strips: planned.length,
  };
}

// "32 LEDs, 0.53 m", or "3 strips, 96 LEDs" when the shape is several strips.
export function readoutText({ leds, metres, strips = 1 }) {
  const ledWord = `${leds} ${leds === 1 ? 'LED' : 'LEDs'}`;
  if (strips > 1) return `${strips} strips, ${ledWord}`;
  return `${ledWord}, ${metres.toFixed(2)} m`;
}

// Total length of a path of straight segments.
export function polylineLength(points) {
  let total = 0;
  for (let i = 1; i < (points?.length || 0); i += 1) {
    total += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  }
  return total;
}

// The one line of help under the tray for a tool, or ''.
export function trayHint(tool) {
  if (tool === 'pen') return 'Drag to curve. Hold Option to draw without snapping.';
  if (tool === 'line') return 'Hold Option to draw without snapping.';
  return '';
}

// The pen's running readout, from the clicked points (a point dragged out
// carries a curve handle, so the length is the curved one). Null until a
// segment exists.
export function penReadout(points, pxPerMm, density) {
  if (!points || points.length < 2) return null;
  const length = polylineLength(flattenPenPath(points));
  if (!(length > 0)) return null;
  const leds = ledCountForLength(length, pxPerMm, density);
  return { leds, metres: length / safePxPerMm(pxPerMm) / 1000, strips: 1, text: readoutText({ leds, metres: length / safePxPerMm(pxPerMm) / 1000, strips: 1 }) };
}

// The default name the pen's naming step prefills.
export const penStripName = stripCount => `Strip ${stripCount + 1}`;

// Density choices for the tray: the standard reels, plus the project's own
// when it is not one of them.
export function densityChoices(standard, current) {
  const values = new Set(standard);
  if (Number.isFinite(current) && current > 0) values.add(current);
  return [...values].sort((x, y) => x - y);
}
