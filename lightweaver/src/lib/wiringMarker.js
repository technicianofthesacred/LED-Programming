import { playbackSlotsInStripFrame, playbackSourceIndices } from './wiringCompiler.js';

// The wiring aid: while the owner sets pixel counts, a strip shows plain white
// with its first pixel blue and its last pixel red (the bench test's colours),
// so they can see where it starts, where it ends, and where it is cut or moved.
// Strips that are not being worked on go dark. Nothing here touches the card's
// saved project: this is only ever a picture, on the artwork and on live frames.

export const WIRING_MARKER_DEFAULT_LEVEL = 64;
// The most light this stream may ever carry, whatever is asked for. It runs
// while someone is wiring, often from a laptop's USB port.
export const WIRING_MARKER_MAX_LEVEL = 96;

const pixelsIn = strip => (Array.isArray(strip?.pixels) ? strip.pixels.length : Math.max(0, Math.floor(Number(strip?.pixelCount) || 0)));

/**
 * What every pixel of every strip shows: `Map<stripId, Array<'white' | 'blue' | 'red' | 'dim'>>`.
 * Selected strips are white with the first pixel blue and the last pixel red (a one-pixel
 * strip is red). Strips not selected are dim. With nothing selected, every
 * strip is shown as a selected one, so every cut point is visible at once.
 * `selectedIds` may be a Set or an array.
 */
export function wiringMarkerColours(strips = [], { selectedIds = null } = {}) {
  const picked = new Set(selectedIds ? [...selectedIds].map(String) : []);
  const all = picked.size === 0;
  const result = new Map();
  for (const strip of strips || []) {
    const count = pixelsIn(strip);
    const lit = all || picked.has(String(strip.id));
    result.set(strip.id, Array.from({ length: count }, (_, index) => {
      if (!lit) return 'dim';
      if (index === count - 1) return 'red';
      return index === 0 ? 'blue' : 'white';
    }));
  }
  return result;
}

/**
 * Where a strip would be cut: the LEDs up to and including `afterLed` are white and the LED right
 * after the cut is red; the rest of the strip is dim. `afterLed` is a whole number from 1 to
 * count - 1 (the first part ends at that LED); anything else returns null (nothing to show).
 */
export function cutPreviewColours(count, afterLed) {
  const total = Math.max(0, Math.floor(Number(count) || 0));
  const cut = Number(afterLed);
  if (!Number.isSafeInteger(cut) || cut < 1 || cut > total - 1) return null;
  return Array.from({ length: total }, (_, index) => (index < cut ? 'white' : index === cut ? 'red' : 'dim'));
}

/**
 * The marker for a cut preview: the chosen strip shows its cut, every other strip is dim.
 * `cut` is `{ stripId, afterLed }`. Null when the strip is not there or the LED is not a real cut.
 */
export function wiringMarkerWithCut(strips = [], cut = null) {
  if (!cut) return null;
  const strip = (strips || []).find(item => String(item.id) === String(cut.stripId));
  const colours = strip ? cutPreviewColours(pixelsIn(strip), cut.afterLed) : null;
  if (!colours) return null;
  const result = new Map();
  for (const other of strips || []) result.set(other.id, Array.from({ length: pixelsIn(other) }, () => 'dim'));
  result.set(strip.id, colours);
  return result;
}

const hex2 = value => value.toString(16).padStart(2, '0');

/**
 * The marker as one frame for the card's live stream: hex colours ('rrggbb')
 * in the card's physical pixel order, mapped exactly as a placed look's frame
 * is (`playbackSlotsInStripFrame`), so a reversed strip or one split across
 * runs puts its blue and red on the right physical lights. Returns [] when the wiring
 * cannot be followed.
 */
export function wiringMarkerPhysicalFrame(strips = [], compiledWiring = null, { selectedIds = null, level = WIRING_MARKER_DEFAULT_LEVEL } = {}) {
  if (!compiledWiring?.ok || !Array.isArray(compiledWiring.pixels) || !compiledWiring.pixels.length) return [];
  const asked = Number.isFinite(Number(level)) ? Math.round(Number(level)) : WIRING_MARKER_DEFAULT_LEVEL;
  const value = Math.min(WIRING_MARKER_MAX_LEVEL, Math.max(0, asked));
  const paint = {
    white: hex2(value) + hex2(value) + hex2(value),
    red: hex2(value) + '0000',
    blue: '0000' + hex2(value),
    dim: '000000',
  };
  const marks = wiringMarkerColours(strips, { selectedIds });
  const logical = [];
  for (const strip of strips || []) for (const mark of marks.get(strip.id) || []) logical.push(paint[mark]);
  return playbackSlotsInStripFrame(compiledWiring, strips || []).map(source => (source >= 0 ? logical[source] || paint.dim : paint.dim));
}

/**
 * The marker as the artwork should draw it: what each drawn LED shows on the
 * real strip. A strip whose direction is flipped (Reverse direction) plays
 * back to front on the card, so its blue and red swap ends here too, exactly
 * as the Layout pattern preview moves a flipped strip's colours. A drawn path
 * flip is already in the drawn positions, so it is not applied twice.
 * Takes the colours from wiringMarkerColours (or wiringMarkerWithCut) and
 * returns the same shape. Without usable wiring it returns them unchanged.
 */
export function wiringMarkerOnArtwork(marks, compiledWiring = null) {
  if (!marks || !compiledWiring?.ok || !Array.isArray(compiledWiring.pixels)) return marks;
  const play = playbackSourceIndices(compiledWiring, { includePathFlip: false });
  if (play.every((from, index) => from === index)) return marks;
  const result = new Map([...marks].map(([id, list]) => [id, list.slice()]));
  compiledWiring.pixels.forEach((pixel, index) => {
    const from = compiledWiring.pixels[play[index]];
    if (!pixel || pixel.inactive || !from || from.inactive || from === pixel) return;
    const source = marks.get(pixel.stripId);
    const target = result.get(pixel.stripId);
    if (!source || !target || from.stripId !== pixel.stripId) return;
    if (Number.isInteger(pixel.sourceLed) && Number.isInteger(from.sourceLed)) target[pixel.sourceLed] = source[from.sourceLed];
  });
  return result;
}
