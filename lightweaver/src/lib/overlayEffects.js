// Effects on an overlay (lib/overlays.js): looping colour effects that smooth
// and slow a picture, worked out in Studio. A card never sees them: a comp
// with an overlay goes to the card as a recording (compOverlayRecording.js),
// and the recording is made with the effects in it.
//
//   overlay.effects = {
//     slow: 0.4,              // 0.05..1, the picture's time is t * slow
//     trails: 1.5,            // 0..3 seconds for a light to fade to about 5%
//     soften: 0.5,            // 0..1, a blur of the picture in artwork space
//     hue: -40,               // -180..180 degrees, turns the picture's colours
//     tint: [[r,g,b],[r,g,b]] // recolour by brightness: dark to first, bright to second
//   }
//
// Every value at its default is left out, and an overlay with none has no
// `effects` key, so a project without effects saves exactly as before.
//
// Order inside one overlay: sample the picture (slow, soften), then hue and
// tint, then trails, then the overlay mixes with the strip patterns by its
// amount. Shape blend reads the processed level.
//
// Trails are the one effect with memory: each LED keeps the brightest of its
// picture now and its own last value faded a little. That runs on a fixed
// step (TRAIL_STEP_SECONDS), so the canvas, Live and the recording give the
// same lights for the same start. createOverlayTrails() is the memory; the
// Layout canvas keeps one and the recording makes its own.

export const OVERLAY_EFFECT_LIMITS = Object.freeze({
  slow: Object.freeze([0.05, 1]),
  trails: Object.freeze([0, 3]),
  soften: Object.freeze([0, 1]),
  hue: Object.freeze([-180, 180]),
});
export const OVERLAY_EFFECT_DEFAULTS = Object.freeze({ slow: 1, trails: 0, soften: 0, hue: 0, tint: null });
export const DEFAULT_TINT = Object.freeze([Object.freeze([40, 20, 120]), Object.freeze([255, 200, 120])]);

export const TRAIL_STEP_SECONDS = 1 / 24;
// A trail is down to this share of its light after `trails` seconds.
export const TRAIL_FLOOR = 0.05;
// Soften's widest radius, as a share of the frame's smaller half-size.
export const SOFTEN_REACH = 0.35;

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const finite = value => value !== null && value !== '' && Number.isFinite(Number(value));
const step = (value, size) => Math.round(value / size) * size;
// Rounded to the slider steps, so a stored value reads back as it was set.
const tidy = value => Math.round(value * 1000) / 1000;

function cleanColour(value) {
  if (!Array.isArray(value) || value.length < 3) return null;
  const out = value.slice(0, 3).map(channel => (finite(channel) ? clamp(Math.round(Number(channel)), 0, 255) : NaN));
  return out.some(Number.isNaN) ? null : out;
}

/**
 * Effects as stored: clamped, defaults dropped. `{}` when every effect is at
 * its default (or the input is not an object).
 */
export function normalizeOverlayEffects(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  const L = OVERLAY_EFFECT_LIMITS;
  if (finite(raw.slow)) {
    const slow = tidy(step(clamp(Number(raw.slow), ...L.slow), 0.01));
    if (slow < 1) out.slow = Math.max(L.slow[0], slow);
  }
  if (finite(raw.trails)) {
    const trails = tidy(step(clamp(Number(raw.trails), ...L.trails), 0.05));
    if (trails > 0) out.trails = trails;
  }
  if (finite(raw.soften)) {
    const soften = tidy(step(clamp(Number(raw.soften), ...L.soften), 0.01));
    if (soften > 0) out.soften = soften;
  }
  if (finite(raw.hue)) {
    const hue = Math.round(clamp(Number(raw.hue), ...L.hue));
    if (hue !== 0) out.hue = hue;
  }
  if (Array.isArray(raw.tint)) {
    const a = cleanColour(raw.tint[0]);
    const b = cleanColour(raw.tint[1]);
    if (a && b) out.tint = [a, b];
  }
  return out;
}

/** The effects key: `{ effects }` when any effect is set, `{}` otherwise. */
export const effectsField = effects => (effects && Object.keys(effects).length ? { effects } : {});

/** Every effect with its value, defaults filled in, for the controls. */
export function overlayEffectValues(effects) {
  return { ...OVERLAY_EFFECT_DEFAULTS, ...normalizeOverlayEffects(effects) };
}

export const hasOverlayEffects = overlay => Boolean(overlay?.effects && Object.keys(overlay.effects).length);

const seconds = value => `${Number(value.toFixed(2))} s`;

