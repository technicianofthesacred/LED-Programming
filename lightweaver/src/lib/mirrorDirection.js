// Which way a mirror layer must play to look like a reflection of its source.
// Each argument is a line's pixels in play order, [{ x, y }], across all its
// strips. The mirror axis is the perpendicular bisector of the segment between
// the two centroids. Reflect the source's direction (first pixel to last)
// across that axis; if the mirror line runs against that reflection, it has to
// be played reversed. Anything that cannot be judged says false (no flip).

const centroid = points => {
  let x = 0;
  let y = 0;
  for (const point of points) { x += point.x; y += point.y; }
  return { x: x / points.length, y: y / points.length };
};

export function mirrorNeedsFlip(sourcePoints, mirrorPoints) {
  if (!Array.isArray(sourcePoints) || !Array.isArray(mirrorPoints)) return false;
  if (sourcePoints.length < 2 || mirrorPoints.length < 2) return false;
  const cs = centroid(sourcePoints);
  const cm = centroid(mirrorPoints);
  const gap = Math.hypot(cm.x - cs.x, cm.y - cs.y);
  if (!(gap >= 1e-6)) return false;
  const n = { x: (cm.x - cs.x) / gap, y: (cm.y - cs.y) / gap };
  const first = points => points[0];
  const last = points => points[points.length - 1];
  const d = { x: last(sourcePoints).x - first(sourcePoints).x, y: last(sourcePoints).y - first(sourcePoints).y };
  const e = { x: last(mirrorPoints).x - first(mirrorPoints).x, y: last(mirrorPoints).y - first(mirrorPoints).y };
  const dn = d.x * n.x + d.y * n.y;
  const r = { x: d.x - 2 * dn * n.x, y: d.y - 2 * dn * n.y };
  const dot = e.x * r.x + e.y * r.y;
  if (!Number.isFinite(dot) || Math.abs(dot) < 1e-9) return false;
  return dot < 0;
}
