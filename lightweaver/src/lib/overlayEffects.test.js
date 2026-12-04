import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TRAIL_STEP_SECONDS, colourEffects, createTrailStepper, effectsField, normalizeOverlayEffects, overlayEffectsSummary,
  overlayLoopPlan, sampleWithEffects, softenOffsets, trailDecay,
} from './overlayEffects.js';
import { createOverlayTrails, mixOverlays, normalizeOverlay, overlaySampler, updateOverlay } from './overlays.js';
import { normalizeGroupings } from './groupings.js';
import { normalizePlacedLook, placedLookSample } from './placedLook.js';
import { compileWiring } from './wiringCompiler.js';
import { makeDefaultWiring } from './wiringModel.js';
import { LWSEQ_HEADER_BYTES } from './standaloneController.js';
import { bakeCompOverlay, hashCompOverlaySource } from './compOverlayRecording.js';
import { placedLookGradient } from './placedSwatches.js';

const row = (id, count, y = 50, x0 = 0, gap = 2) => ({ id, pixels: Array.from({ length: count }, (_, i) => ({ x: x0 + i * gap, y })) });
const wired = list => {
  const compiled = compileWiring({ wiring: makeDefaultWiring(list), strips: list, groups: [], symmetry: null });
  assert.equal(compiled.ok, true, JSON.stringify(compiled.errors));
  return compiled;
};
const sweep = (extra = {}) => normalizePlacedLook({
  mode: 'sweep', speed: 0.5, width: 0.2, softness: 0.3, repeat: 1, colours: [[255, 120, 20], [40, 80, 255]],
  frame: { x: 30, y: 50, halfWidth: 32, halfHeight: 10, turn: 0 }, ...extra,
});
const black = strips => () => new Map(strips.map(strip => [strip.id, { leds: strip.pixels.map(() => ({ r: 0, g: 0, b: 0 })) }]));
const flatOf = (map, strips) => strips.flatMap(strip => map.get(strip.id).leds.flatMap(led => (led ? [led.r, led.g, led.b] : [0, 0, 0])));
const maxDiff = (a, b) => a.reduce((most, value, i) => Math.max(most, Math.abs(value - b[i])), 0);

test('effects are clamped, rounded to their steps and every default is dropped', () => {
  assert.deepEqual(normalizeOverlayEffects({ slow: 1, trails: 0, soften: 0, hue: 0, tint: null }), {});
  assert.deepEqual(normalizeOverlayEffects({ slow: 0.001, trails: 9, soften: 2, hue: 400, tint: [[1, 2, 3], [300, -4, 5.4]] }),
    { slow: 0.05, trails: 3, soften: 1, hue: 180, tint: [[1, 2, 3], [255, 0, 5]] });
  assert.deepEqual(normalizeOverlayEffects({ slow: 'x', trails: null, tint: [[1, 2]] }), {});
  assert.deepEqual(normalizeOverlayEffects({ slow: 0.403, trails: 1.52 }), { slow: 0.4, trails: 1.5 });
  assert.deepEqual(effectsField({}), {});
  assert.equal(overlayEffectsSummary({ trails: 1.5, slow: 0.4 }), 'Trails 1.5 s, Speed 40%');
  assert.equal(overlayEffectsSummary(undefined), '');
});

test('an overlay without effects saves exactly as before: no effects key, same bytes', () => {
  const raw = { id: 'o1', name: 'Tide rings', picture: { mode: 'rings' }, amount: 0.5, blend: 'add', targets: ['strip:a'] };
  const plain = normalizeOverlay(raw);
  assert.deepEqual(Object.keys(plain), ['id', 'name', 'picture', 'amount', 'blend', 'hidden', 'targets']);
  assert.equal(JSON.stringify(normalizeOverlay({ ...raw, effects: { slow: 1, hue: 0 } })), JSON.stringify(plain));
  const strips = [row('a', 4)];
  const recordJson = JSON.stringify(normalizeGroupings({ groupings: [{ id: 'g1', name: 'G', layers: [], overlays: [raw] }] }, strips));
  assert.equal(recordJson.includes('effects'), false);
  // Setting an effect and putting it back leaves no trace.
  const state = normalizeGroupings({ groupings: [{ id: 'g1', name: 'G', layers: [], overlays: [raw] }] }, strips);
  const on = updateOverlay(state, 'g1', 'o1', { effects: { trails: 1 } });
  assert.deepEqual(on.groupings[0].overlays[0].effects, { trails: 1 });
  const off = updateOverlay(on, 'g1', 'o1', { effects: { trails: 0 } });
  assert.equal(JSON.stringify(off), JSON.stringify(state));
});