/** The words for the Effects line when it is folded: "Trails 1.5 s, Speed 40%", or "" for none. */
export function overlayEffectsSummary(effects) {
  const set = normalizeOverlayEffects(effects);
  const parts = [];
  if (set.trails) parts.push(`Trails ${seconds(set.trails)}`);
  if (set.slow) parts.push(`Speed ${Math.round(set.slow * 100)}%`);
  if (set.soften) parts.push(`Soften ${Math.round(set.soften * 100)}%`);
  if (set.hue) parts.push(`Hue ${set.hue > 0 ? '+' : ''}${set.hue}°`);
  if (set.tint) parts.push('Tint');
  return parts.join(', ');
}

// ---- sampling

/**
 * Seven points to average for Soften: the point itself and six round it on a
 * hexagon, so a sweep's band is spread at four distances along any direction.
 * `[]` when Soften is off.
 */
export function softenOffsets(effects, frame) {
  const soften = effects?.soften || 0;
  if (!(soften > 0) || !frame) return [];
  const radius = soften * SOFTEN_REACH * Math.min(frame.halfWidth, frame.halfHeight);
  return Array.from({ length: 6 }, (_, index) => {
    const angle = index * Math.PI / 3 + Math.PI / 12;
    return { dx: Math.cos(angle) * radius, dy: Math.sin(angle) * radius };
  });
}

/**
 * The picture under `point` at time `t` with Slow and Soften. `sample(point,
 * t)` is the picture's own sampler (`{ rgb, level }` or null outside the
 * frame); `offsets` from softenOffsets. Null when the point is outside the
 * frame; a soften tap outside the frame counts as dark.
 */
export function sampleWithEffects(sample, point, t, effects, offsets = []) {
  const time = t * (effects?.slow ?? 1);
  const centre = sample(point, time);
  if (!centre || !offsets.length) return centre;
  let r = centre.rgb[0], g = centre.rgb[1], b = centre.rgb[2], level = centre.level;
  for (const { dx, dy } of offsets) {
    const tap = sample({ x: point.x + dx, y: point.y + dy }, time);
    if (!tap) continue;
    r += tap.rgb[0]; g += tap.rgb[1]; b += tap.rgb[2]; level += tap.level;
  }
  const n = offsets.length + 1;
  return { rgb: [r / n, g / n, b / n], level: level / n };
}

// The hue turn as a colour matrix (the same one CSS hue-rotate uses): cheap,
// and it keeps grey grey.
function hueMatrix(degrees) {
  const a = degrees * Math.PI / 180;
  const c = Math.cos(a), s = Math.sin(a);
  return [
    0.213 + c * 0.787 - s * 0.213, 0.715 - c * 0.715 - s * 0.715, 0.072 - c * 0.072 + s * 0.928,
    0.213 - c * 0.213 + s * 0.143, 0.715 + c * 0.285 + s * 0.140, 0.072 - c * 0.072 - s * 0.283,
    0.213 - c * 0.213 - s * 0.787, 0.715 - c * 0.715 + s * 0.715, 0.072 + c * 0.928 + s * 0.072,
  ];
}

const byte = value => clamp(value, 0, 255);

/**
 * Hue and Tint on one sample, or the sample itself when neither is set.
 * Tint maps the sample's level 0..1 from its first colour to its second and
 * multiplies by the level, so black stays black.
 */
export function colourEffects(effects) {
  const hue = effects?.hue || 0;
  const tint = Array.isArray(effects?.tint) ? effects.tint : null;
  if (!hue && !tint) return null;
  const m = hue ? hueMatrix(hue) : null;
  return sample => {
    if (!sample) return sample;
    let [r, g, b] = sample.rgb;
    if (m) {
      const nr = m[0] * r + m[1] * g + m[2] * b;
      const ng = m[3] * r + m[4] * g + m[5] * b;
      const nb = m[6] * r + m[7] * g + m[8] * b;
      r = byte(nr); g = byte(ng); b = byte(nb);
    }
    if (tint) {
      const k = clamp(sample.level, 0, 1);
      const [lo, hi] = tint;
      r = (lo[0] + (hi[0] - lo[0]) * k) * k;
      g = (lo[1] + (hi[1] - lo[1]) * k) * k;
      b = (lo[2] + (hi[2] - lo[2]) * k) * k;
    }
    return { rgb: [r, g, b], level: sample.level };
  };
}

/**
 * The picture's time for a recording `loopSeconds` long, so the loop closes.
 * A picture moving `passesPerSecond` whole passes a second (its speed times
 * Slow) repeats every 1 / passesPerSecond seconds. When a whole number of
 * passes lands within 10% of the loop, its speed is nudged to fit exactly
 * (`{ scale }`, the time multiplier). When it does not (a very slow picture
 * whose one pass is longer than the loop), the last second is crossfaded into
 * the first (`{ crossfade: 1 }`). A picture that does not move needs neither.
 */
