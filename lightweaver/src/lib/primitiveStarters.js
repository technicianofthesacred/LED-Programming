import { fitPrimitiveBox } from './primitiveFit.js';

// Path generators for the starter shapes. Every generator takes a box
// { cx, cy, w, h } and returns strips that sit inside it. Nothing here touches
// the DOM, so the shapes can be tested and previewed from the same numbers.

const n = value => Number(value.toFixed(3));
const TAU = Math.PI * 2;

export const RING_COUNT = 3;
export const SPIRAL_TURNS = 3;
export const SPIRAL_STEPS_PER_TURN = 72;
export const GRID_ROWS = 4;
export const MIN_STARTER_STRIP_LENGTH = 20;

export const MULTI_STRIP_STARTERS = Object.freeze(['rings', 'grid']);
export const isMultiStripStarter = type => MULTI_STRIP_STARTERS.includes(type);

function circlePath(cx, cy, radius) {
  return `M ${n(cx - radius)} ${n(cy)} A ${n(radius)} ${n(radius)} 0 1 0 ${n(cx + radius)} ${n(cy)} A ${n(radius)} ${n(radius)} 0 1 0 ${n(cx - radius)} ${n(cy)} Z`;
}

// Starts at the top and runs clockwise (sweep flag 1 is clockwise on screen).
function ringPath(cx, cy, radius) {
  return `M ${n(cx)} ${n(cy - radius)} A ${n(radius)} ${n(radius)} 0 1 1 ${n(cx)} ${n(cy + radius)} A ${n(radius)} ${n(radius)} 0 1 1 ${n(cx)} ${n(cy - radius)} Z`;
}

export function spiralPoints(cx, cy, radius, { turns = SPIRAL_TURNS, stepsPerTurn = SPIRAL_STEPS_PER_TURN } = {}) {
  const steps = Math.max(2, Math.round(turns * stepsPerTurn));
  const points = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const angle = t * turns * TAU;
    const r = radius * t;
    // Angle zero points up and grows clockwise, like the rings.
    points.push({ x: cx + r * Math.sin(angle), y: cy - r * Math.cos(angle) });
  }
  return points;
}

function polylineLength(points) {
  let total = 0;
  for (let i = 1; i < points.length; i += 1) {
    total += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  }
  return total;
}

