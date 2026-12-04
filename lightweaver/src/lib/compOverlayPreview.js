// The still comp drawing in Patterns with the arrangement's overlays mixed in.
// Each preview segment is drawn as a gradient along its pixels; this works out
// those gradient stops by laying the overlays (lib/overlays.js) over the
// segment's own palette at a few points along it, at time 0. A drawing, not a
// simulation: the live preview stays Layout's job.

import { mixOverlays, visibleOverlays } from './overlays.js';

const STOPS = 12;

function hexRgb(value) {
  const match = /^#?([0-9a-f]{6})$/i.exec(String(value || '').trim());
  if (!match) return null;
  const n = parseInt(match[1], 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

const hex = ({ r, g, b }) => `#${[r, g, b].map(value => Math.round(value).toString(16).padStart(2, '0')).join('')}`;

// The palette's colour at 0..1 along it.
function paletteAt(palette, at) {
  if (!palette.length) return { r: 0, g: 0, b: 0 };
  if (palette.length === 1) return palette[0];
  const scaled = at * (palette.length - 1);
  const index = Math.min(palette.length - 2, Math.floor(scaled));
  const k = scaled - index;
  const [a, b] = [palette[index], palette[index + 1]];
  return { r: a.r + (b.r - a.r) * k, g: a.g + (b.g - a.g) * k, b: a.b + (b.b - a.b) * k };
}

/**
 * `segments` as compPreviewSegments gives them; `paletteOf(segment)` returns
 * its colours as hex strings. Returns a Map from a segment's target id (or
 * id) to gradient stops (hex strings), or null when the grouping has no
 * overlay showing, so the caller keeps its plain palettes.
 */
export function compOverlayStops(segments = [], grouping = null, paletteOf = segment => segment?.palette) {
  const overlays = visibleOverlays(grouping);
  if (!overlays.length) return null;
  const strips = [];
  const base = new Map();
  for (const segment of segments || []) {
    const pixels = (segment?.pixels || []).filter(point => Number.isFinite(Number(point?.x)) && Number.isFinite(Number(point?.y)));
    if (!pixels.length) continue;
    const palette = (paletteOf(segment) || []).map(hexRgb).filter(Boolean);
    const count = Math.min(STOPS, pixels.length);
    const points = Array.from({ length: count }, (_, index) => {
      const point = pixels[count === 1 ? 0 : Math.round(index * (pixels.length - 1) / (count - 1))];
      return { x: Number(point.x), y: Number(point.y), stripId: point.stripId };
    });
    const id = segment.targetId || segment.id;
    strips.push({ id, pixels: points });
    base.set(id, { leds: points.map((_, index) => paletteAt(palette, count === 1 ? 0 : index / (count - 1))) });
  }
  // A targeted overlay changes only its strips' points (each point knows its strip).
  const mixed = mixOverlays({ baseByStrip: base, overlays, strips, t: 0, grouping, stripOf: (strip, index) => strip.pixels[index]?.stripId ?? strip.id });
  return new Map(strips.map(strip => [strip.id, mixed.get(strip.id).leds.map(led => hex(led || { r: 0, g: 0, b: 0 }))]));
}