test('Slow evaluates the picture at t * slow', () => {
  const strips = [row('a', 30)];
  const plain = { id: 'o1', picture: sweep(), amount: 1 };
  const slowed = { ...plain, effects: { slow: 0.25 } };
  for (const t of [0.3, 1.7, 5]) {
    const a = mixOverlays({ baseByStrip: black(strips)(), overlays: [slowed], strips, t });
    const b = mixOverlays({ baseByStrip: black(strips)(), overlays: [plain], strips, t: t * 0.25 });
    assert.deepEqual(flatOf(a, strips), flatOf(b, strips));
  }
});

test('Soften averages the point and six taps round it on a hexagon', () => {
  const look = sweep({ speed: 0 });
  const effects = { soften: 0.6 };
  const offsets = softenOffsets(effects, look.frame);
  assert.equal(offsets.length, 6);
  const radius = 0.6 * 0.35 * 10;
  for (const { dx, dy } of offsets) assert.ok(Math.abs(Math.hypot(dx, dy) - radius) < 1e-9);
  const point = { x: 30, y: 50 };
  const got = sampleWithEffects((p, t) => placedLookSample(look, p, t), point, 0, effects, offsets);
  const taps = [point, ...offsets.map(({ dx, dy }) => ({ x: point.x + dx, y: point.y + dy }))].map(p => placedLookSample(look, p, 0));
  const mean = i => taps.reduce((sum, tap) => sum + (tap ? tap.rgb[i] : 0), 0) / 7;
  assert.deepEqual(got.rgb.map(v => Math.round(v * 1000)), [0, 1, 2].map(i => Math.round(mean(i) * 1000)));
  assert.ok(Math.abs(got.level - taps.reduce((sum, tap) => sum + (tap ? tap.level : 0), 0) / 7) < 1e-9);
  assert.deepEqual(softenOffsets({}, look.frame), []);
});

test('Hue turns colours and keeps grey grey; Tint maps brightness across two colours and keeps black black', () => {
  const turn = colourEffects({ hue: 120 });
  const red = turn({ rgb: [255, 0, 0], level: 1 });
  assert.ok(red.rgb[1] > red.rgb[0] && red.rgb[1] > red.rgb[2], `red turned 120 degrees is mostly green: ${red.rgb}`);
  const grey = turn({ rgb: [100, 100, 100], level: 0.4 });
  assert.ok(grey.rgb.every(v => Math.abs(v - 100) < 0.5));
  const tint = colourEffects({ tint: [[0, 0, 200], [255, 255, 0]] });
  assert.deepEqual(tint({ rgb: [9, 9, 9], level: 0 }).rgb, [0, 0, 0]);
  assert.deepEqual(tint({ rgb: [9, 9, 9], level: 1 }).rgb, [255, 255, 0]);
  assert.deepEqual(tint({ rgb: [9, 9, 9], level: 0.5 }).rgb, [(0 + 127.5) * 0.5, (0 + 127.5) * 0.5, (200 - 100) * 0.5]);
  assert.equal(colourEffects({}), null);
  // The row thumbnail shows them; without effects it is the gradient as before.
  const look = sweep();
  assert.equal(placedLookGradient(look, null), placedLookGradient(look));
  assert.notEqual(placedLookGradient(look, { hue: 90 }), placedLookGradient(look));
});

