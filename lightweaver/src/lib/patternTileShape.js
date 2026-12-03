// Pattern bank tiles drawn on the shape of the piece. The project's placed
// lights are thinned to a few dozen, fitted into a small box, and each pattern
// is rendered ONCE (one static frame) onto them. Only a hovered or selected
// tile animates; see src/v3/PatternShapeTile.jsx.

import { compilePattern, normalizePalette, renderPixelFrame } from './frameEngine.js';
import { resolvePreviewPatternId } from './patternPiecePreview.js';

export const TILE_SHAPE_MAX_POINTS = 48;
export const TILE_SHAPE_BOX = Object.freeze({ w: 96, h: 44, margin: 5 });
// A moment where most patterns already show their character.
export const TILE_SHAPE_STILL_SECONDS = 1.7;

const CACHE_LIMIT = 600;
const frameCache = new Map();
const fnCache = new Map();

function finite(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

// Thin the placed lights to about `max` and fit them into the tile box,
// keeping the aspect ratio. Lights that are off in the wiring are skipped.
export function tileShapePoints(pts, { max = TILE_SHAPE_MAX_POINTS, box = TILE_SHAPE_BOX, offIndexes = [] } = {}) {
  const off = new Set(offIndexes);
  const placed = [];
  (Array.isArray(pts) ? pts : []).forEach((pt, index) => {
    const x = finite(pt?.x);
    const y = finite(pt?.y);
    if (x === null || y === null || off.has(index)) return;
    placed.push({ x, y });
  });
  if (!placed.length) return [];
  const limit = Math.max(1, Math.floor(max));
  const picked = [];
  if (placed.length <= limit) picked.push(...placed);
  else {
    for (let i = 0; i < limit; i += 1) picked.push(placed[Math.floor((i * placed.length) / limit)]);
  }
  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
  for (const pt of picked) {
    minX = Math.min(minX, pt.x); maxX = Math.max(maxX, pt.x);
    minY = Math.min(minY, pt.y); maxY = Math.max(maxY, pt.y);
  }
  // Lights stacked on one spot have no shape to draw; the strip serves better.
  if (maxX - minX < 1e-6 && maxY - minY < 1e-6) return [];
  const spanX = Math.max(maxX - minX, 1e-6);
  const spanY = Math.max(maxY - minY, 1e-6);
  const innerW = box.w - box.margin * 2;
  const innerH = box.h - box.margin * 2;
  const scale = Math.min(innerW / spanX, innerH / spanY);
  const offsetX = (box.w - spanX * scale) / 2;
  const offsetY = (box.h - spanY * scale) / 2;
  const round = value => Math.round(value * 10) / 10;
  return picked.map((pt, index) => ({
    x: round(offsetX + (pt.x - minX) * scale),
    y: round(offsetY + (pt.y - minY) * scale),
    p: picked.length > 1 ? index / (picked.length - 1) : 0.5,
  }));
}

// Small stable string for a tile geometry, used in cache keys.
export function tileShapeHash(points) {
  let hash = 2166136261;
  for (const pt of points || []) {
    hash = Math.imul(hash ^ Math.round(pt.x * 10), 16777619) >>> 0;
    hash = Math.imul(hash ^ Math.round(pt.y * 10), 16777619) >>> 0;
  }
  return `${(points || []).length}:${hash.toString(36)}`;
}

function compiled(codeId) {
  if (!fnCache.has(codeId)) fnCache.set(codeId, compilePattern(codeId));
  return fnCache.get(codeId);
}

// Dot colours for one pattern at time t on the tile points. Returns null when
// the pattern has no runnable code (callers then draw the strip).
export function renderTileShapeColors({ patternId, palette, points, t = TILE_SHAPE_STILL_SECONDS }) {
  const codeId = resolvePreviewPatternId(patternId);
  if (!codeId || !points?.length) return null;
  const fn = compiled(codeId);
  if (!fn) return null;
  const frame = renderPixelFrame({
    t,
    strips: [{ id: 'tile', pts: points, brightness: 1, speed: 1 }],
    patternId: codeId,
    activeFn: fn,
    paletteNorm: normalizePalette(palette),
  });
  return points.map((_, i) => {
    const c = frame.pixels[i] || { r: 0, g: 0, b: 0 };
    return `rgb(${c.r},${c.g},${c.b})`;
  });
}

// One cached still: [{ x, y, color }] for the tile, or null with no code.
export function tileShapeDots({ patternId, palette, points, geometryHash = tileShapeHash(points) }) {
  const key = `${patternId}|${(palette || []).join(',')}|${geometryHash}`;
  if (frameCache.has(key)) return frameCache.get(key);
  const colors = renderTileShapeColors({ patternId, palette, points });
  const dots = colors ? points.map((pt, i) => ({ x: pt.x, y: pt.y, color: colors[i] })) : null;
  if (frameCache.size >= CACHE_LIMIT) frameCache.delete(frameCache.keys().next().value);
  frameCache.set(key, dots);
  return dots;
}

export function tileShapeCacheSize() { return frameCache.size; }
export function clearTileShapeCache() { frameCache.clear(); }
