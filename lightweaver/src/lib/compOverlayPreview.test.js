import test from 'node:test';
import assert from 'node:assert/strict';
import { compOverlayStops } from './compOverlayPreview.js';
import { normalizeOverlay } from './overlays.js';

const segment = (id, x0) => ({ id, palette: ['#0000ff', '#0000ff'], pixels: Array.from({ length: 5 }, (_, i) => ({ x: x0 + i * 10, y: 0 })) });
const red = normalizeOverlay({
  id: 'o1',
  picture: { mode: 'sweep', speed: 0, width: 0.9, softness: 0, repeat: 1, colours: [[255, 0, 0], [255, 0, 0]], frame: { x: 20, y: 0, halfWidth: 30, halfHeight: 10 } },
});

test('no overlay showing: null, so the plain palettes are drawn', () => {
  assert.equal(compOverlayStops([segment('a', 0)], { id: 'g1', layers: [] }), null);
  assert.equal(compOverlayStops([segment('a', 0)], { id: 'g1', overlays: [{ ...red, hidden: true }] }), null);
});

test('the drawing mixes the picture in where its frame covers and keeps the palette elsewhere', () => {
  const stops = compOverlayStops([segment('a', 0), segment('b', 200)], { id: 'g1', overlays: [red] });
  assert.equal(stops.get('a').length, 5);
  assert.ok(stops.get('a').some(stop => stop.startsWith('#ff') || /^#[0-9a-f]{2}0000$/.test(stop)));
  assert.deepEqual(stops.get('b'), Array(5).fill('#0000ff'));
});

test('a targeted overlay colours only its layer\'s points in the drawing', () => {
  const withStrip = (seg, stripId) => ({ ...seg, pixels: seg.pixels.map(point => ({ ...point, stripId })) });
  const wide = normalizeOverlay({ ...red, picture: { ...red.picture, frame: { x: 100, y: 0, halfWidth: 200, halfHeight: 10 } }, targets: ['layer:l2'] });
  const grouping = { id: 'g1', overlays: [wide], layers: [
    { id: 'l1', name: 'A', children: [{ stripId: 'sa' }] }, { id: 'l2', name: 'B', children: [{ stripId: 'sb' }] },
  ] };
  const stops = compOverlayStops([withStrip(segment('a', 0), 'sa'), withStrip(segment('b', 150), 'sb')], grouping);
  assert.deepEqual(stops.get('a'), Array(5).fill('#0000ff'), 'the other layer keeps its palette');
  assert.ok(stops.get('b').every(stop => stop !== '#0000ff'));
});