test('a trail falls to about 5% after its seconds, and steps the same whatever the frame times', () => {
  const trails = 1;
  // A light that is on until 0.5 s, then off.
  const sampleAt = t => [{ rgb: t < 0.5 - 1e-9 ? [200, 100, 50] : [0, 0, 0], level: t < 0.5 - 1e-9 ? 1 : 0 }];
  const stepper = createTrailStepper({ trails });
  const at = t => stepper.advance(t, sampleAt)[0];
  assert.deepEqual(at(0).rgb, [200, 100, 50]);
  const offAt = Math.ceil(0.5 / TRAIL_STEP_SECONDS) * TRAIL_STEP_SECONDS;
  const lastOn = offAt - TRAIL_STEP_SECONDS;
  const later = at(lastOn + trails);
  assert.ok(Math.abs(later.rgb[0] / 200 - 0.05) < 0.002, `about 5% after one second: ${later.rgb[0] / 200}`);
  assert.ok(Math.abs(trailDecay(trails) ** (1 / TRAIL_STEP_SECONDS) - 0.05) < 1e-9);

  // A canvas that draws at odd times agrees with a recording at every grid step.
  const grid = createTrailStepper({ trails });
  const odd = createTrailStepper({ trails });
  const oddTimes = [0, 0.013, 0.051, 0.11, 0.3337, 0.49, 0.62, 0.9];
  for (const t of oddTimes) odd.advance(t, sampleAt);
  for (let k = 0; k <= 30; k += 1) grid.advance(k * TRAIL_STEP_SECONDS, sampleAt);
  assert.deepEqual(odd.advance(30 * TRAIL_STEP_SECONDS, sampleAt), grid.advance(30 * TRAIL_STEP_SECONDS, sampleAt));
  // A clock that starts again starts the trail again.
  assert.deepEqual(odd.advance(0, sampleAt)[0].rgb, [200, 100, 50]);
});

test('trails need the memory: the still drawings show none, the canvas shows one', () => {
  const strips = [row('a', 30)];
  const overlay = { id: 'o1', picture: sweep({ speed: 1 }), amount: 1, effects: { trails: 1.5 } };
  const at = t => flatOf(mixOverlays({ baseByStrip: black(strips)(), overlays: [overlay], strips, t }), strips);
  const memory = createOverlayTrails();
  let trailed;
  for (let t = 0; t <= 2; t += TRAIL_STEP_SECONDS) {
    trailed = flatOf(mixOverlays({ baseByStrip: black(strips)(), overlays: [overlay], strips, t, trails: memory }), strips);
  }
  const lit = list => list.filter(v => v > 8).length;
  assert.ok(lit(trailed) > lit(at(2)) + 6, `a trail lights more of the strip: ${lit(trailed)} vs ${lit(at(2))}`);
  // A change to the overlay starts its trail afresh.
  const changed = { ...overlay, effects: { trails: 1.5, hue: 30 } };
  const fresh = flatOf(mixOverlays({ baseByStrip: black(strips)(), overlays: [changed], strips, t: 2, trails: memory }), strips);
  const still = flatOf(mixOverlays({ baseByStrip: black(strips)(), overlays: [changed], strips, t: 2 }), strips);
  assert.deepEqual(fresh, still);
});

test('a loop closes: whole passes nudge the speed, and a pass longer than the loop crossfades its last second', () => {
  assert.deepEqual(overlayLoopPlan(0.3, 20), { scale: 1, crossfade: 0 });
  const nudged = overlayLoopPlan(0.31, 20);
  assert.equal(nudged.crossfade, 0);
  assert.ok(Math.abs(0.31 * 20 * nudged.scale - 6) < 1e-9);
  assert.deepEqual(overlayLoopPlan(0.3 * 0.05, 20), { scale: 1, crossfade: 1 });
  assert.deepEqual(overlayLoopPlan(0, 20), { scale: 1, crossfade: 0 });

  // A very slow picture: the frame after the last is the first, within a frame's move.
  const strips = [row('a', 30)];
  const overlay = normalizeOverlay({ id: 'o1', picture: sweep({ speed: 0.3 }), amount: 1, effects: { slow: 0.05 } });
  const sampleAt = overlaySampler(overlay, strips, { loopSeconds: 20 });
  const flat = samples => samples.flatMap(s => (s ? s.rgb : [0, 0, 0]));
  let step = 0;
  for (let k = 1; k < 480; k += 1) step = Math.max(step, maxDiff(flat(sampleAt((k - 1) / 24)), flat(sampleAt(k / 24))));
  const seam = maxDiff(flat(sampleAt(20 - 1 / 24)), flat(sampleAt(0)));
  assert.ok(seam <= step + 0.5, `seam ${seam} vs the largest move between frames ${step}`);
  // Without the crossfade the picture would jump at the seam.
  const open = overlaySampler(overlay, strips);
  assert.ok(maxDiff(flat(open(20 - 1 / 24)), flat(open(0))) > seam * 3);
});

