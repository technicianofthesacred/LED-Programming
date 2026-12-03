import { absolutizePath } from './svgFlatten.js';

// Pure helpers for the Add strip tool's pen curves and snapping. Nothing here
// touches the DOM or React.
//
// A pen anchor is { x, y } for a corner, or { x, y, hx, hy } for a smooth point
// whose outgoing curve handle sits at (hx, hy), in the same coordinates. The
// incoming handle is the mirror of the outgoing one, as in a vector pen.
//
// Strips are stored as plain polylines (M/L), which is what free-drawn strips
// have always been, so a curved pen path is flattened to a dense polyline when
// it is measured, previewed and committed. Imported SVG curves keep their C
// commands and are measured by the browser; a pen path does not need that.

// Screen pixels within which a point snaps to a target.
export const SNAP_RADIUS_PX = 8;
// Roughly one polyline point per this many SVG units along a curve.
const FLATTEN_STEP = 2;
const MIN_SEGMENTS = 4;
const MAX_SEGMENTS = 256;

export const hasHandle = anchor => Number.isFinite(anchor?.hx) && Number.isFinite(anchor?.hy);

const outHandle = anchor => (hasHandle(anchor) ? { x: anchor.hx, y: anchor.hy } : { x: anchor.x, y: anchor.y });
const inHandle = anchor => (hasHandle(anchor)
  ? { x: 2 * anchor.x - anchor.hx, y: 2 * anchor.y - anchor.hy }
  : { x: anchor.x, y: anchor.y });

// Points along one cubic Bezier, excluding the start and including the end.
export function flattenCubic(p0, c1, c2, p1) {
  const controlLength = Math.hypot(c1.x - p0.x, c1.y - p0.y)
    + Math.hypot(c2.x - c1.x, c2.y - c1.y)
    + Math.hypot(p1.x - c2.x, p1.y - c2.y);
  const count = Math.min(MAX_SEGMENTS, Math.max(MIN_SEGMENTS, Math.ceil(controlLength / FLATTEN_STEP)));
  const out = [];
  for (let i = 1; i <= count; i += 1) {
    const t = i / count;
    const u = 1 - t;
    const a = u * u * u;
    const b = 3 * u * u * t;
    const c = 3 * u * t * t;
    const d = t * t * t;
    out.push({
      x: a * p0.x + b * c1.x + c * c2.x + d * p1.x,
      y: a * p0.y + b * c1.y + c * c2.y + d * p1.y,
    });
  }
  return out;
}

// The polyline for a list of anchors. A pair with no handle on either end is a
// straight segment, so a path of plain clicks comes back exactly as given.
export function flattenPenPath(anchors) {
  if (!anchors?.length) return [];
  const points = [{ x: anchors[0].x, y: anchors[0].y }];
  for (let i = 1; i < anchors.length; i += 1) {
    const a = anchors[i - 1];
    const b = anchors[i];
    if (!hasHandle(a) && !hasHandle(b)) {
      points.push({ x: b.x, y: b.y });
    } else {
      points.push(...flattenCubic(a, outHandle(a), inHandle(b), b));
    }
  }
  return points;
}

// Length of the flattened path: the curved length, which the LED count uses.
export function penPathLength(anchors) {
  const points = flattenPenPath(anchors);
  let total = 0;
  for (let i = 1; i < points.length; i += 1) {
    total += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  }
  return total;
}

// Does any anchor curve? Plain click paths keep their old code path.
export const penPathCurves = anchors => Boolean(anchors?.some(hasHandle));

// "M x y L x y ..." for a polyline, three decimals, trimmed.
export function polylinePathData(points) {
  const fmt = value => Number.parseFloat(Number(value).toFixed(3)).toString();
  return points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${fmt(p.x)} ${fmt(p.y)}`).join(' ');
}

// The first and last point of a path, or null. Z closes back to the start.
export function pathEndpoints(pathData) {
  const segments = absolutizePath(pathData);
  let first = null;
  let last = null;
  let start = null;
  for (const seg of segments) {
    if (seg.cmd === 'Z') {
      if (start) last = { x: start.x, y: start.y };
      continue;
    }
    if (!Number.isFinite(seg.x) || !Number.isFinite(seg.y)) continue;
    if (seg.cmd === 'M') start = { x: seg.x, y: seg.y };
    if (!first) first = { x: seg.x, y: seg.y };
    last = { x: seg.x, y: seg.y };
  }
  return first && last ? { first, last } : null;
}

// Both ends of every strip, on the canvas (the strip's own offset applied).
export function stripEndpointTargets(strips) {
  const targets = [];
  for (const strip of strips || []) {
    const ends = pathEndpoints(strip?.pathData);
    if (!ends) continue;
    const dx = Number(strip.x) || 0;
    const dy = Number(strip.y) || 0;
    targets.push({ x: ends.first.x + dx, y: ends.first.y + dy, kind: 'end' });
    if (ends.last.x !== ends.first.x || ends.last.y !== ends.first.y) {
      targets.push({ x: ends.last.x + dx, y: ends.last.y + dy, kind: 'end' });
    }
  }
  return targets;
}

// The nearest target within `radius`, or null.
export function findSnapTarget(point, targets, radius) {
  if (!point || !targets?.length || !(radius > 0)) return null;
  let best = null;
  let bestDistance = radius;
  for (const target of targets) {
    const distance = Math.hypot(target.x - point.x, target.y - point.y);
    if (distance <= bestDistance) {
      best = target;
      bestDistance = distance;
    }
  }
  return best;
}

// Where a point lands after snapping: { point, target }. `bypass` (Option/Alt
// held) turns snapping off and returns the point untouched.
export function resolveSnap(point, targets, radius, { bypass = false } = {}) {
  if (bypass) return { point, target: null };
  const target = findSnapTarget(point, targets, radius);
  return target ? { point: { x: target.x, y: target.y }, target } : { point, target: null };
}

// What the pen can snap to: strip ends, plus the start of the path being drawn
// once it has enough points to close into a loop.
export function penSnapTargets(strips, waypoints) {
  const targets = stripEndpointTargets(strips);
  if (waypoints?.length >= 2) targets.push({ x: waypoints[0].x, y: waypoints[0].y, kind: 'start' });
  return targets;
}
