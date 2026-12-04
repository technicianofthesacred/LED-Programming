// "Check the wall": ask the card what it holds and what its lights show right
// now, and say in one sentence whether that is what Studio sent.
//
// Pure: every read is handed in, so the checks run the same against a card, the
// practice card or a recorded reply. What it reads (all GET, no owner session):
//   /api/status   which look is playing, and a stand-in for "has anything moved"
//   /api/zones    the zones the card plays (the active zone set's)
//   /api/frame    the logical pixels (leds[]) after mirrors, before brightness,
//                 gamma, colour order and the power limit. Capability
//                 `frameReadback`.
//
// Three checks, strictest first:
//   structure  the card's zones equal Studio's compile of the arrangement the
//              playing look uses: same ids, ranges, continuous, mirror and
//              source-only flags. Exact.
//   mirrors    every mirror zone's pixels equal its source's, stretched with
//              mirrorSource (groupings.js) and read from the far end when it is
//              flipped. Exact, whatever the pattern, because the card copies.
//   colour     static looks only: a zone's mean colour is the expected colour
//              within a tolerance. The caller supplies the expectation.
//
// A frame read while the look is fading, a recording or Studio's own stream is
// plays, or after the look changed under the read, says nothing about the
// wall; it is read again (three tries), and then the check says so.
import { mirrorSource } from './groupings.js';
import { compareCardWiring } from './cardWiringMatch.js';

export const FRAME_MAGIC = 'LWF1';
export const FRAME_MAX_COUNT = 2048;
export const WALL_CHECK_TRIES = 3;
export const WALL_COLOUR_TOLERANCE = 24;

// Header bits in the frame's flags byte.
export const FRAME_FLAGS = Object.freeze({ streaming: 1, blackout: 2, sequence: 4, midFade: 8 });

/**
 * One `/api/frame` reply. Layout (little-endian):
 *   0   'LWF1'
 *   4   flags (bit0 streaming, bit1 blackout, bit2 sequence, bit3 mid-fade)
 *   5   look index
 *   6   zone set (0 = the live zones, k = zoneSets[k - 1])
 *   7   fade scale (255 = full)
 *   8   uint16 total pixels on the card
 *   10  uint16 start of this slice
 *   12  uint16 count of this slice
 *   14  uint32 millis
 *   18  uint16 output frame counter (low 16 bits)
 *   20  count * 3 bytes, R G B
 * Bit3 (mid-fade) is set when the fade scale is below 0.999. The pixels are
 * everything after the header, so a longer header with a 32-bit counter reads
 * the same.
 */
export function parseCardFrame(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 20 || String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== FRAME_MAGIC) {
    throw new RangeError('The card answered with something that is not a frame.');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint16(12, true);
  const headerLength = bytes.length - count * 3;
  if (headerLength < 20) throw new RangeError('The card sent a frame that is shorter than it says.');
  const flags = bytes[4];
  return {
    streaming: (flags & FRAME_FLAGS.streaming) !== 0,
    blackout: (flags & FRAME_FLAGS.blackout) !== 0,
    sequence: (flags & FRAME_FLAGS.sequence) !== 0,
    midFade: (flags & FRAME_FLAGS.midFade) !== 0,
    lookIndex: bytes[5],
    zoneSet: bytes[6],
    fadeScale: bytes[7],
    totalPixels: view.getUint16(8, true),
    start: view.getUint16(10, true),
    count,
    millis: view.getUint32(14, true),
    counter: headerLength >= 22 ? view.getUint32(18, true) : view.getUint16(18, true),
    pixels: bytes.subarray(headerLength, headerLength + count * 3),
  };
}

const rangesOf = zone => {
  if (Array.isArray(zone?.ranges)) return zone.ranges.map(range => ({ start: Number(range.start), count: Number(range.count) }));
  if (Array.isArray(zone?.r)) {
    const out = [];
    for (let i = 0; i + 1 < zone.r.length; i += 2) out.push({ start: Number(zone.r[i]), count: Number(zone.r[i + 1]) });
    return out;
  }
  return [];
};
const indicesOf = zone => rangesOf(zone).flatMap(range => Array.from({ length: range.count }, (_, k) => range.start + k));
const sameRanges = (a, b) => a.length === b.length && a.every((range, i) => range.start === b[i].start && range.count === b[i].count);

/** The zones Studio expects to be playing for a zone set: set 0 is `zones`, set k is `zoneSets[k - 1]`. */
export function expectedZonesForSet(config, zoneSet = 0) {
  const k = Number(zoneSet) || 0;
  if (k === 0) return Array.isArray(config?.zones) ? config.zones : [];
  const set = Array.isArray(config?.zoneSets) ? config.zoneSets[k - 1] : null;
  return Array.isArray(set) ? set : [];
}

