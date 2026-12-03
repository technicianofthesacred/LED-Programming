import assert from 'node:assert/strict';
import test from 'node:test';

import { buildShapeMap, parseShapeMap, SHAPE_MAP_HEADER_BYTES } from './cardShapeMap.js';
import { renderPixelFrame } from './frameEngine.js';
import { normalizeProjectRenderStrips } from './renderGeometry.js';
import { compileWiring, pixelsInPlaybackOrder } from './wiringCompiler.js';
import { makeDefaultWiring } from './wiringModel.js';
import { compile } from './patterns.js';

const strip = (id, count, x0, y0, dx = 10, dy = 0, extra = {}) => ({
  id, name: id,
  pixels: Array.from({ length: count }, (_, i) => ({ x: x0 + i * dx, y: y0 + i * dy })),
  ...extra,
});

function fixture(strips, edit) {
  const wiring = makeDefaultWiring(strips);
  if (edit) edit(wiring);
  const compiledWiring = compileWiring({ wiring, strips });
  assert.equal(compiledWiring.ok, true, JSON.stringify(compiledWiring.errors));
  return { strips, compiledWiring };
}

const near = (value, expected) => assert.ok(Math.abs(value - expected) <= 1 / 65535 + 1e-12, `${value} vs ${expected}`);

test('header, count and sha256 follow the LWPOS1 layout', async () => {
  const { strips, compiledWiring } = fixture([strip('a', 5, 0, 0)]);
  const map = await buildShapeMap({ strips, compiledWiring });
  assert.equal(map.count, 5);
  assert.equal(map.inactive, 0);
  assert.equal(map.bytes.length, SHAPE_MAP_HEADER_BYTES + 5 * 4);
  assert.deepEqual([...map.bytes.slice(0, 6)], [0x4c, 0x57, 0x50, 0x4f, 0x53, 0x01]);
  assert.deepEqual([...map.bytes.slice(6, 10)], [5, 0, 0, 0], 'u16 count then u16 flags, little-endian');
  assert.ok(map.bytes.slice(10, 32).every(byte => byte === 0), '22 reserved bytes are zero');
  assert.match(map.sha256, /^[0-9a-f]{64}$/);
});

test('round trip: a horizontal strip spans x 0..1 at y 0, in wire order', async () => {
  const { strips, compiledWiring } = fixture([strip('a', 5, 0, 0)]);
  const parsed = parseShapeMap((await buildShapeMap({ strips, compiledWiring })).bytes);
  assert.equal(parsed.count, 5);
  assert.equal(parsed.flags, 0);
  parsed.points.forEach((point, i) => { near(point.x, i / 4); near(point.y, 0); assert.equal(point.inactive, false); });
});

test('active values never use the reserved 65535 and the maximum is 65534 or less', async () => {
  const { strips, compiledWiring } = fixture([strip('a', 3, 0, 0, 10, 10)]);
  const { bytes } = await buildShapeMap({ strips, compiledWiring });
  const view = new DataView(bytes.buffer);
  assert.equal(view.getUint16(SHAPE_MAP_HEADER_BYTES + 8, true), 65534);
  assert.equal(view.getUint16(SHAPE_MAP_HEADER_BYTES + 10, true), 65534);
});

test('a reversed run is in physical order: the table is the playback order', async () => {
  const { strips, compiledWiring } = fixture([strip('a', 4, 0, 0)], wiring => { wiring.runs[0].physicalDirection = 'source-reverse'; });
  const physical = pixelsInPlaybackOrder(compiledWiring);
  assert.notDeepEqual(physical.map(p => p.sourceLed), compiledWiring.pixels.map(p => p.sourceLed), 'fixture really reverses');
  const parsed = parseShapeMap((await buildShapeMap({ strips, compiledWiring })).bytes);
  parsed.points.forEach((point, j) => near(point.x, physical[j].sourceLed / 3));
  near(parsed.points[0].x, 1);
  near(parsed.points[3].x, 0);
});

