// A comp with overlays, recorded whole for the card.
//
// A card plays an arrangement as zones, and zones can only say "this pattern
// on these LEDs". An overlay (lib/overlays.js) mixes a moving picture into the
// patterns per LED, which no zone can express. So a comp with at least one
// overlay showing is recorded once, patterns and overlays mixed, as an LWSEQ1
// loop in the card's physical pixel order, the same file and limits a placed
// look recording uses (20 seconds, at most 24 frames a second, 16 MB).
//
// The strip patterns themselves are drawn by Studio's isolated pattern
// renderer, which runs pattern code in a sandbox and answers asynchronously.
// This file does not reach for it: the caller passes `renderBase(t)`, which
// returns the arrangement's pattern frame at `t` seconds as the Layout canvas
// draws it (a Map strip id -> { leds }). Everything else here is pure.
//
//   sidecar = { format: 'lightweaver-comp-overlay-lwseq-sidecar', version: 1,
//               hashAlgorithm: 'SHA-256', groupingId,
//               look: { kind: 'comp-overlay', groupingId, name, overlays }, lookSha256,
//               layoutPhysicalOrderSha256, lwseqSha256,
//               fps, frameCount, seconds, pixelCount, outputs }
//
// The shape follows the placed look recording (placedLookRecording.js), so the
// project's recording library and the card install path read it the same way.
// `look` names the comp, `layoutPhysicalOrderSha256` fingerprints everything the recording was made from: the
// arrangement (layers, looks with their swatch settings, overlays), every
// strip's LED positions, the wired order of the lights and the symmetry
// sides. When it no longer matches the project, the recording is out of date
// and must be made again before it is sent.

import { hasPlaybackReversal, OUTPUT_PLAYBACK_ORDER, pixelsInPlaybackOrder, playbackSlotsInStripFrame } from './wiringCompiler.js';
import { LWSEQ_HEADER_BYTES, assertLwseqPixelCount, toLwseqBytes } from './standaloneController.js';
import { PLACED_LOOK_MAX_BYTES, PLACED_LOOK_MAX_FPS } from './placedLook.js';
import { canonicalProjectJson } from './projectRepository.js';
import { createOverlayTrails, mixOverlays, preRollOverlayTrails, visibleOverlays } from './overlays.js';

export const COMP_OVERLAY_SIDECAR_FORMAT = 'lightweaver-comp-overlay-lwseq-sidecar';
export const COMP_OVERLAY_RECORD_SECONDS = 20;
export const COMP_OVERLAY_MAX_FPS = PLACED_LOOK_MAX_FPS;
export const COMP_OVERLAY_MAX_BYTES = PLACED_LOOK_MAX_BYTES;

const BLACK = Object.freeze({ r: 0, g: 0, b: 0 });
const round = value => Math.round(Number(value) * 1000) / 1000;
const channel = value => Math.max(0, Math.min(255, Math.round(Number(value) || 0)));

