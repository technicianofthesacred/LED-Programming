import test from 'node:test';
import assert from 'node:assert/strict';

import { compileWiring } from './wiringCompiler.js';
import { makeDefaultWiring } from './wiringModel.js';
import { LWSEQ_HEADER_BYTES } from './standaloneController.js';
import { normalizeOverlay } from './overlays.js';
import {
  COMP_OVERLAY_SIDECAR_FORMAT, bakeCompOverlay, compNeedsRecording, compOverlayLogicalFrame, compRecordingSentence,
  compRecordingTooBigSentence, estimateCompOverlayBake, hashCompOverlaySource, recordCompOverlay, verifyCompOverlayRecording,
} from './compOverlayRecording.js';

const row = (id, xs, y = 50) => ({ id, pixels: xs.map(x => ({ x, y })) });
const strips = [row('a', [10, 20, 30, 40]), row('b', [160, 170, 180, 190])];
function wired(list) {
  const compiled = compileWiring({ wiring: makeDefaultWiring(list), strips: list, groups: [], symmetry: null });
  assert.equal(compiled.ok, true, JSON.stringify(compiled.errors));
  return compiled;
}
// A red picture over strip a only.
const red = normalizeOverlay({
  id: 'o1', name: 'Ember rings',
  picture: { mode: 'sweep', speed: 0, width: 0.9, softness: 0, repeat: 1, colours: [[255, 0, 0], [255, 0, 0]], frame: { x: 25, y: 50, halfWidth: 30, halfHeight: 10 } },
});
const grouping = { id: 'g1', name: 'Whole tree', layers: [{ id: 'l1', name: 'All', mirrorOf: null, look: { swatchId: 'ocean', patternId: 'ocean', speed: 1, brightness: 1, hueShift: 0 }, children: [{ stripId: 'a' }, { stripId: 'b' }] }], stripLooks: {}, overlays: [red] };
// A stand-in for Studio's pattern renderer: blue, getting brighter with time.
const renderBase = t => new Map(strips.map(strip => [strip.id, { leds: strip.pixels.map(() => ({ r: 0, g: 0, b: Math.min(255, Math.round(t * 10)) })) }]));

test('only a comp with an overlay showing needs a recording', () => {
  assert.equal(compNeedsRecording(grouping), true);
  assert.equal(compNeedsRecording({ ...grouping, overlays: [{ ...red, hidden: true }] }), false);
  assert.equal(compNeedsRecording({ ...grouping, overlays: undefined }), false);
});

test('the sentences say what happened in one line each', () => {
  assert.equal(compRecordingSentence('Whole tree'), 'Whole tree is saved as a 20 second recording because it has an overlay.');
  assert.match(compRecordingTooBigSentence('Whole tree', 20 * 1024 * 1024, 16 * 1024 * 1024), /^Whole tree has an overlay, so it plays from a recording, and that recording would be 20\.0 MB\. The card takes up to 16\.0 MB/);
});

test('a 20 second loop at 24 frames a second, sized before it is made', () => {
  const estimate = estimateCompOverlayBake(wired(strips));
  assert.deepEqual([estimate.frameCount, estimate.fps, estimate.seconds, estimate.pixelCount], [480, 24, 20, 8]);
  assert.equal(estimate.totalBytes, LWSEQ_HEADER_BYTES + 8 * 3 * 480);
  assert.equal(estimate.fits, true);
  assert.equal(estimateCompOverlayBake(wired(strips), { maxBytes: 100 }).fits, false);
  assert.throws(() => estimateCompOverlayBake(wired(strips), { fps: 30 }), RangeError);
  assert.throws(() => estimateCompOverlayBake(null), TypeError);
});

test('each frame is the patterns with the overlays mixed in, at the same time for both', async () => {
  const frame = compOverlayLogicalFrame(renderBase(10), { grouping, strips, t: 10 });
  assert.deepEqual(frame.slice(0, 4).map(led => led.r > 0 && led.b === 0), [true, true, true, true], 'the picture covers strip a');
  assert.deepEqual(frame.slice(4).map(led => [led.r, led.b]), Array(4).fill([0, 100]), 'strip b keeps its pattern');

  const compiledWiring = wired(strips);
  const bake = await bakeCompOverlay({ grouping, strips, compiledWiring, renderBase, seconds: 1, fps: 2 });
  assert.equal(bake.frameCount, 2);
  assert.equal(bake.byteLength, LWSEQ_HEADER_BYTES + 8 * 3 * 2);
  const second = bake.bytes.subarray(LWSEQ_HEADER_BYTES + 24, LWSEQ_HEADER_BYTES + 48);
  // Frame 2 is at t = 0.5 s: blue is 5 where the patterns show.
  assert.ok([...second].includes(5));
});

