// Presets for an overlay (lib/overlays.js): one click sets how the picture
// moves and looks. Five are built in; the owner can save more, which live in
// the project's arrangement record (`overlayPresets`, next to the pattern
// swatches) and show as swatches in the Pattern panel's Placed row.
//
//   record.overlayPresets = [{ id: 'p1', name: 'Warm glow',
//     picture: { mode, colours, width, softness, repeat, speed, reverse, alikeOnSides },
//     amount, blend, effects }]
//
// A saved preset keeps the picture, its motion, its look, the blend and the
// amount. Never the frame (where it sits) and never the targets (what it plays
// on): those belong to the overlay it is applied to. The key is only written
// when there is at least one, so a project without saved presets saves
// exactly as before. Every function here is pure.
//
// ONE SPEED. A picture has its own `speed` (whole passes a second, 0..1) and
// the Slow effect scales its time (lib/overlayEffects.js). The owner sees one
// Speed: passes a second = picture.speed * effects.slow. Setting it writes the
// picture's speed and drops Slow, so the two never disagree.

import { normalizePlacedLook } from './placedLook.js';
import { OVERLAY_BLENDS } from './overlays.js';
import { effectsField, normalizeOverlayEffects } from './overlayEffects.js';

export const MAX_SAVED_OVERLAY_PRESETS = 12;

const text = value => (typeof value === 'string' ? value.trim() : '');

// What a preset may set. Picture fields are merged into the overlay's picture
// (its frame stays); effects are set whole (an effect a preset leaves out is
// left as it was); blend and amount replace.
export const BUILT_IN_OVERLAY_PRESETS = Object.freeze([
  Object.freeze({
    id: 'soft-glow', name: 'Soft glow', title: 'Slow, long trails, heavily softened',
    picture: Object.freeze({ speed: 0.12, softness: 1 }),
    effects: Object.freeze({ trails: 2.5, soften: 0.8 }),
  }),
  Object.freeze({
    id: 'slow-drift', name: 'Slow drift', title: 'Very slow, short trails, lightly softened',
    picture: Object.freeze({ speed: 0.04 }),
    effects: Object.freeze({ trails: 0.5, soften: 0.25 }),
  }),
  Object.freeze({
    id: 'ripple', name: 'Ripple', title: 'Rings at a medium speed with medium trails',
    picture: Object.freeze({ mode: 'rings', speed: 0.4, repeat: 3, width: 0.3, softness: 0.6 }),
    effects: Object.freeze({ trails: 1.2, soften: 0.15 }),
  }),
  Object.freeze({
    id: 'sparkle', name: 'Sparkle', title: 'Fast and crisp, added as light',
    picture: Object.freeze({ speed: 1, width: 0.12, softness: 0.2, repeat: 4 }),
    effects: Object.freeze({ trails: 0, soften: 0 }),
    blend: 'add',
  }),
  Object.freeze({
    id: 'sharp', name: 'Sharp', title: 'Every effect off: the picture as drawn',
    picture: Object.freeze({}),
    effects: Object.freeze({ trails: 0, soften: 0, hue: 0, tint: null }),
  }),
]);

/** Passes a second the owner sees: the picture's speed times Slow. */
export const overlaySpeed = overlay => (Number(overlay?.picture?.speed) || 0) * (overlay?.effects?.slow ?? 1);

/** The patch for one Speed: the picture takes it, and Slow goes. */
export function overlaySpeedPatch(overlay, speed) {
  const { slow: _gone, ...effects } = overlay?.effects || {};
  return {
    picture: normalizePlacedLook({ ...overlay.picture, speed: Math.max(0, Math.min(1, Number(speed) || 0)) }),
    effects,
  };
}

/**
 * The patch that applies `preset` to `overlay` (for updateOverlay). Its frame,
 * targets, name and eye stay. Slow is folded away: a preset with a speed sets
 * the one Speed; one without keeps the overlay's speed as the owner sees it.
 */
export function overlayPresetPatch(overlay, preset) {
  const current = overlay?.picture || normalizePlacedLook({});
  const keepSpeed = preset.picture?.speed === undefined ? overlaySpeed(overlay) : preset.picture.speed;
  const picture = normalizePlacedLook({ ...current, ...(preset.picture || {}), speed: keepSpeed, frame: current.frame });
  const { slow: _gone, ...before } = overlay?.effects || {};
  const effects = normalizeOverlayEffects({ ...before, ...(preset.effects || {}) });
  return {
    picture,
    effects,
    ...(preset.blend ? { blend: preset.blend } : {}),
    ...(Number.isFinite(preset.amount) ? { amount: preset.amount } : {}),
  };
}

/**
 * Whether the overlay still looks like `preset`: applying it again would
 * change nothing the owner can see (its speed, picture, effects, blend, amount).
 */
