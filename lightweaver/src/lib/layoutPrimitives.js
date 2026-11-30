import { buildStarterStrips } from './primitiveStarters.js';

export const STARTER_PRIMITIVES = Object.freeze([
  { key: 'line', label: 'Line' },
  { key: 'circle', label: 'Circle' },
  { key: 'square', label: 'Square' },
  { key: 'rings', label: 'Rings' },
  { key: 'spiral', label: 'Spiral' },
  { key: 'grid', label: 'Grid' },
  { key: 'free', label: 'Free draw' },
]);

export const DEFAULT_STARTER_PIXEL_COUNT = 37;

function parseViewBox(viewBox = '0 0 640 400') {
  const values = String(viewBox).trim().split(/[\s,]+/).map(Number);
  return {
    x: Number.isFinite(values[0]) ? values[0] : 0,
    y: Number.isFinite(values[1]) ? values[1] : 0,
    w: Number.isFinite(values[2]) && values[2] > 0 ? values[2] : 640,
    h: Number.isFinite(values[3]) && values[3] > 0 ? values[3] : 400,
  };
}

// A strip definition from one planned starter strip (see planStarterShapes).
export function starterStripDefinition(planned, {
  id = 'strip-1',
  pixelCount = DEFAULT_STARTER_PIXEL_COUNT,
  color = 'oklch(78% 0.14 40)',
} = {}) {
  return {
    id,
    sourceLayerId: null,
    sourcePathId: null,
    name: planned.name,
    pathData: planned.pathData,
    svgLength: planned.svgLength,
    closed: planned.closed,
    pixelCount: Math.max(1, Math.round(Number(pixelCount) || DEFAULT_STARTER_PIXEL_COUNT)),
    color,
    x: 0,
    y: 0,
    emit: planned.emit,
    angle: 0,
    reversed: false,
    speed: 1,
    brightness: 1,
    hueShift: 0,
    patternId: null,
  };
}

// Single-strip starters at the artwork's own default size. New shapes on the
// canvas are sized to the view instead (planStarterShapes); this stays for
// callers that only know a view box.
export function createPrimitiveStripDefinition({
  type,
  viewBox = '0 0 640 400',
  pixelCount = DEFAULT_STARTER_PIXEL_COUNT,
  id = 'strip-1',
  color = 'oklch(78% 0.14 40)',
} = {}) {
  const vb = parseViewBox(viewBox);
  const cx = vb.x + vb.w / 2;
  const cy = vb.y + vb.h / 2;
  const shortSide = Math.min(vb.w, vb.h);
  const extent = type === 'circle' || type === 'square' ? shortSide * 0.54 : vb.w * 0.6;
  const [planned] = buildStarterStrips(type === 'circle' || type === 'square' ? type : 'line',
    { cx, cy, w: extent, h: extent });
  return starterStripDefinition(planned, { id, pixelCount, color });
}