test('the recording refuses a file over the limit and stops when asked', async () => {
  const compiledWiring = wired(strips);
  await assert.rejects(bakeCompOverlay({ grouping, strips, compiledWiring, renderBase, maxBytes: 100 }), RangeError);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(bakeCompOverlay({ grouping, strips, compiledWiring, renderBase, signal: controller.signal }), { name: 'AbortError' });
  await assert.rejects(bakeCompOverlay({ grouping, strips, compiledWiring }), TypeError);
});

test('the sidecar fingerprints the comp; a change to an overlay, a look or a strip makes it out of date', async () => {
  const compiledWiring = wired(strips);
  const input = { grouping, strips, compiledWiring, renderBase, seconds: 1, fps: 4 };
  const result = await recordCompOverlay(input);
  assert.equal(result.sidecar.format, COMP_OVERLAY_SIDECAR_FORMAT);
  assert.equal(result.sidecar.groupingId, 'g1');
  assert.equal(result.sidecar.layoutPhysicalOrderSha256, await hashCompOverlaySource(input));
  assert.equal(result.sidecar.look.kind, 'comp-overlay');
  assert.equal(result.estimate.totalBytes, result.bytes.byteLength);
  assert.deepEqual(await verifyCompOverlayRecording(result, input), { ok: true });

  const amount = { ...input, grouping: { ...grouping, overlays: [{ ...red, amount: 0.5 }] } };
  assert.deepEqual(await verifyCompOverlayRecording(result, amount), { ok: false, reason: 'recording-stale' });
  const look = { ...input, grouping: { ...grouping, layers: [{ ...grouping.layers[0], look: { ...grouping.layers[0].look, speed: 2 } }] } };
  assert.deepEqual(await verifyCompOverlayRecording(result, look), { ok: false, reason: 'recording-stale' });
  const moved = [row('a', [10, 20, 30, 41]), strips[1]];
  assert.deepEqual(await verifyCompOverlayRecording(result, { ...input, strips: moved, compiledWiring: wired(moved) }), { ok: false, reason: 'recording-stale' });
  assert.deepEqual(await verifyCompOverlayRecording(result, { ...input, grouping: { ...grouping, id: 'g2' } }), { ok: false, reason: 'recording-other-comp' });
  // A hidden overlay does nothing, so hiding one changes what is recorded.
  const hidden = { ...input, grouping: { ...grouping, overlays: [{ ...red, hidden: true }] } };
  assert.deepEqual(await verifyCompOverlayRecording(result, hidden), { ok: false, reason: 'recording-stale' });
});

test('a change of targets makes the recording out of date, and the bake honours them', async () => {
  const compiledWiring = wired(strips);
  const everywhere = { ...red, picture: { ...red.picture, frame: { x: 100, y: 50, halfWidth: 120, halfHeight: 10 } } };
  const on = targets => ({ ...grouping, overlays: [normalizeOverlay({ ...everywhere, targets })] });
  const all = await hashCompOverlaySource({ grouping: on(undefined), strips, compiledWiring });
  const onB = await hashCompOverlaySource({ grouping: on(['strip:b']), strips, compiledWiring });
  assert.notEqual(all, onB);
  const result = await recordCompOverlay({ grouping: on(['strip:b']), strips, compiledWiring, renderBase, seconds: 1, fps: 1 });
  assert.equal((await verifyCompOverlayRecording(result, { grouping: on(['strip:b']), strips, compiledWiring })).ok, true);
  assert.equal((await verifyCompOverlayRecording(result, { grouping: on(['strip:a']), strips, compiledWiring })).reason, 'recording-stale');
  const frame = compOverlayLogicalFrame(renderBase(10), { grouping: on(['strip:b']), strips, t: 10 });
  assert.deepEqual(frame.slice(0, 4).map(led => [led.r, led.b]), Array(4).fill([0, 100]), 'strip a keeps its pattern');
  assert.ok(frame.slice(4).every(led => led.r > 0 && led.b === 0), 'strip b takes the picture');
});
