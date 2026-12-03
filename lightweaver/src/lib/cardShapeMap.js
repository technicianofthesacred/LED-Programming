/**
 * cardShapeMap.js — the LED position table ("LWPOS1") the card needs to play
 * shape patterns (radius and angle around the piece, not order along a strip).
 *
 * ORDER CONVENTION. The table is in PHYSICAL order: entry j is where the j-th
 * physical LED (output by output, run by run, in wire order) actually sits. It
 * is `pixelsInPlaybackOrder(compiledWiring)`, which folds in every run's
 * `playbackReversed ?? reversed`, so a reversed run's coordinates are already
 * reversed here. The card renders in LOGICAL order (zone/pixel index, then
 * copies reversed segments onto the LEDs), so it must apply the same segment
 * reversal to this table ONCE at load (the helper extracted from
 * `mapColorJourneyPhasesToLogical`) to get the position of each logical pixel.
 * Reversing it a second time, or not at all, shows the pattern backwards on a
 * reversed run. Logical order would be `compiledWiring.pixels`.
 *
 * COORDINATES. Identical to renderPixelFrame: one range for both axes,
 * `((patternX ?? x) - minX) / range` with bounds taken over the points of every
 * visible strip (frameEngine.js normalizedPatternPoint / getNormBounds). A
 * pixel is looked up by `(stripId, sourceLed)` in the strip's render points, so
 * kaleidoscope `patternX/Y` and flipped paths match the preview. Pixels with no
 * strip point (inactive gaps, unassigned, hidden strips) are inactive.
 *
 * FORMAT (little-endian). 32-byte header: "LWPOS", 0x01, u16 count, u16 flags
 * (0), 22 zero bytes. Then `count` x { u16 x, u16 y }, value = round(clamp01(v)
 * * 65535) with active values capped at 65534; 0xFFFF,0xFFFF marks an inactive
 * pixel, drawn black.
 */

import { getNormBounds, normalizedPatternPoint } from './frameEngine.js';
import { normalizeProjectRenderStrips } from './renderGeometry.js';
import { pixelsInPlaybackOrder } from './wiringCompiler.js';

export const SHAPE_MAP_HEADER_BYTES = 32;
export const SHAPE_MAP_MAX_PIXELS = 16384;
export const SHAPE_MAP_INACTIVE = 0xffff;
const MAGIC = [0x4c, 0x57, 0x50, 0x4f, 0x53, 0x01]; // "LWPOS" + version 1

function quantize(value) {
  const v = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
  return Math.min(65534, Math.round(v * 65535));
}

async function sha256Hex(bytes) {
  const cryptoImpl = globalThis.crypto;
  if (!cryptoImpl?.subtle?.digest) throw new Error('Secure SHA-256 hashing is unavailable');
  const digest = new Uint8Array(await cryptoImpl.subtle.digest('SHA-256', bytes));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function buildShapeMap({ strips = [], compiledWiring } = {}) {
  const renderStrips = (Array.isArray(strips) ? strips : []).flatMap(strip => {
    if (!strip || strip.hidden) return [];
    return Array.isArray(strip.pts) ? [strip] : normalizeProjectRenderStrips([strip]);
  }).filter(strip => !strip.hidden);
  const bounds = getNormBounds(renderStrips.flatMap(strip => strip.pts || []));
  const ptsByStrip = new Map(renderStrips.map(strip => [strip.id, strip.pts || []]));

  const order = pixelsInPlaybackOrder(compiledWiring);
  const count = order.length;
  if (count > SHAPE_MAP_MAX_PIXELS) throw new RangeError(`A shape map holds at most ${SHAPE_MAP_MAX_PIXELS} lights.`);
  const bytes = new Uint8Array(SHAPE_MAP_HEADER_BYTES + count * 4);
  const view = new DataView(bytes.buffer);
  bytes.set(MAGIC, 0);
  view.setUint16(6, count, true);
  view.setUint16(8, 0, true);

  let inactive = 0;
  order.forEach((pixel, index) => {
    const pt = !pixel || pixel.inactive ? null : ptsByStrip.get(pixel.stripId)?.[pixel.sourceLed];
    let x = SHAPE_MAP_INACTIVE, y = SHAPE_MAP_INACTIVE;
    if (pt) {
      const point = normalizedPatternPoint(pt, bounds);
      x = quantize(point.x);
      y = quantize(point.y);
    } else inactive += 1;
    view.setUint16(SHAPE_MAP_HEADER_BYTES + index * 4, x, true);
    view.setUint16(SHAPE_MAP_HEADER_BYTES + index * 4 + 2, y, true);
  });
  return { bytes, count, sha256: await sha256Hex(bytes), inactive };
}

// Returns { count, flags, points: [{ x, y, inactive }] } with x and y in 0..1,
// or throws on a malformed table.
export function parseShapeMap(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (data.length < SHAPE_MAP_HEADER_BYTES || MAGIC.some((byte, i) => data[i] !== byte)) throw new TypeError('Not a position table.');
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const count = view.getUint16(6, true);
  const flags = view.getUint16(8, true);
  if (data.length !== SHAPE_MAP_HEADER_BYTES + count * 4) throw new TypeError('Position table size does not match its count.');
  const points = Array.from({ length: count }, (_, index) => {
    const x = view.getUint16(SHAPE_MAP_HEADER_BYTES + index * 4, true);
    const y = view.getUint16(SHAPE_MAP_HEADER_BYTES + index * 4 + 2, true);
    return x === SHAPE_MAP_INACTIVE && y === SHAPE_MAP_INACTIVE
      ? { x: null, y: null, inactive: true }
      : { x: x / 65535, y: y / 65535, inactive: false };
  });
  return { count, flags, points };
}