/** Structure: the card's zones against Studio's. Returns { ok, problem }. */
export function compareStructure(expected = [], actual = []) {
  const byId = new Map(actual.map(zone => [String(zone?.id), zone]));
  for (const zone of expected) {
    const card = byId.get(zone.id);
    const name = zone.label || zone.id;
    if (!card) return { ok: false, problem: `${name} is missing from the card` };
    if (!sameRanges(rangesOf(zone), rangesOf(card))) return { ok: false, problem: `${name} covers different LEDs on the card` };
    if ((zone.continuous === true) !== (card.continuous === true)) return { ok: false, problem: `${name} is not played as one run on the card` };
    if ((zone.sourceOnly === true) !== (card.sourceOnly === true)) return { ok: false, problem: `${name} is not a source line on the card` };
    if ((zone.mirrorOf || '') !== (card.mirrorOf || '')) return { ok: false, problem: `${name} copies a different part on the card` };
    if (zone.mirrorOf && (zone.mirrorFlip === true) !== (card.mirrorFlip === true)) return { ok: false, problem: `${name} copies in the other direction on the card` };
  }
  if (actual.length !== expected.length) {
    const extra = actual.find(zone => !expected.some(item => item.id === zone?.id));
    return { ok: false, problem: `the card also plays ${extra?.label || extra?.id || 'another part'}` };
  }
  return { ok: true, problem: '' };
}

const pixelAt = (pixels, index) => [pixels[index * 3], pixels[index * 3 + 1], pixels[index * 3 + 2]];
const sameColour = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

/**
 * Mirrors, pixel for pixel. `pixels` is the whole logical frame from LED 0.
 * Returns { ok, checked, problem }.
 */
export function checkMirrorPixels(pixels, zones = []) {
  const byId = new Map(zones.map(zone => [zone.id, zone]));
  let checked = 0;
  for (const zone of zones) {
    if (!zone.mirrorOf) continue;
    const source = byId.get(zone.mirrorOf);
    if (!source) return { ok: false, checked, problem: `${zone.label || zone.id} copies a part the card does not have` };
    const own = indicesOf(zone);
    const from = indicesOf(source);
    if (!own.length || !from.length) continue;
    for (let k = 0; k < own.length; k += 1) {
      const position = zone.mirrorFlip === true ? own.length - 1 - k : k;
      const sourceIndex = from[mirrorSource(position, own.length, from.length)];
      if (own[k] * 3 + 2 >= pixels.length || sourceIndex * 3 + 2 >= pixels.length) {
        return { ok: false, checked, problem: `${zone.label || zone.id} reaches past the pixels the card sent` };
      }
      if (!sameColour(pixelAt(pixels, own[k]), pixelAt(pixels, sourceIndex))) {
        return { ok: false, checked, problem: `${zone.label || zone.id} does not copy ${source.label || source.id} at LED ${k + 1}` };
      }
    }
    checked += 1;
  }
  return { ok: true, checked, problem: '' };
}

/** The mean colour of a zone's pixels. */
export function meanColour(pixels, zone) {
  const indices = indicesOf(zone);
  if (!indices.length) return [0, 0, 0];
  const sum = [0, 0, 0];
  for (const index of indices) for (let c = 0; c < 3; c += 1) sum[c] += pixels[index * 3 + c];
  return sum.map(value => value / indices.length);
}

/**
 * Static looks: each zone listed in `expected` ({ [zoneId]: [r, g, b] }) shows
 * its colour within `tolerance` on every channel. Returns { ok, checked, problem }.
 */
export function checkStaticColours(pixels, zones = [], expected = {}, tolerance = WALL_COLOUR_TOLERANCE) {
  let checked = 0;
  for (const zone of zones) {
    const want = expected[zone.id];
    if (!want || zone.sourceOnly === true) continue;
    const got = meanColour(pixels, zone);
    if (got.some((value, c) => Math.abs(value - want[c]) > tolerance)) {
      return { ok: false, checked, problem: `${zone.label || zone.id} shows the wrong colour` };
    }
    checked += 1;
  }
  return { ok: true, checked, problem: '' };
}

/**
 * The wiring line of the wall check: do the pins, strip order, counts and
 * directions the card reports match what this project sends? The zones the
 * rest of the check reads are laid over those outputs, so a card with earlier
 * wiring makes every later answer meaningless and this sentence wins.
 * `known` is false when the card did not report its outputs (nothing said).
 */
