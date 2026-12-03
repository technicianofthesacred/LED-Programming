// A flipped strip inside a Layout layer plays reversed in the Patterns,
// Playlist and Layout previews exactly as the card plays it: the card renders
// the layer's line in logical order, then copies each reversed run onto its
// LEDs back to front. Reported 2026-12-03: flips showed on the canvas but the
// layered preview kept every x/y pattern (plasma, aurora...) unflipped.
import assert from 'node:assert/strict';
import test from 'node:test';
import { applyPatternPreviewSegmentLooks, buildPatternPreviewSegments } from './patternPiecePreview.js';
import { compilePattern, renderPixelFrame } from './frameEngine.js';
import { normalizeProjectRenderStrips } from './renderGeometry.js';
import { createDefaultPatchBoard } from './patchBoard.js';
import { compileWiring, playbackSlotsInStripFrame } from './wiringCompiler.js';
import { applyGroupingToPreviewSegments } from './groupingPreview.js';
import { activeGrouping, addLayer, normalizeGroupings, setLayerMirror } from './groupings.js';
import { mapLayoutPatternFrame } from '../components/layout/hooks/layoutFrameMapping.js';

const counts = [6, 5, 7, 5];
const strips = counts.map((pixelCount, index) => ({
  id: `s${index + 1}`, name: `S${index + 1}`, pixelCount,
  pixels: Array.from({ length: pixelCount }, (_, led) => ({ x: index * 9 + led * 1.5, y: (led * 7 + index * 3) % 11 })),
}));
const targets = strips.map(strip => ({ kind: 'section', id: strip.id, look: { patternId: 'plasma' } }));
const hex = ({ r, g, b }) => [r, g, b].map(v => Math.round(v).toString(16).padStart(2, '0')).join('');

function scene(flipped, { mirror = false } = {}) {
  const runs = strips.map(strip => ({
    id: `run-${strip.id}`, type: 'strip', source: { stripId: strip.id, from: 0, to: strip.pixelCount - 1 },
    physicalDirection: flipped.includes(strip.id) ? 'source-reverse' : 'source-forward', verified: true,
  }));
  const wiring = { version: 1, locked: true, verified: true, runs, outputs: [{ id: 'main', pin: 16, runIds: runs.map(run => run.id) }] };
  const compiledWiring = compileWiring({ strips, wiring });
  assert.equal(compiledWiring.ok, true);
  let groupings = normalizeGroupings(null, strips);
  const gid = activeGrouping(groupings).id;
  const left = addLayer(groupings, gid, { name: 'Left', refs: ['strip:s1', 'strip:s2'] });
  groupings = left.state;
  if (mirror) {
    const right = addLayer(groupings, gid, { name: 'Right', refs: ['strip:s3', 'strip:s4'] });
    groupings = setLayerMirror(right.state, gid, right.layerId, left.layerId);
  }
  const base = buildPatternPreviewSegments({ strips, compiledWiring, targets, previewPlaybackDirection: true, patchBoard: createDefaultPatchBoard(strips) });
  const segments = applyGroupingToPreviewSegments(base, activeGrouping(groupings));
  return { compiledWiring, segments };
}

function render(segments, t) {
  return renderPixelFrame({
    t, patternId: 'plasma', activeFn: compilePattern('plasma'),
    strips: normalizeProjectRenderStrips(segments.map(segment => ({ ...segment, patternId: 'plasma' }))),
  });
}

// What each strip shows, LED by LED in drawn order, in the Layout canvas.
function layoutColours({ segments }, t) {
  const frame = render(segments, t);
  const byStrip = mapLayoutPatternFrame(frame, { strips, renderSegments: segments, previewTime: t, mirrorSides: false, hidden: {} });
  return Object.fromEntries(strips.map(strip => [strip.id, Array.from(byStrip.get(strip.id).leds, led => (led ? hex(led) : null))]));
}

test('a flipped strip in a layer reverses an x/y pattern in the Layout preview, and nothing else moves', () => {
  for (const t of [0.4, 1.7]) {
    const before = layoutColours(scene([]), t);
    const after = layoutColours(scene(['s2']), t);
    assert.notDeepEqual(before.s2, [...before.s2].reverse(), 'the pattern varies along the strip');
    assert.deepEqual(after.s2, [...before.s2].reverse());
    for (const id of ['s1', 's3', 's4']) assert.deepEqual(after[id], before[id]);
  }
});

test('the Patterns and Playlist preview frame is the card frame: logical render, then each reversed run copied back to front', () => {
  const t = 1.1;
  const flipped = scene(['s2']);
  const preview = render(flipped.segments, t);
  const painted = applyPatternPreviewSegmentLooks(preview.pixels.map(pixel => ({ ...pixel })), flipped.segments, t * 1000);
  // The card: the same line rendered in logical order, unflipped...
  const logical = render(scene([]).segments, t).pixels;
  const keyOf = (segments) => segments.flatMap(segment => segment.pixels.map(pixel => `${pixel.stripId}:${pixel.sourceLed}`));
  const logicalAt = new Map(keyOf(scene([]).segments).map((key, index) => [key, hex(logical[index])]));
  // ...then copied onto the LEDs through the wiring's physical order.
  const starts = new Map(); let start = 0;
  for (const strip of strips) { starts.set(strip.id, start); start += strip.pixelCount; }
  const stripFrame = strips.flatMap(strip => strip.pixels.map((_, led) => logicalAt.get(`${strip.id}:${led}`)));
  const card = playbackSlotsInStripFrame(flipped.compiledWiring, strips).map(slot => stripFrame[slot]);
  const shownAt = new Map(keyOf(flipped.segments).map((key, index) => [key, hex(painted[index])]));
  const studio = strips.flatMap(strip => strip.pixels.map((_, led) => shownAt.get(`${strip.id}:${led}`)));
  assert.deepEqual(studio, card);
});

test('a mirror copies its source before the flips, then its own flipped strip reverses on its LEDs', () => {
  const t = 0.9;
  const plain = layoutColours(scene([], { mirror: true }), t);
  const sourceFlipped = layoutColours(scene(['s1'], { mirror: true }), t);
  const copyFlipped = layoutColours(scene(['s3'], { mirror: true }), t);
  // Flipping the source moves only the source: the copy still mirrors its logical line.
  assert.deepEqual(sourceFlipped.s1, [...plain.s1].reverse());
  assert.deepEqual(sourceFlipped.s3, plain.s3);
  // Flipping a strip of the copy reverses just that strip.
  assert.deepEqual(copyFlipped.s3, [...plain.s3].reverse());
  assert.deepEqual(copyFlipped.s1, plain.s1);
  assert.deepEqual(copyFlipped.s4, plain.s4);
});
