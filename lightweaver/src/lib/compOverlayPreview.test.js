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