test('a strip with patternX (flipped path) uses the pattern coordinate, as the preview does', async () => {
  const { strips, compiledWiring } = fixture([strip('a', 4, 0, 0, 10, 0, { pathPlaybackFlipped: true })]);
  const render = normalizeProjectRenderStrips(strips);
  assert.ok(render[0].pts.some(pt => pt.patternX !== undefined && pt.patternX !== pt.x), 'fixture carries patternX');
  const parsed = parseShapeMap((await buildShapeMap({ strips, compiledWiring })).bytes);
  const order = pixelsInPlaybackOrder(compiledWiring);
  parsed.points.forEach((point, j) => near(point.x, render[0].pts[order[j].sourceLed].patternX / 30));
});

test('pixels with no strip point are inactive and counted', async () => {
  const strips = [strip('a', 3, 0, 0)];
  const wiring = makeDefaultWiring(strips);
  wiring.runs.splice(0, 0, { id: 'gap', type: 'inactive', count: 2, source: null, verified: false });
  wiring.outputs[0].runIds = ['gap', ...wiring.outputs[0].runIds];
  const compiledWiring = compileWiring({ wiring, strips });
  assert.equal(compiledWiring.ok, true, JSON.stringify(compiledWiring.errors));
  const map = await buildShapeMap({ strips, compiledWiring });
  assert.equal(map.count, 5);
  assert.equal(map.inactive, 2);
  const parsed = parseShapeMap(map.bytes);
  assert.deepEqual(parsed.points.map(p => p.inactive), [true, true, false, false, false]);
  const view = new DataView(map.bytes.buffer);
  assert.equal(view.getUint16(SHAPE_MAP_HEADER_BYTES, true), 0xffff);
  assert.equal(view.getUint16(SHAPE_MAP_HEADER_BYTES + 2, true), 0xffff);
});

test('non-square bounds normalise exactly like renderPixelFrame', async () => {
  const strips = [strip('a', 6, 0, 0, 40, 0), strip('b', 5, 20, 30, 10, 14), strip('c', 4, 300, 80, -20, 5)];
  const { compiledWiring } = fixture(strips);
  const parsed = parseShapeMap((await buildShapeMap({ strips, compiledWiring })).bytes);
  const { fn, error } = compile('return {r: x * 255, g: y * 255, b: 0};');
  assert.equal(error, null);
  const frame = renderPixelFrame({ t: 0, strips: normalizeProjectRenderStrips(strips), activeFn: fn, patternId: 'x' });
  const order = pixelsInPlaybackOrder(compiledWiring);
  const logical = compiledWiring.pixels;
  assert.equal(frame.pixels.length, logical.length);
  order.forEach((pixel, j) => {
    const logicalIndex = logical.findIndex(p => p.stripId === pixel.stripId && p.sourceLed === pixel.sourceLed);
    const rendered = frame.pixels[logicalIndex];
    assert.ok(Math.abs(parsed.points[j].x * 255 - rendered.r) <= 1, `x of ${j}`);
    assert.ok(Math.abs(parsed.points[j].y * 255 - rendered.g) <= 1, `y of ${j}`);
  });
  assert.ok(parsed.points.some(p => p.y > 0.05) && parsed.points.every(p => p.x <= 1 && p.y <= 1));
});

test('the same layout always gives the same bytes and hash; a different one does not', async () => {
  const a = fixture([strip('a', 5, 0, 0)]);
  const first = await buildShapeMap(a);
  const second = await buildShapeMap(a);
  assert.deepEqual(first.bytes, second.bytes);
  assert.equal(first.sha256, second.sha256);
  const b = fixture([strip('a', 5, 0, 0, 10, 3)]);
  assert.notEqual((await buildShapeMap(b)).sha256, first.sha256);
});

test('parseShapeMap rejects a damaged table', () => {
  assert.throws(() => parseShapeMap(new Uint8Array(10)), /Not a position table/);
  const bytes = new Uint8Array(SHAPE_MAP_HEADER_BYTES + 3);
  bytes.set([0x4c, 0x57, 0x50, 0x4f, 0x53, 0x01, 1, 0]);
  assert.throws(() => parseShapeMap(bytes), /size/);
});