export function overlayMatchesPreset(overlay, preset) {
  if (!overlay?.picture || !preset) return false;
  const next = overlayPresetPatch(overlay, preset);
  const { slow: _gone, ...effectsNow } = normalizeOverlayEffects(overlay.effects);
  const pictureNow = normalizePlacedLook({ ...overlay.picture, speed: overlaySpeed(overlay) });
  const same = (a, b) => JSON.stringify(a, (key, value) => (typeof value === 'number' ? Math.round(value * 1000) / 1000 : value))
    === JSON.stringify(b, (key, value) => (typeof value === 'number' ? Math.round(value * 1000) / 1000 : value));
  return same(next.picture, pictureNow) && same(next.effects, effectsNow)
    && (next.blend ?? overlay.blend) === overlay.blend
    && same(next.amount ?? overlay.amount, overlay.amount);
}

// The picture as a preset keeps it: no frame.
function presetPicture(raw) {
  const { frame: _frame, kind: _kind, ...rest } = normalizePlacedLook(raw || {});
  return rest;
}

/** One saved preset as stored, or null when it has no id. */
export function normalizeOverlayPreset(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = text(raw.id);
  if (!id) return null;
  const amount = Number.isFinite(Number(raw.amount)) && raw.amount !== null && raw.amount !== '' ? Math.max(0, Math.min(1, Number(raw.amount))) : 1;
  return {
    id,
    name: text(raw.name).slice(0, 40) || 'My look',
    picture: presetPicture(raw.picture),
    amount,
    blend: OVERLAY_BLENDS.includes(raw.blend) ? raw.blend : 'cover',
    ...effectsField(normalizeOverlayEffects(raw.effects)),
  };
}

/** The saved presets as stored: well formed, ids unique, at most MAX_SAVED_OVERLAY_PRESETS. */
export function normalizeOverlayPresets(raw) {
  const out = [];
  const ids = new Set();
  for (const item of Array.isArray(raw) ? raw : []) {
    if (out.length >= MAX_SAVED_OVERLAY_PRESETS) break;
    const preset = normalizeOverlayPreset(item);
    if (!preset || ids.has(preset.id)) continue;
    ids.add(preset.id);
    out.push(preset);
  }
  return out;
}

/** The key for the record: `{ overlayPresets }` when there are any, `{}` otherwise. */
export const overlayPresetsField = presets => (Array.isArray(presets) && presets.length ? { overlayPresets: presets } : {});

export const savedOverlayPresets = state => (Array.isArray(state?.overlayPresets) ? state.overlayPresets : []);

/** A saved preset in the shape a built-in one has, to apply it. Speed rides in the picture. */
export function presetAsPatch(saved) {
  const { slow: _gone, ...effects } = saved.effects || {};
  return {
    id: saved.id, name: saved.name,
    picture: { ...saved.picture, speed: (Number(saved.picture?.speed) || 0) * (saved.effects?.slow ?? 1) },
    effects: { trails: 0, soften: 0, hue: 0, tint: null, ...effects },
    blend: saved.blend, amount: saved.amount,
  };
}

/** The next free name like "My look 2". */
export function nextPresetName(state, base = 'My look') {
  const taken = new Set(savedOverlayPresets(state).map(preset => preset.name));
  for (let n = 1; ; n += 1) {
    const name = `${base} ${n}`;
    if (!taken.has(name)) return name;
  }
}

/**
 * Save `overlay` as a preset called `name`: its picture (without the frame),
 * motion, look, blend and amount. Returns `{ state, presetId }`; the same state
 * and a null id when the list is full.
 */
export function saveOverlayPreset(state, overlay, name = '') {
  const list = savedOverlayPresets(state);
  if (!overlay || list.length >= MAX_SAVED_OVERLAY_PRESETS) return { state, presetId: null };
  let n = 1;
  while (list.some(preset => preset.id === `p${n}`)) n += 1;
  const id = `p${n}`;
  const speed = overlaySpeed(overlay);
  const { slow: _gone, ...effects } = overlay.effects || {};
  const made = normalizeOverlayPreset({
    id, name: text(name) || nextPresetName(state),
    picture: { ...overlay.picture, speed }, amount: overlay.amount, blend: overlay.blend, effects,
  });
  return { state: { ...state, overlayPresets: [...list, made] }, presetId: id };
}

/** Remove a saved preset. Overlays made from it keep their settings. */
export function removeOverlayPreset(state, presetId) {
  const list = savedOverlayPresets(state);
  if (!list.some(preset => preset.id === presetId)) return state;
  const { overlayPresets: _gone, ...rest } = state;
  return { ...rest, ...overlayPresetsField(list.filter(preset => preset.id !== presetId)) };
}

/** Back to the picture as drawn: no effects, at the Speed the owner sees now. */
export function resetEffectsPatch(overlay) {
  return { picture: normalizePlacedLook({ ...overlay.picture, speed: overlaySpeed(overlay) }), effects: {} };
}