export function overlayLoopPlan(passesPerSecond, loopSeconds) {
  if (!(passesPerSecond > 0) || !(loopSeconds > 0)) return { scale: 1, crossfade: 0 };
  const passes = passesPerSecond * loopSeconds;
  const whole = Math.round(passes);
  if (whole >= 1 && Math.abs(whole - passes) / passes <= 0.1) return { scale: whole / passes, crossfade: 0 };
  return { scale: 1, crossfade: Math.min(1, loopSeconds / 2) };
}

// ---- trails

/** How much a trail keeps per step for `trails` seconds. */
export const trailDecay = (trails, dt = TRAIL_STEP_SECONDS) => (trails > 0 ? TRAIL_FLOOR ** (dt / trails) : 0);

/**
 * One overlay's trail memory. `advance(t, sampleAt)` brings it to time `t`
 * (seconds) and returns the trailed samples. `sampleAt(time)` gives the
 * processed samples (after hue and tint) of every LED at that time, as an
 * array of `{ rgb, level }` or null outside the frame.
 *
 * It steps on the grid k * dt from where it began: each step keeps, per LED
 * and channel, max(sample, last * decay). A time between grid points shows
 * the last step faded by the part step and maxed with the picture at `t`, so
 * the canvas stays smooth while every grid frame is exact. A time before the
 * last step (a clock that started again) starts it afresh. A jump longer than
 * the trail itself skips the steps that would have faded to nothing.
 */
export function createTrailStepper({ trails, dt = TRAIL_STEP_SECONDS } = {}) {
  const decay = trailDecay(trails, dt);
  const keep = Math.ceil((trails || 0) / dt) + 2;
  let state = null; // Float64Array, 4 per LED: r, g, b, level
  let lastK = null;
  let count = -1;
  let lastSamples = []; // the samples of the last step: which LEDs are inside the frame

  const fold = (samples, into, fade) => {
    for (let i = 0; i < count; i += 1) {
      const s = samples[i];
      const o = i * 4;
      const r = into[o] * fade, g = into[o + 1] * fade, b = into[o + 2] * fade, l = into[o + 3] * fade;
      into[o] = s && s.rgb[0] > r ? s.rgb[0] : r;
      into[o + 1] = s && s.rgb[1] > g ? s.rgb[1] : g;
      into[o + 2] = s && s.rgb[2] > b ? s.rgb[2] : b;
      into[o + 3] = s && s.level > l ? s.level : l;
    }
  };
  const read = (values, inside) => inside.map((s, i) => (s
    ? { rgb: [values[i * 4], values[i * 4 + 1], values[i * 4 + 2]], level: values[i * 4 + 3] }
    : null));

  return {
    reset() { state = null; lastK = null; count = -1; lastSamples = []; },
    advance(t, sampleAt) {
      const k = Math.floor(t / dt + 1e-6);
      if (state === null || k < lastK) {
        lastSamples = sampleAt(k * dt);
        count = lastSamples.length;
        state = new Float64Array(count * 4);
        fold(lastSamples, state, 0);
        lastK = k;
      }
      if (k - lastK > keep) {
        state.fill(0);
        lastK = k - keep;
      }
      while (lastK < k) {
        lastK += 1;
        lastSamples = sampleAt(lastK * dt);
        if (lastSamples.length !== count) { count = lastSamples.length; state = new Float64Array(count * 4); }
        fold(lastSamples, state, decay);
      }
      const between = t - k * dt;
      if (!(between > 1e-6)) return read(state, lastSamples);
      const now = sampleAt(t);
      if (now.length !== count) return now;
      const shown = Float64Array.from(state);
      fold(now, shown, decay ** (between / dt));
      return read(shown, now);
    },
  };
}

/**
 * The trail memory for a set of overlays: one stepper per overlay id, started
 * afresh whenever that overlay's picture, frame, targets, effects or LEDs
 * change (`key`). `forget(ids)` drops the ones no longer there.
 */
export function createOverlayTrails() {
  const steppers = new Map();
  return {
    stepper(id, key, trails) {
      const found = steppers.get(id);
      if (found && found.key === key) return found.stepper;
      const stepper = createTrailStepper({ trails });
      steppers.set(id, { key, stepper });
      return stepper;
    },
    keep(ids) {
      for (const id of [...steppers.keys()]) if (!ids.has(id)) steppers.delete(id);
    },
    get size() { return steppers.size; },
  };
}
