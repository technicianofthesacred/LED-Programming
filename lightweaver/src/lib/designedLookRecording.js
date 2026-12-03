// A look from the look designer (Looks › Design), recorded so the card can
// play it: an LWSEQ1 loop in the card's physical pixel order plus a sidecar
// that keeps everything needed to record it again. The card plays recordings
// today, so a designed look reaches the card without a firmware update.
//
//   sidecar = { format: 'lightweaver-designed-lwseq-sidecar', version: 1,
//               hashAlgorithm: 'SHA-256', look, piece, keptId,
//               lookSha256, layoutPhysicalOrderSha256, lwseqSha256,
//               fps, frameCount, pixelCount, outputs }
//   piece   = { stripIds, fold, centre }  the strips the look was made on, in
//             model order, and the symmetry it read; enough to rebuild the
//             same piece model (lib/lookEngine/model.js)
//   keptId  the kept look (lib/designedLooks.js) this recording belongs to
//
// `layoutPhysicalOrderSha256` fingerprints the piece's LED positions and the
// wired order of the lights. A recording whose fingerprint no longer matches
// the project is out of date and is never sent.

import { buildPieceModel } from './lookEngine/model.js';
import { renderLook } from './lookEngine/render.js';
import { resolveJourney } from './lookEngine/journeys.js';
import { normalizeLook } from './lookEngine/schema.js';
import { pixelsInPlaybackOrder, playbackSlotsInStripFrame } from './wiringCompiler.js';
import { LWSEQ_HEADER_BYTES, assertLwseqPixelCount, toLwseqBytes } from './standaloneController.js';
import { canonicalProjectJson } from './projectRepository.js';

export const DESIGNED_LOOK_SIDECAR_FORMAT = 'lightweaver-designed-lwseq-sidecar';
export const DESIGNED_LOOK_MAX_BYTES = 16 * 1024 * 1024;
export const DESIGNED_LOOK_TARGET_SECONDS = 20;
const FPS_STEPS = [24, 16, 12];
const BLACK = { r: 0, g: 0, b: 0 };
const round = value => Math.round(Number(value) * 1000) / 1000;

