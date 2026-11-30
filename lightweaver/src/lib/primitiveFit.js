// One place that decides how big a new starter shape is.
//
// The owner sizes a shape by eye, so it is sized from what is on screen, never
// from the artwork's units. `visible` is the rectangle the canvas currently
// shows, in artwork units: { x, y, w, h }.

const FALLBACK_VISIBLE = Object.freeze({ x: 0, y: 0, w: 640, h: 400 });

const finitePositive = value => Number.isFinite(value) && value > 0;

// Returns { cx, cy, w, h }: centred on the middle of the visible area and no
// wider or taller than `fraction` of it. `min` is a floor for each side so a
// zoomed-in canvas still gives a shape with room for LEDs.
export function fitPrimitiveBox(visible, { fraction = 0.6, min = 0 } = {}) {
  const source = visible && finitePositive(visible.w) && finitePositive(visible.h)
    && Number.isFinite(visible.x) && Number.isFinite(visible.y)
    ? visible
    : FALLBACK_VISIBLE;
  const share = finitePositive(fraction) ? Math.min(fraction, 1) : 0.6;
  const floor = Number.isFinite(min) && min > 0 ? min : 0;
  return {
    cx: source.x + source.w / 2,
    cy: source.y + source.h / 2,
    w: Math.max(source.w * share, floor),
    h: Math.max(source.h * share, floor),
  };
}

// The rectangle the canvas shows for a base view box, zoom and pan. Matches
// layoutViewBox in layoutGeometry.js, kept here so this module stays pure.
export function visibleRectFromView(viewBox, { zoom = 1, panX = 0, panY = 0 } = {}) {
  const values = String(viewBox ?? '').trim().split(/[\s,]+/).map(Number);
  const base = {
    x: Number.isFinite(values[0]) ? values[0] : 0,
    y: Number.isFinite(values[1]) ? values[1] : 0,
    w: finitePositive(values[2]) ? values[2] : FALLBACK_VISIBLE.w,
    h: finitePositive(values[3]) ? values[3] : FALLBACK_VISIBLE.h,
  };
  const safeZoom = finitePositive(zoom) ? zoom : 1;
  const w = base.w / safeZoom;
  const h = base.h / safeZoom;
  const cx = base.x + base.w / 2 + (Number.isFinite(panX) ? panX : 0);
  const cy = base.y + base.h / 2 + (Number.isFinite(panY) ? panY : 0);
  return { x: cx - w / 2, y: cy - h / 2, w, h };
}