test('the recording runs trails through one whole loop first, so its first frame continues its last', async () => {
  const strips = [row('a', 40)];
  const compiledWiring = wired(strips);
  const overlay = normalizeOverlay({ id: 'o1', picture: sweep({ speed: 0.5 }), amount: 1, effects: { trails: 1.5, slow: 0.6 } });
  const grouping = { id: 'g1', name: 'G', layers: [], stripLooks: {}, overlays: [overlay] };
  const bake = await bakeCompOverlay({ grouping, strips, compiledWiring, renderBase: black(strips), seconds: 4, fps: 24 });
  const frame = i => [...bake.bytes.subarray(LWSEQ_HEADER_BYTES + i * 120, LWSEQ_HEADER_BYTES + (i + 1) * 120)];
  let largest = 0;
  for (let i = 1; i < bake.frameCount; i += 1) largest = Math.max(largest, maxDiff(frame(i - 1), frame(i)));
  const seam = maxDiff(frame(bake.frameCount - 1), frame(0));
  assert.ok(seam <= largest + 2, `seam ${seam} vs the largest move between frames ${largest}`);
  // The trail is there on frame 0: more lights are on than the bare picture lights.
  const bare = overlaySampler(overlay, strips, { loopSeconds: bake.seconds })(0).filter(s => s && Math.max(...s.rgb) > 8).length;
  const lit = [];
  for (let i = 0; i < 40; i += 1) lit.push(Math.max(...frame(0).slice(i * 3, i * 3 + 3)) > 8);
  assert.ok(lit.filter(Boolean).length > bare + 4);
});

test('a change to an effect marks the recording out of date', async () => {
  const strips = [row('a', 4)];
  const compiledWiring = wired(strips);
  const overlay = normalizeOverlay({ id: 'o1', picture: sweep(), amount: 1 });
  const grouping = effects => ({ id: 'g1', name: 'G', layers: [], stripLooks: {}, overlays: [normalizeOverlay({ ...overlay, effects })] });
  const plain = await hashCompOverlaySource({ grouping: grouping(undefined), strips, compiledWiring });
  const trailed = await hashCompOverlaySource({ grouping: grouping({ trails: 1 }), strips, compiledWiring });
  const hued = await hashCompOverlaySource({ grouping: grouping({ hue: 20 }), strips, compiledWiring });
  assert.notEqual(plain, trailed);
  assert.notEqual(trailed, hued);
  assert.equal(plain, await hashCompOverlaySource({ grouping: grouping({ slow: 1 }), strips, compiledWiring }));
});

test('a 300 light, two overlay recording with Trails and Soften stays inside the time budget', async () => {
  const strips = [row('a', 150, 40, 0, 0.4), row('b', 150, 60, 0, 0.4)];
  const compiledWiring = wired(strips);
  const overlays = [
    normalizeOverlay({ id: 'o1', picture: sweep({ speed: 0.4 }), amount: 1, effects: { trails: 2, soften: 0.8, slow: 0.5 } }),
    normalizeOverlay({ id: 'o2', picture: normalizePlacedLook({ mode: 'rings', speed: 0.3, frame: { x: 30, y: 50, halfWidth: 40, halfHeight: 30 } }), amount: 0.7, blend: 'add', effects: { trails: 1, soften: 0.5, hue: 40 } }),
  ];
  const grouping = { id: 'g1', name: 'G', layers: [], stripLooks: {}, overlays };
  const base = black(strips)();
  const started = performance.now();
  const bake = await bakeCompOverlay({ grouping, strips, compiledWiring, renderBase: () => base });
  const ms = performance.now() - started;
  assert.equal(bake.frameCount, 480);
  console.log(`# bake: 300 lights, 2 overlays with trails and soften, 480 frames: ${Math.round(ms)} ms`);
  assert.ok(ms < 5000, `${Math.round(ms)} ms`);
});
