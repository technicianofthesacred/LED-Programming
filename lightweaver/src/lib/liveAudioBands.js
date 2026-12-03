/**
 * liveAudioBands.js — lets the Studio preview hear the room.
 *
 * Opens the computer's microphone, runs the same tuned analyser the Show
 * screen uses (showAudioFeatures.js: adaptive floor, auto gain) on every
 * animation tick, and reports { bass, mid, hi, energy } (each 0-1) at most
 * ~30 times a second. Nothing is recorded or sent anywhere; the stream only
 * feeds an analyser that is never connected to the speakers, so there is no
 * feedback.
 *
 * Everything the browser provides is injected so the module is testable
 * without a browser. start() resolves to { ok: true } or { ok: false, reason,
 * message }; stop() releases the microphone tracks and closes the audio
 * context, and is safe to call at any time, any number of times.
 */
import { createShowAudioFeatures } from './showAudioFeatures.js';

export const LIVE_AUDIO_MAX_HZ = 30;
// Two 60 Hz display frames are 33.3 ms apart give or take jitter; the small
// allowance keeps the rate at 30 a second instead of dropping to 20.
const MIN_EMIT_INTERVAL_MS = 1000 / LIVE_AUDIO_MAX_HZ - 2;
const FFT_SIZE = 2048;

export const MIC_REFUSED_MESSAGE = "Studio can't hear: the microphone was not allowed.";
export const MIC_UNAVAILABLE_MESSAGE = "Studio can't hear: this browser has no microphone access.";
export const MIC_FAILED_MESSAGE = "Studio can't hear: the microphone could not be started.";

export const SILENT_BANDS = Object.freeze({ bass: 0, mid: 0, hi: 0, energy: 0 });

function level(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.round(Math.min(1, Math.max(0, number)) * 100) / 100;
}

export function bandsFromFeatures(features) {
  return {
    bass: level(features?.bass),
    mid: level(features?.mid),
    hi: level(features?.high),
    energy: level(features?.energy),
  };
}

function failureFor(error) {
  const name = String(error?.name || '');
  if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') {
    return { reason: 'denied', message: MIC_REFUSED_MESSAGE };
  }
  if (name === 'NotFoundError' || name === 'NotSupportedError' || name === 'TypeError') {
    return { reason: 'unavailable', message: MIC_UNAVAILABLE_MESSAGE };
  }
  return { reason: 'failed', message: MIC_FAILED_MESSAGE };
}

export function createLiveAudioBands({
  getUserMedia,
  AudioContextCtor,
  now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
  onBands = () => {},
  onError = () => {},
  requestFrame = callback => globalThis.requestAnimationFrame(callback),
  cancelFrame = handle => globalThis.cancelAnimationFrame(handle),
  createFeatures = createShowAudioFeatures,
} = {}) {
  let generation = 0;
  let session = null;

  function release(active) {
    if (!active) return;
    try { if (active.frame != null) cancelFrame(active.frame); } catch { /* already gone */ }
    try { active.source?.disconnect?.(); } catch { /* already gone */ }
    try { active.analyser?.disconnect?.(); } catch { /* already gone */ }
    try { active.stream?.getTracks?.().forEach(track => track.stop()); } catch { /* already gone */ }
    try {
      const closing = active.context?.close?.();
      if (closing && typeof closing.catch === 'function') closing.catch(() => {});
    } catch { /* already closed */ }
  }

  function fail(error) {
    const failure = failureFor(error);
    onError(failure);
    return { ok: false, ...failure };
  }

  async function start() {
    if (session) return { ok: true };
    if (typeof getUserMedia !== 'function' || typeof AudioContextCtor !== 'function') {
      return fail({ name: 'NotSupportedError' });
    }
    const mine = ++generation;
    const active = { context: null, stream: null, source: null, analyser: null, frame: null };
    session = active;
    try {
      // The context is created before the permission prompt: on iOS a context
      // made after an await never leaves the suspended state.
      active.context = new AudioContextCtor();
      try { await active.context.resume?.(); } catch { /* resumes on the next gesture */ }
      active.stream = await getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      if (generation !== mine || session !== active) {
        // stop() was pressed while the prompt was open.
        release(active);
        return { ok: false, reason: 'cancelled', message: '' };
      }
      active.analyser = active.context.createAnalyser();
      active.analyser.fftSize = FFT_SIZE;
      active.analyser.smoothingTimeConstant = 0.15;
      active.source = active.context.createMediaStreamSource(active.stream);
      active.source.connect(active.analyser);
      const features = createFeatures({ sampleRate: active.context.sampleRate, fftSize: FFT_SIZE });
      let lastTick = now();
      let lastEmit = Number.NEGATIVE_INFINITY;
      const tick = () => {
        if (session !== active) return;
        const at = now();
        const dt = Math.max(0.001, Math.min(1, (at - lastTick) / 1000));
        lastTick = at;
        try {
          const next = features.updateAnalyser(active.analyser, dt);
          if (at - lastEmit >= MIN_EMIT_INTERVAL_MS) {
            lastEmit = at;
            onBands(bandsFromFeatures(next));
          }
        } catch {
          // A bad analyser read skips one tick; it never stops the preview.
        }
        if (session === active) active.frame = requestFrame(tick);
      };
      active.frame = requestFrame(tick);
      return { ok: true };
    } catch (error) {
      if (session === active) session = null;
      release(active);
      return fail(error);
    }
  }

  function stop() {
    generation += 1;
    const active = session;
    session = null;
    release(active);
  }

  return { start, stop, isActive: () => session !== null };
}
