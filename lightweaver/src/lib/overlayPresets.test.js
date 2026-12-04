import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BUILT_IN_OVERLAY_PRESETS, normalizeOverlayPresets, overlayMatchesPreset, overlayPresetPatch, overlaySpeed, overlaySpeedPatch,
  presetAsPatch, removeOverlayPreset, resetEffectsPatch, saveOverlayPreset, savedOverlayPresets,
} from './overlayPresets.js';
import { addOverlay, normalizeOverlay, updateOverlay } from './overlays.js';
import { addGrouping, groupingsAreEmpty, groupingsForProject, normalizeGroupings } from './groupings.js';
import { normalizePlacedLook } from './placedLook.js';
import { presetSwatches, isPlacedSwatchOn, placedLookGradient } from './placedSwatches.js';

const STRIPS = [{ id: 'a', pixels: [{ x: 0, y: 0 }, { x: 10, y: 0 }] }];
const preset = id => BUILT_IN_OVERLAY_PRESETS.find(item => item.id === id);
const picture = (extra = {}) => normalizePlacedLook({ mode: 'sweep', speed: 0.3, frame: { x: 5, y: 0, halfWidth: 20, halfHeight: 10, turn: 15 }, ...extra });
function stateWith(overlay = {}) {
  const base = normalizeGroupings({ groupings: [{ id: 'g1', name: 'G', layers: [] }] }, STRIPS);
  return addOverlay(base, 'g1', { picture: picture(), ...overlay }).state;
}
const overlayOf = state => state.groupings[0].overlays[0];

test('the built-in presets, with the values they set', () => {
  assert.deepEqual(BUILT_IN_OVERLAY_PRESETS.map(item => item.name), ['Soft glow', 'Slow drift', 'Ripple', 'Sparkle', 'Sharp']);
  assert.deepEqual(preset('ripple').picture, { mode: 'rings', speed: 0.4, repeat: 3, width: 0.3, softness: 0.6 });
  assert.equal(preset('sparkle').blend, 'add');
});

test('a preset is one change to the record: picture, effects and blend together, frame and targets kept', () => {
  const state = stateWith({ targets: ['strip:a'], effects: { hue: 30 } });
  const before = overlayOf(state);
  const after = overlayOf(updateOverlay(state, 'g1', before.id, overlayPresetPatch(before, preset('ripple'))));
  assert.equal(after.picture.mode, 'rings');
  assert.equal(after.picture.repeat, 3);
  assert.deepEqual(after.picture.frame, before.picture.frame);
  assert.deepEqual(after.targets, ['strip:a']);
  assert.deepEqual(after.effects, { trails: 1.2, soften: 0.15, hue: 30 }, 'a preset leaves the effects it does not name');
  const sparkle = overlayOf(updateOverlay(state, 'g1', before.id, overlayPresetPatch(before, preset('sparkle'))));
  assert.equal(sparkle.blend, 'add');
  const sharp = overlayOf(updateOverlay(state, 'g1', before.id, overlayPresetPatch(before, preset('ripple'))));
  const cleared = overlayPresetPatch(sharp, preset('sharp'));
  assert.deepEqual(cleared.effects, {});
});

test('a preset chip shows selected only while the overlay still matches it', () => {
  const state = stateWith();
  const plain = overlayOf(state);
  assert.equal(overlayMatchesPreset(plain, preset('sharp')), true, 'no effects is Sharp');
  assert.equal(overlayMatchesPreset(plain, preset('ripple')), false);
  const rippled = overlayOf(updateOverlay(state, 'g1', plain.id, overlayPresetPatch(plain, preset('ripple'))));
  assert.equal(overlayMatchesPreset(rippled, preset('ripple')), true);
  assert.equal(overlayMatchesPreset(rippled, preset('sharp')), false);
  const nudged = overlayOf(updateOverlay({ ...state, groupings: [{ ...state.groupings[0], overlays: [rippled] }] }, 'g1', plain.id, { effects: { ...rippled.effects, trails: 1.5 } }));
  assert.equal(overlayMatchesPreset(nudged, preset('ripple')), false);
});