async function sha256(input) {
  const cryptoImpl = globalThis.crypto;
  if (!cryptoImpl?.subtle?.digest) throw new Error('Secure SHA-256 hashing is unavailable.');
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const digest = new Uint8Array(await cryptoImpl.subtle.digest('SHA-256', bytes));
  return [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export function normalizePiece(piece = {}) {
  const centre = piece?.centre && Number.isFinite(piece.centre.x) && Number.isFinite(piece.centre.y)
    ? { x: round(piece.centre.x), y: round(piece.centre.y) } : null;
  return {
    stripIds: [...new Set((piece?.stripIds || []).map(String).filter(Boolean))],
    fold: Number.isInteger(piece?.fold) && piece.fold > 0 ? piece.fold : 0,
    centre,
  };
}

/** The piece model a recording was made on, rebuilt from the project's strips. */
export function designedPieceModel(piece, strips = []) {
  const { stripIds, fold, centre } = normalizePiece(piece);
  const byId = new Map((strips || []).map(strip => [String(strip?.id), strip]));
  const list = stripIds.map(id => byId.get(id)).filter(Boolean);
  if (list.length !== stripIds.length) throw new Error('A strip this look was made on is no longer in the project. Open it in Looks › Design and save it again.');
  return buildPieceModel(list, { fold, centre });
}

/** What the bake read besides the look, in a stable form. */
export function designedLookLayout({ piece, strips = [], compiledWiring = null } = {}) {
  const normalized = normalizePiece(piece);
  const byId = new Map((strips || []).map(strip => [String(strip?.id), strip]));
  return {
    piece: normalized,
    strips: normalized.stripIds.map(id => ({
      id,
      pixels: (byId.get(id)?.pixels || []).map(point => [round(point?.x), round(point?.y)]),
    })),
    order: pixelsInPlaybackOrder(compiledWiring).map(pixel => [
      String(pixel?.outputId ?? ''),
      pixel?.inactive ? null : (pixel?.stripId ?? null),
      pixel?.inactive ? null : (Number.isFinite(pixel?.sourceLed) ? pixel.sourceLed : null),
    ]),
  };
}

export async function hashDesignedLookLayout(input = {}) {
  return sha256(canonicalProjectJson(designedLookLayout(input)));
}

function bakeOutputs(compiledWiring) {
  if (!compiledWiring?.ok || !Array.isArray(compiledWiring.pixels) || !compiledWiring.pixels.length) {
    throw new TypeError('Finish the wiring in Layout first: a recording follows the order the lights are wired in.');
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

/**
 * How long the loop runs and how big it is. A whole number of breaths about
 * 20 seconds long, so most looks join up where they loop; fewer frames a
 * second, then fewer breaths, when that would pass the 16 MB a look can be.
 */
export function estimateDesignedLookBake(look, compiledWiring, { maxBytes = DESIGNED_LOOK_MAX_BYTES } = {}) {
  bakeOutputs(compiledWiring);
  const normalized = normalizeLook(look);
  const pixelCount = compiledWiring.pixels.length;
  const breath = normalized.breath;
  const sizeOf = frames => LWSEQ_HEADER_BYTES + pixelCount * 3 * frames;
  const limit = Math.min(DESIGNED_LOOK_MAX_BYTES, maxBytes);
  const wanted = Math.max(1, Math.round(DESIGNED_LOOK_TARGET_SECONDS / breath));
  for (let breaths = wanted; breaths >= 1; breaths -= 1) {
    for (const fps of FPS_STEPS) {
      const frameCount = Math.max(1, Math.round(breaths * breath * fps));
      const totalBytes = sizeOf(frameCount);
      if (totalBytes <= limit) return { breaths, fps, frameCount, seconds: frameCount / fps, pixelCount, totalBytes, maxBytes: limit, fits: true };
    }
  }
  const frameCount = Math.max(1, Math.round(breath * FPS_STEPS.at(-1)));
  return { breaths: 1, fps: FPS_STEPS.at(-1), frameCount, seconds: frameCount / FPS_STEPS.at(-1), pixelCount, totalBytes: sizeOf(frameCount), maxBytes: limit, fits: false };
}

/** Record a designed look. Returns `{ bytes, sidecar, sidecarJson, outputs, estimate }`. */
export async function recordDesignedLook({ look, piece, keptId = '', strips = [], compiledWiring = null } = {}) {
  const normalized = normalizeLook(look);
  const normalizedPiece = normalizePiece(piece);
  const outputs = bakeOutputs(compiledWiring);
  const estimate = estimateDesignedLookBake(normalized, compiledWiring);
  if (!estimate.fits) {
    throw new RangeError(`This look would be ${(estimate.totalBytes / (1024 * 1024)).toFixed(1)} MB, over the 16 MB a look can be.`);
  }
  const model = designedPieceModel(normalizedPiece, strips);
  const journey = resolveJourney(normalized.journey);
  const order = playbackSlotsInStripFrame(compiledWiring, model.strips);
  const { frameCount, fps, pixelCount } = estimate;
  const template = toLwseqBytes([Array.from({ length: pixelCount }, () => BLACK)], { fps, outputs });
  const bytes = new Uint8Array(estimate.totalBytes);
  bytes.set(template.subarray(0, LWSEQ_HEADER_BYTES));
  new DataView(bytes.buffer).setUint32(16, frameCount, true);
  let cursor = LWSEQ_HEADER_BYTES;
  for (let frame = 0; frame < frameCount; frame += 1) {
    const colours = renderLook(normalized, model.preview, journey, frame / fps, { lights: model.lights });
    for (const source of order) {
      if (source >= 0) {
        bytes[cursor++] = colours[source * 3];
        bytes[cursor++] = colours[source * 3 + 1];
        bytes[cursor++] = colours[source * 3 + 2];
      } else {
        cursor += 3;
      }
    }
  }
  const named = new Map((compiledWiring?.outputs || []).map(output => [String(output.id), output]));
  const namedOutputs = outputs.map(output => {
    const source = named.get(output.id) || {};
    return { ...output, name: String(source.name || source.label || `Output ${output.pin}`).slice(0, 80) };
  });
  const [lookSha256, layoutPhysicalOrderSha256, lwseqSha256] = await Promise.all([
    sha256(canonicalProjectJson(normalized)),
    hashDesignedLookLayout({ piece: normalizedPiece, strips, compiledWiring }),
    sha256(bytes),
  ]);
  const sidecar = {
    format: DESIGNED_LOOK_SIDECAR_FORMAT, version: 1, hashAlgorithm: 'SHA-256',
    look: normalized, piece: normalizedPiece, keptId: String(keptId || ''),
    lookSha256, layoutPhysicalOrderSha256, lwseqSha256,
    fps, frameCount, pixelCount, outputs: namedOutputs,
  };
  return Object.freeze({
    bytes, sidecar, sidecarJson: canonicalProjectJson(sidecar),
    outputs: namedOutputs, estimate,
  });
}

/** Does this recording still match the project it would play on? */
export async function verifyDesignedLookRecording({ bytes, sidecar } = {}, { strips = [], compiledWiring = null } = {}) {
  if (!sidecar || sidecar.format !== DESIGNED_LOOK_SIDECAR_FORMAT || sidecar.version !== 1) return { ok: false, reason: 'recording-invalid' };
  if (bytes && await sha256(bytes) !== sidecar.lwseqSha256) return { ok: false, reason: 'recording-invalid' };
  if (await sha256(canonicalProjectJson(normalizeLook(sidecar.look))) !== sidecar.lookSha256) return { ok: false, reason: 'recording-invalid' };
  const hash = await hashDesignedLookLayout({ piece: sidecar.piece, strips, compiledWiring });
  if (hash !== sidecar.layoutPhysicalOrderSha256) return { ok: false, reason: 'recording-stale-layout' };
  return { ok: true };
}
