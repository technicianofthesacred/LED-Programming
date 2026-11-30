// Splits a layer's strips into two halves about the middle of the artwork, so
// the two halves can be linked as a mirror in one press.
//
// Input: the strips in listed order, [{ id, pixels: [{ x, y }] }]. The axis is
// the vertical line through the middle of the bounding box of every pixel. A
// strip is on the first side (left) or the second (right) by its centroid; a
// strip within 2% of the box width of the line is "middle" and joins neither.
// When the vertical split leaves a side empty, the horizontal axis is tried
// (first = top, second = bottom). Nothing splits into two sides -> axis null.

const TOLERANCE = 0.02;

const usable = strip => strip && typeof strip.id === 'string' && Array.isArray(strip.pixels)
  && strip.pixels.some(point => Number.isFinite(point?.x) && Number.isFinite(point?.y));

function sidesAlong(strips, key) {
  const values = strip => strip.pixels.map(point => point[key]).filter(Number.isFinite);
  let low = Infinity;
  let high = -Infinity;
  for (const strip of strips) for (const value of values(strip)) { low = Math.min(low, value); high = Math.max(high, value); }
  const mid = (low + high) / 2;
  const tol = (high - low) * TOLERANCE;
  const first = [];
  const second = [];
  const middle = [];
  for (const strip of strips) {
    const own = values(strip);
    const centre = own.reduce((sum, value) => sum + value, 0) / own.length;
    if (centre < mid - tol) first.push(strip.id);
    else if (centre > mid + tol) second.push(strip.id);
    else middle.push(strip.id);
  }
  return { first, second, middle };
}

export function splitHalves(strips) {
  const list = (Array.isArray(strips) ? strips : []).filter(usable);
  if (list.length < 2) return { axis: null, first: [], second: [], middle: [] };
  for (const [axis, key] of [['vertical', 'x'], ['horizontal', 'y']]) {
    const sides = sidesAlong(list, key);
    if (sides.first.length && sides.second.length) return { axis, ...sides };
  }
  return { axis: null, first: [], second: [], middle: [] };
}