test('one Speed: the picture speed times Slow; setting it writes the picture and drops Slow', () => {
  const overlay = normalizeOverlay({ id: 'o1', picture: picture({ speed: 0.5 }), effects: { slow: 0.4, trails: 1 } });
  assert.ok(Math.abs(overlaySpeed(overlay) - 0.2) < 1e-9);
  const patch = overlaySpeedPatch(overlay, 0.25);
  assert.equal(patch.picture.speed, 0.25);
  assert.deepEqual(patch.effects, { trails: 1 });
  const next = normalizeOverlay({ ...overlay, ...patch });
  assert.equal(overlaySpeed(next), 0.25);
  // A preset without a speed keeps the speed the owner sees; Reset effects too.
  const kept = overlayPresetPatch(overlay, preset('sharp'));
  assert.ok(Math.abs(kept.picture.speed - 0.2) < 1e-9);
  assert.deepEqual(resetEffectsPatch(overlay).effects, {});
  assert.ok(Math.abs(resetEffectsPatch(overlay).picture.speed - 0.2) < 1e-9);
});

test('saved presets: made from an overlay without its frame or targets, kept by normalize, removed again', () => {
  let state = stateWith({ targets: ['strip:a'], amount: 0.6, blend: 'shape', effects: { trails: 2, slow: 0.5, tint: [[1, 2, 3], [200, 100, 50]] } });
  const made = saveOverlayPreset(state, overlayOf(state), 'Warm glow');
  assert.equal(made.presetId, 'p1');
  state = made.state;
  const [saved] = savedOverlayPresets(state);
  assert.equal(saved.name, 'Warm glow');
  assert.equal(saved.picture.frame, undefined);
  assert.equal(saved.targets, undefined);
  assert.equal(saved.picture.speed, 0.15, 'Slow is folded into the speed');
  assert.deepEqual(saved.effects, { trails: 2, tint: [[1, 2, 3], [200, 100, 50]] });
  assert.deepEqual([saved.amount, saved.blend], [0.6, 'shape']);
  // Normalize, a project save and load, and Save a copy all keep it.
  const again = normalizeGroupings(JSON.parse(JSON.stringify(state)), STRIPS);
  assert.deepEqual(again.overlayPresets, state.overlayPresets);
  assert.deepEqual(groupingsForProject(state, STRIPS).overlayPresets, state.overlayPresets);
  const copied = addGrouping(again, 'Copy');
  assert.deepEqual((copied.state || copied).overlayPresets, state.overlayPresets);
  assert.equal(groupingsAreEmpty({ groupings: [{ id: 'g1', layers: [] }], overlayPresets: state.overlayPresets }), false);
  // A second one gets the next id; bad entries are dropped.
  const second = saveOverlayPreset(state, overlayOf(state), '');
  assert.equal(second.presetId, 'p2');
  assert.equal(savedOverlayPresets(second.state)[1].name, 'My look 1');
  assert.deepEqual(normalizeOverlayPresets([{ id: '' }, null, { id: 'p1' }, { id: 'p1' }]).map(item => item.id), ['p1']);
  // Removed, the key goes too.
  const removed = removeOverlayPreset(state, 'p1');
  assert.equal('overlayPresets' in removed, false);
});

test('a project with no saved presets saves exactly as before', () => {
  const raw = { version: 3, activeId: 'g1', swatches: {}, groupings: [{ id: 'g1', name: 'G', seeded: false, layers: [], stripLooks: {} }] };
  const out = normalizeGroupings(raw, STRIPS);
  assert.equal(JSON.stringify(out), JSON.stringify(raw));
  assert.equal('overlayPresets' in normalizeGroupings({ ...raw, overlayPresets: [] }, STRIPS), false);
});

test('a saved preset is a placed swatch that makes an overlay with its options', () => {
  let state = stateWith({ effects: { hue: 90, trails: 1 }, blend: 'add', amount: 0.5 });
  state = saveOverlayPreset(state, overlayOf(state), 'Blue drift').state;
  const [swatch] = presetSwatches(savedOverlayPresets(state));
  assert.equal(swatch.id, 'preset-p1');
  assert.equal(swatch.label, 'Blue drift');
  assert.equal(swatch.gradient, placedLookGradient(normalizePlacedLook(swatch.preset.picture), { hue: 90, trails: 1 }));
  assert.equal(isPlacedSwatchOn(overlayOf(state).picture, swatch), false);
  const patch = presetAsPatch(swatch.preset);
  const fresh = normalizeOverlay({ id: 'o9', picture: normalizePlacedLook(patch.picture), amount: patch.amount, blend: patch.blend, effects: swatch.preset.effects });
  assert.deepEqual([fresh.amount, fresh.blend, fresh.effects], [0.5, 'add', { trails: 1, hue: 90 }]);
  assert.equal(overlayMatchesPreset(fresh, patch), true);
});