// Returns [{ name, pathData, svgLength, closed, emit }] for one starter type.
export function buildStarterStrips(type, box) {
  const { cx, cy, w, h } = box;
  const side = Math.min(w, h);
  if (type === 'circle') {
    const radius = side / 2;
    return [{ name: 'Circle', pathData: circlePath(cx, cy, radius), svgLength: TAU * radius, closed: true, emit: 'omni' }];
  }
  if (type === 'square') {
    const left = cx - side / 2;
    const top = cy - side / 2;
    return [{
      name: 'Square',
      pathData: `M ${n(left)} ${n(top)} H ${n(left + side)} V ${n(top + side)} H ${n(left)} Z`,
      svgLength: side * 4,
      closed: true,
      emit: 'omni',
    }];
  }
  if (type === 'rings') {
    const outer = side / 2;
    return Array.from({ length: RING_COUNT }, (_, i) => {
      const radius = outer * (i + 1) / RING_COUNT;
      return { name: `Ring ${i + 1}`, pathData: ringPath(cx, cy, radius), svgLength: TAU * radius, closed: true, emit: 'omni' };
    });
  }
  if (type === 'spiral') {
    const points = spiralPoints(cx, cy, side / 2);
    const pathData = points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${n(p.x)} ${n(p.y)}`).join(' ');
    return [{ name: 'Spiral', pathData, svgLength: polylineLength(points), closed: false, emit: 'dir' }];
  }
  if (type === 'grid') {
    const left = cx - w / 2;
    const right = cx + w / 2;
    const top = cy - h / 2;
    return Array.from({ length: GRID_ROWS }, (_, i) => {
      const y = top + h * i / (GRID_ROWS - 1);
      const leftToRight = i % 2 === 0;
      const from = leftToRight ? left : right;
      const to = leftToRight ? right : left;
      return { name: `Row ${i + 1}`, pathData: `M ${n(from)} ${n(y)} L ${n(to)} ${n(y)}`, svgLength: w, closed: false, emit: 'dir' };
    });
  }
  // line, and anything unknown
  return [{ name: 'Line', pathData: `M ${n(cx - w / 2)} ${n(cy)} L ${n(cx + w / 2)} ${n(cy)}`, svgLength: w, closed: false, emit: 'dir' }];
}

const sumLength = strips => strips.reduce((total, strip) => total + strip.svgLength, 0);

// The width and height a starter covers when built in `box`.
export function starterExtent(type, box) {
  const side = Math.min(box.w, box.h);
  if (type === 'line') return { w: box.w, h: 0 };
  if (type === 'grid') return { w: box.w, h: box.h };
  return { w: side, h: side };
}

// Sizes a starter to the canvas. The shape fills the fitted box, unless the
// owner's physical length (lengthM metres at pxPerMm) is shorter, in which case
// it shrinks to that length about the same centre. `viewLimited` says the
// physical length did not fit, so the caller has to decide what gives.
//
// With `trueSize` the physical length always wins: the shape is drawn at
// lengthM x 1000 x pxPerMm however large that is, centred on the view, and
// `exceedsView` says whether it spills outside the visible area (so the caller
// can change the view instead of the data).
export function planStarterShapes({ type, visible, lengthM, pxPerMm, fraction = 0.6, trueSize = false }) {
  const probe = buildStarterStrips(type, { cx: 0, cy: 0, w: 1, h: 1 });
  const minTotal = MIN_STARTER_STRIP_LENGTH * probe.length;
  const box = fitPrimitiveBox(visible, { fraction, min: MIN_STARTER_STRIP_LENGTH });
  let strips = buildStarterStrips(type, box);
  const fitLength = sumLength(strips);
  const wanted = Number(lengthM) > 0 && Number(pxPerMm) > 0 ? Number(lengthM) * 1000 * Number(pxPerMm) : Infinity;
  const target = Math.max(wanted, minTotal);
  const viewLimited = target > fitLength;
  let finalBox = box;
  if ((trueSize || !viewLimited) && fitLength > 0 && Number.isFinite(target)) {
    const factor = target / fitLength;
    finalBox = { cx: box.cx, cy: box.cy, w: box.w * factor, h: box.h * factor };
    strips = buildStarterStrips(type, finalBox);
  }
  const extent = starterExtent(type, finalBox);
  const area = visible && visible.w > 0 && visible.h > 0 ? visible : { w: 640, h: 400 };
  const exceedsView = extent.w > area.w + 1e-6 || extent.h > area.h + 1e-6;
  return { strips, box: finalBox, totalLength: sumLength(strips), viewLimited, exceedsView };
}

// Splits `total` LEDs across strips in proportion to their lengths. Largest
// remainder, so the parts always add up to `total`; every strip gets at least
// `floor` when the total allows it.
export function distributeLedCounts(total, lengths, floor = 2) {
  const count = Math.max(0, Math.round(Number(total) || 0));
  const size = lengths.length;
  if (!size) return [];
  if (size === 1) return [Math.max(1, count)];
  const each = count >= floor * size ? floor : Math.min(1, Math.floor(count / size));
  const weights = lengths.map(length => (Number(length) > 0 ? Number(length) : 0));
  const weightTotal = weights.reduce((a, b) => a + b, 0) || size;
  const spare = count - each * size;
  const shares = weights.map(weight => (weightTotal ? (weight || 1) / (weightTotal || 1) : 1 / size) * Math.max(0, spare));
  const counts = shares.map(share => each + Math.floor(share));
  let left = count - counts.reduce((a, b) => a + b, 0);
  const order = shares.map((share, i) => ({ i, frac: share - Math.floor(share) })).sort((a, b) => b.frac - a.frac);
  for (let k = 0; left > 0 && order.length; k = (k + 1) % order.length, left -= 1) counts[order[k].i] += 1;
  return counts.map(c => Math.max(1, c));
}