export function wallWiringLine(statusOutputs, expectedOutputs) {
  if (!Array.isArray(statusOutputs) || !Array.isArray(expectedOutputs) || !expectedOutputs.length) return { known: false, ok: true, sentence: '' };
  const result = compareCardWiring(statusOutputs, expectedOutputs);
  if (result.matches) return { known: true, ok: true, sentence: result.sentence };
  return { known: true, ok: false, sentence: `${result.sentence.replace(/\.$/, '')}. Save to card to send this wiring.`, differences: result.differences };
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// What identifies "the same look is still playing", from whatever the status carries.
function playingKey(status = {}) {
  return JSON.stringify([
    status.bootId ?? '', status.projectFingerprint ?? '', status.zoneSet ?? 0,
    status.currentId ?? status.patternId ?? status.lookId ?? status.activePatternId ?? '',
    status.currentIndex ?? status.lookIndex ?? '', status.stateRevision ?? '',
  ]);
}

async function readWholeFrame(readFrame, total) {
  const pixels = new Uint8Array(total * 3);
  let first = null;
  for (let start = 0; start < total; start += FRAME_MAX_COUNT) {
    const count = Math.min(FRAME_MAX_COUNT, total - start);
    const part = parseCardFrame(await readFrame(start, count));
    if (part.start !== start || part.count !== count) throw new RangeError('The card sent a different part of the frame than was asked.');
    if (first && (part.zoneSet !== first.zoneSet || part.lookIndex !== first.lookIndex)) return { ...first, settled: false, pixels };
    first = first || part;
    pixels.set(part.pixels, start * 3);
  }
  return { ...first, pixels, settled: true };
}

/**
 * Run the wall check.
 *   expectedConfig  the config Studio compiled for what is playing
 *                   (prepareCardDeployment(...).config)
 *   readStatus()    -> /api/status body
 *   readZones()     -> /api/zones body ({ zones: [...] })
 *   readFrame(start, count) -> /api/frame reply bytes
 *   expectedColours { [zoneId]: [r, g, b] } for a static look (optional)
 * Resolves { ok, sentence, structure, mirrors, colours, tries }; never throws
 * for a card problem, it says it in the sentence.
 */
export async function runWallCheck({
  expectedConfig, readStatus, readZones, readFrame, expectedColours = null,
  tolerance = WALL_COLOUR_TOLERANCE, tries = WALL_CHECK_TRIES,
} = {}) {
  const fail = (sentence, extra = {}) => ({ ok: false, sentence, ...extra });
  try {
    let settledAs = '';
    for (let attempt = 1; attempt <= tries; attempt += 1) {
      const before = await readStatus();
      const wiring = wallWiringLine(before?.outputs, expectedConfig?.led?.outputs);
      if (!wiring.ok) return fail(wiring.sentence, { wiring, tries: attempt });
      if (!(Number(before?.capabilities?.frameReadback) >= 1)) {
        return fail('This card cannot show what its lights hold yet; update its firmware to check the wall.', { tries: attempt });
      }
      const total = Number(before?.led?.pixels ?? before?.pixels ?? before?.totalPixels ?? expectedConfig?.led?.pixels);
      if (!Number.isInteger(total) || total < 1) return fail('The card did not say how many LEDs it has, so the wall could not be checked.', { tries: attempt });
      const zonesBody = await readZones();
      const frame = await readWholeFrame(readFrame, total);
      const after = await readStatus();
      if (frame.streaming) { settledAs = 'Studio is streaming to the card'; continue; }
      if (frame.sequence) { settledAs = 'the card is playing a recording'; continue; }
      if (frame.midFade || !frame.settled) { settledAs = 'the card was changing look'; continue; }
      if (playingKey(before) !== playingKey(after)) { settledAs = 'the card changed look'; continue; }

      const expected = expectedZonesForSet(expectedConfig, frame.zoneSet);
      if (!expected.length) return fail(`The card is playing zone set ${frame.zoneSet}, which this project does not have.`, { tries: attempt });
      const structure = compareStructure(expected, Array.isArray(zonesBody?.zones) ? zonesBody.zones : []);
      if (!structure.ok) return fail(`The card is not playing this layout yet (${structure.problem}). Save to card to send it.`, { structure, tries: attempt });
      const mirrors = checkMirrorPixels(frame.pixels, expected);
      if (!mirrors.ok) return fail(`The wall does not match: ${mirrors.problem}.`, { structure, mirrors, tries: attempt });
      const colours = expectedColours ? checkStaticColours(frame.pixels, expected, expectedColours, tolerance) : { ok: true, checked: 0, problem: '' };
      if (!colours.ok) return fail(`The wall does not match: ${colours.problem}.`, { structure, mirrors, colours, tries: attempt });

      const drawn = expected.filter(zone => zone.sourceOnly !== true).length;
      const parts = [`${plural(drawn, 'part')} in the right place`];
      if (mirrors.checked) parts.push(`${plural(mirrors.checked, 'mirror')} copying pixel for pixel`);
      if (colours.checked) parts.push(`${plural(colours.checked, 'part')} showing the right colour`);
      const lead = wiring.known ? `${wiring.sentence} ` : '';
      return { ok: true, sentence: `${lead}The wall matches Studio: ${parts.join(', ')}.`, wiring, structure, mirrors, colours, tries: attempt };
    }
    return fail(`The wall could not be checked because ${settledAs || 'the card kept changing'}; try again in a moment.`, { tries });
  } catch (error) {
    return fail(`The wall could not be checked: ${String(error?.message || 'the card did not answer').replace(/[.\s]+$/, '')}.`);
  }
}

/** A frame slice from a card, for runWallCheck's readFrame. `fetchImpl` defaults to fetch. */
export function frameReader(host, fetchImpl = (...args) => fetch(...args)) {
  return async (start, count) => {
    const response = await fetchImpl(`http://${host}/api/frame?start=${start}&count=${count}`, { cache: 'no-store' });
    if (!response.ok) throw new Error(`The card answered ${response.status} for its frame.`);
    return new Uint8Array(await response.arrayBuffer());
  };
}