async function sha256(input) {
  const cryptoImpl = globalThis.crypto;
  if (!cryptoImpl?.subtle?.digest) throw new Error('Secure SHA-256 hashing is unavailable.');
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const digest = new Uint8Array(await cryptoImpl.subtle.digest('SHA-256', bytes));
  return [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Does this arrangement need recording to play on the card? */
export const compNeedsRecording = grouping => visibleOverlays(grouping).length > 0;

/** The sentence the save shows when a comp goes to the card as a recording. */
export function compRecordingSentence(name, seconds = COMP_OVERLAY_RECORD_SECONDS) {
  return `${name || 'This comp'} is saved as a ${Math.round(seconds)} second recording because it has an overlay.`;
}

/** The sentence the save shows when the recording would not fit. */
export function compRecordingTooBigSentence(name, totalBytes, maxBytes) {
  const mb = bytes => (bytes / (1024 * 1024)).toFixed(1);
  return `${name || 'This comp'} has an overlay, so it plays from a recording, and that recording would be ${mb(totalBytes)} MB. The card takes up to ${mb(maxBytes)} MB for one look. Fewer lights or a shorter loop would fit.`;
}

function bakeOutputs(compiledWiring) {
  if (!compiledWiring?.ok || !Array.isArray(compiledWiring.pixels) || !compiledWiring.pixels.length) {
    throw new TypeError('A recording needs the wiring: it follows the order the lights are wired in.');
  }
  assertLwseqPixelCount(compiledWiring.pixels.length);
  const outputs = (compiledWiring.outputs || []).map(output => ({
    id: String(output.id),
    pin: Number(output.pin),
    pixels: compiledWiring.pixels.filter(pixel => String(pixel.outputId) === String(output.id)).length,
  })).filter(output => output.pixels > 0);
  if (!outputs.length || outputs.reduce((sum, output) => sum + output.pixels, 0) !== compiledWiring.pixels.length) {
    throw new TypeError('The wiring does not account for every light, so a recording cannot follow it.');
  }
  return outputs;
}

/** Frames, length and size of the recording before making it. */
export function estimateCompOverlayBake(compiledWiring, { seconds = COMP_OVERLAY_RECORD_SECONDS, fps = COMP_OVERLAY_MAX_FPS, maxBytes = COMP_OVERLAY_MAX_BYTES } = {}) {
  bakeOutputs(compiledWiring);
  if (!Number.isSafeInteger(fps) || fps < 1 || fps > COMP_OVERLAY_MAX_FPS) {
    throw new RangeError(`A recording runs at 1 to ${COMP_OVERLAY_MAX_FPS} frames a second.`);
  }
  if (!(Number(seconds) > 0)) throw new RangeError('A recording needs a length in seconds.');
  const frameCount = Math.max(1, Math.round(seconds * fps));
  const pixelCount = compiledWiring.pixels.length;
  const totalBytes = LWSEQ_HEADER_BYTES + pixelCount * 3 * frameCount;
  const limit = Math.min(COMP_OVERLAY_MAX_BYTES, maxBytes ?? COMP_OVERLAY_MAX_BYTES);
  return { frameCount, fps, seconds: frameCount / fps, pixelCount, totalBytes, maxBytes: limit, fits: totalBytes <= limit };
}

// The arrangement as the recording reads it. Pass a RESOLVED grouping
// (groupings.resolveGrouping), so a swatch's settings count, not just its id.
function groupingFingerprint(grouping) {
  const walk = layers => (layers || []).map(layer => ({
    id: String(layer.id), mirrorOf: layer.mirrorOf || null, mirrorFlip: layer.mirrorFlip === true,
    lookOn: layer.lookOn !== false, look: layer.look || null,
    children: (layer.children || []).map(node => (typeof node?.stripId === 'string' ? { stripId: node.stripId } : walk([node])[0])),
  }));
  return {
    id: String(grouping?.id || ''),
    layers: walk(grouping?.layers),
    stripLooks: grouping?.stripLooks || {},
    overlays: visibleOverlays(grouping),
  };
}

/** Everything the recording was made from, in a stable form. */
export function compOverlaySource({ grouping, strips = [], compiledWiring = null, symmetry = null } = {}) {
  return {
    ...(hasPlaybackReversal(compiledWiring) ? { playbackOrder: OUTPUT_PLAYBACK_ORDER } : {}),
    grouping: groupingFingerprint(grouping),
    strips: (strips || []).map(strip => ({
      id: String(strip?.id ?? ''),
      pixels: (strip?.pixels || []).map(point => [round(point?.x), round(point?.y)]),
    })),
    order: pixelsInPlaybackOrder(compiledWiring).map(pixel => [
      String(pixel?.outputId ?? ''),
      pixel?.inactive ? null : (pixel?.stripId ?? null),
      pixel?.inactive ? null : (Number.isFinite(pixel?.sourceLed) ? pixel.sourceLed : null),
    ]),
    sides: symmetry?.sides?.length ? symmetry.sides.map(side => (side?.stripIds || []).map(String)) : null,
  };
}

export async function hashCompOverlaySource(input = {}) {
  return sha256(canonicalProjectJson(compOverlaySource(input)));
}

/**
 * One mixed frame in strip order: flat `{ r, g, b }`, strip after strip.
 * `trails` (createOverlayTrails) carries Trails from frame to frame, and
 * `loopSeconds` closes the loop of an overlay with effects.
 */
export function compOverlayLogicalFrame(baseByStrip, { grouping, strips = [], symmetry = null, t = 0, trails = null, loopSeconds = 0 } = {}) {
  const mixed = mixOverlays({ baseByStrip, overlays: visibleOverlays(grouping), strips, t, symmetry, grouping, trails, loopSeconds });
  const out = [];
  for (const strip of strips || []) {
    const leds = mixed.get(strip.id)?.leds;
    const count = strip.pixels?.length || 0;
    for (let index = 0; index < count; index += 1) {
      const led = Array.isArray(leds) ? leds[index] : null;
      out.push(led ? { r: channel(led.r), g: channel(led.g), b: channel(led.b) } : BLACK);
    }
  }
  return out;
}

const abortError = () => Object.assign(new Error('The recording was stopped.'), { name: 'AbortError' });

/**
 * Record the comp. `renderBase(t)` gives the strip patterns at `t` seconds
 * (may be async). `strips` are all the project's strips (the card has no
 * "hidden"). Throws a RangeError when the file would pass the per-look limit;
 * estimateCompOverlayBake says so first.
 * Returns `{ bytes, byteLength, frameCount, fps, seconds, pixelCount, outputs }`.
 */
export async function bakeCompOverlay({ grouping, strips = [], compiledWiring = null, symmetry = null, renderBase, signal = null, ...options } = {}) {
  if (typeof renderBase !== 'function') throw new TypeError('A comp recording needs the pattern renderer.');
  const outputs = bakeOutputs(compiledWiring);
  const estimate = estimateCompOverlayBake(compiledWiring, options);
  if (!estimate.fits) throw new RangeError(`This recording would be ${estimate.totalBytes} bytes; a look can be up to ${estimate.maxBytes}.`);
  const { frameCount, fps, pixelCount } = estimate;
  const order = playbackSlotsInStripFrame(compiledWiring, strips || []);
  const template = toLwseqBytes([Array.from({ length: pixelCount }, () => BLACK)], { fps, outputs });
  const bytes = new Uint8Array(estimate.totalBytes);
  bytes.set(template.subarray(0, LWSEQ_HEADER_BYTES));
  new DataView(bytes.buffer).setUint32(16, frameCount, true);
  let cursor = LWSEQ_HEADER_BYTES;
  // Trails remember the frames before. One whole loop is run first, so the
  // first frame carries what the last one leaves and the loop has no seam.
  const loopSeconds = frameCount / fps;
  const trails = createOverlayTrails();
  preRollOverlayTrails({ overlays: visibleOverlays(grouping), strips: strips || [], symmetry, trails, loopSeconds, fps });
  for (let frameIndex = 0; frameIndex < frameCount; frameIndex += 1) {
    if (signal?.aborted) throw abortError();
    const t = frameIndex / fps;
    const logical = compOverlayLogicalFrame(await renderBase(t), { grouping, strips, symmetry, t, trails, loopSeconds });
    for (const source of order) {
      const colour = source >= 0 ? logical[source] || BLACK : BLACK;
      bytes[cursor++] = colour.r;
      bytes[cursor++] = colour.g;
      bytes[cursor++] = colour.b;
    }
  }
  return { bytes, byteLength: bytes.byteLength, frameCount, fps, seconds: estimate.seconds, pixelCount, outputs };
}

/** The source a recording names: which comp, and the overlays it had. */
export function compOverlayLook(grouping) {
  return { kind: 'comp-overlay', groupingId: String(grouping?.id || ''), name: String(grouping?.name || ''), overlays: visibleOverlays(grouping) };
}

/** Record and describe the comp for the project's recordings. */
export async function recordCompOverlay(input = {}) {
  const estimate = estimateCompOverlayBake(input.compiledWiring, input);
  const bake = await bakeCompOverlay(input);
  const named = new Map((input.compiledWiring?.outputs || []).map(output => [String(output.id), output]));
  const outputs = bake.outputs.map(output => {
    const source = named.get(output.id) || {};
    return { ...output, name: String(source.name || source.label || `Output ${output.pin}`).slice(0, 80) };
  });
  const look = compOverlayLook(input.grouping);
  const [lookSha256, layoutPhysicalOrderSha256, lwseqSha256] = await Promise.all([
    sha256(canonicalProjectJson(look)), hashCompOverlaySource(input), sha256(bake.bytes),
  ]);
  const sidecar = {
    format: COMP_OVERLAY_SIDECAR_FORMAT, version: 1, hashAlgorithm: 'SHA-256',
    groupingId: look.groupingId, look, lookSha256, layoutPhysicalOrderSha256, lwseqSha256,
    fps: bake.fps, frameCount: bake.frameCount, seconds: bake.seconds, pixelCount: bake.pixelCount, outputs,
  };
  return Object.freeze({
    bytes: bake.bytes, sidecar, sidecarJson: canonicalProjectJson(sidecar), outputs,
    estimate: { ...estimate, totalBytes: bake.byteLength },
  });
}

/** Is this recording still the comp as the project has it now? */
export async function verifyCompOverlayRecording({ bytes, sidecar } = {}, input = {}) {
  if (!sidecar || sidecar.format !== COMP_OVERLAY_SIDECAR_FORMAT || sidecar.version !== 1) return { ok: false, reason: 'recording-invalid' };
  if (bytes && await sha256(bytes) !== sidecar.lwseqSha256) return { ok: false, reason: 'recording-invalid' };
  if (sidecar.groupingId !== String(input.grouping?.id || '')) return { ok: false, reason: 'recording-other-comp' };
  if (await hashCompOverlaySource(input) !== sidecar.layoutPhysicalOrderSha256) return { ok: false, reason: 'recording-stale' };
  return { ok: true };
}
