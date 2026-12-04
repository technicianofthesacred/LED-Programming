import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_OVERLAYS, addOverlay, copyOverlays, hasVisibleOverlays, mixOverlays, moveOverlay, normalizeOverlay, normalizeOverlays,
  removeOverlay, setOverlayHidden, soloOverlay, updateOverlay, setOverlayTargets, addOverlayTarget, overlayStripIds, overlaysOnRef,
} from './overlays.js';
import {
  addBlankGrouping, addGrouping, groupingsAreEmpty, groupingsForProject, normalizeGroupings, remapGroupingsStripIds, resolveGrouping,
  removeLayer, renameLayer, moveNodes, insertStripAfter, findLayer,
} from './groupings.js';
import { normalizePlacedLook, placedLookSample } from './placedLook.js';

// Two strips of four LEDs on a line, x = 0..30 and x = 100..130.
const strip = (id, x0) => ({ id, pixelCount: 4, pixels: [0, 10, 20, 30].map(dx => ({ x: x0 + dx, y: 0 })) });
const STRIPS = [strip('a', 0), strip('b', 100)];
const base = colour => new Map(STRIPS.map(s => [s.id, { id: s.id, leds: s.pixels.map(() => ({ ...colour })), avgR: colour.r, avgG: colour.g, avgB: colour.b }]));
// A still sweep over strip a only, wide enough that its band covers every LED.
const pictureOverA = (extra = {}) => normalizePlacedLook({
  mode: 'sweep', speed: 0, width: 0.9, softness: 0, repeat: 1, colours: [[200, 0, 0], [200, 0, 0]],
  frame: { x: 15, y: 0, halfWidth: 20, halfHeight: 10, turn: 0 }, ...extra,
});
const record = () => normalizeGroupings({ groupings: [{ id: 'g1', name: 'Whole tree', layers: [{ id: 'l1', name: 'All', children: [{ stripId: 'a' }, { stripId: 'b' }] }] }] }, STRIPS);

test('an overlay is clamped and filled in; bad blends and amounts fall back', () => {
  const overlay = normalizeOverlay({ id: 'o1', picture: { mode: 'sweep' }, amount: 7, blend: 'multiply', hidden: 'yes' });
  assert.equal(overlay.amount, 1);
  assert.equal(overlay.blend, 'cover');
  assert.equal(overlay.hidden, false);
  assert.equal(overlay.name, 'Sweep');
  assert.equal(overlay.picture.kind, 'placed');
  assert.equal(normalizeOverlay({ picture: {} }), null);
  assert.equal(normalizeOverlay({ id: 'o2', amount: -1 }).amount, 0);
});

test('at most four overlays are kept and ids are unique across the record', () => {
  const taken = new Set(['o1']);
  const list = normalizeOverlays([{ id: 'o1' }, { id: 'o2' }, { id: 'o2' }, { id: 'o3' }, { id: 'o4' }, { id: 'o5' }, { id: 'o6' }], taken);
  assert.deepEqual(list.map(item => item.id), ['o2', 'o3', 'o4', 'o5']);
  assert.equal(list.length, MAX_OVERLAYS);
});

test('a project with no overlays reads and saves exactly as before: no overlays key is written', () => {
  const raw = { version: 3, activeId: 'g1', swatches: {}, groupings: [{ id: 'g1', name: 'Whole tree', seeded: false, layers: [], stripLooks: { a: { swatchId: 'fire' } } }] };
  const state = normalizeGroupings(raw, STRIPS);
  assert.equal('overlays' in state.groupings[0], false);
  assert.equal(JSON.stringify(groupingsForProject(raw, STRIPS)), JSON.stringify(normalizeGroupings(raw, STRIPS)));
  assert.equal(JSON.stringify(state), JSON.stringify(raw));
  // A blank record stays empty, so it is still not stored at all.
  assert.equal(groupingsForProject({ groupings: [{ id: 'g1', layers: [] }] }, STRIPS), undefined);
});

test('add, update, hide, solo, move and remove are pure and hand back the same state when refused', () => {
  let state = record();
  const before = JSON.stringify(state);
  const first = addOverlay(state, 'g1', { picture: pictureOverA() }, { palette: 'ember' });
  assert.equal(JSON.stringify(state), before);
  assert.equal(first.overlayId, 'o1');
  state = first.state;
  assert.equal(state.groupings[0].overlays[0].name, 'Ember sweep');
  const second = addOverlay(state, 'g1', { picture: pictureOverA({ mode: 'rings' }), blend: 'shape' });
  state = second.state;
  assert.deepEqual(state.groupings[0].overlays.map(item => item.id), ['o2', 'o1'], 'a new overlay goes on top');
  assert.equal(addOverlay(state, 'nope', {}).state, state);

  state = updateOverlay(state, 'g1', 'o1', { amount: 0.5, blend: 'add', name: '  ' });
  const o1 = state.groupings[0].overlays.find(item => item.id === 'o1');
  assert.deepEqual([o1.amount, o1.blend, o1.name], [0.5, 'add', 'Ember sweep']);
  assert.equal(updateOverlay(state, 'g1', 'o1', { amount: 0.5 }), state, 'no change is the same state');
  assert.equal(updateOverlay(state, 'g1', 'missing', { amount: 0 }), state);

  state = setOverlayHidden(state, 'g1', 'o2', true);
  assert.equal(state.groupings[0].overlays[0].hidden, true);
  state = soloOverlay(state, 'g1', 'o2');
  assert.deepEqual(state.groupings[0].overlays.map(item => item.hidden), [false, true]);
  state = soloOverlay(state, 'g1', 'o2');
  assert.deepEqual(state.groupings[0].overlays.map(item => item.hidden), [false, false], 'solo again shows them all');

  state = moveOverlay(state, 'g1', 'o2', 1);
  assert.deepEqual(state.groupings[0].overlays.map(item => item.id), ['o1', 'o2']);
  assert.equal(moveOverlay(state, 'g1', 'o2', 1), state);

  state = removeOverlay(state, 'g1', 'o1');
  state = removeOverlay(state, 'g1', 'o2');
  assert.equal('overlays' in state.groupings[0], false, 'the last one removed takes the key with it');
});

test('a grouping holds at most four overlays', () => {
  let state = record();
  for (let n = 0; n < MAX_OVERLAYS; n += 1) state = addOverlay(state, 'g1', { picture: pictureOverA() }).state;
  const refused = addOverlay(state, 'g1', { picture: pictureOverA() });
  assert.equal(refused.state, state);
  assert.equal(refused.overlayId, null);
});

test('overlays survive normalize, resolve, Save a copy (fresh ids) and a strip id remap', () => {
  let state = addOverlay(record(), 'g1', { picture: pictureOverA(), blend: 'shape', amount: 0.4 }).state;
  const again = normalizeGroupings(JSON.parse(JSON.stringify(state)), STRIPS);
  assert.deepEqual(again.groupings[0].overlays, state.groupings[0].overlays);
  assert.deepEqual(resolveGrouping(state, state.groupings[0]).overlays, state.groupings[0].overlays);
  assert.equal(groupingsAreEmpty(normalizeGroupings({ groupings: [{ id: 'g1', overlays: [{ id: 'o1' }] }] })), false);

  state = addGrouping(state, 'Copy');
  const copy = state.groupings[1];
  assert.equal(copy.overlays.length, 1);
  assert.notEqual(copy.overlays[0].id, state.groupings[0].overlays[0].id);
  assert.equal(copy.overlays[0].blend, 'shape');
  assert.equal(new Set(state.groupings.flatMap(g => g.overlays.map(o => o.id))).size, 2);
  assert.equal('overlays' in addBlankGrouping(state).groupings[2], false);

  const remapped = remapGroupingsStripIds(state, new Map([['a', 'strip-9']]));
  assert.deepEqual(remapped.groupings[0].overlays, state.groupings[0].overlays);
  assert.equal(hasVisibleOverlays(state.groupings[0]), true);
});

test('cover: inside the frame the picture wins, outside the pattern keeps playing', () => {
  const out = mixOverlays({ baseByStrip: base({ r: 0, g: 0, b: 90 }), overlays: [normalizeOverlay({ id: 'o1', picture: pictureOverA() })], strips: STRIPS });
  const inside = placedLookSample(pictureOverA(), { x: 10, y: 0 }, 0);
  assert.deepEqual(out.get('a').leds.map(led => [led.r, led.g, led.b])[1], inside.rgb);
  assert.deepEqual(out.get('b').leds.map(led => led.b), [90, 90, 90, 90], 'strip b is outside the frame');
});

test('cover at half amount mixes; the picture\'s dark gaps cover with black', () => {
  const gaps = pictureOverA({ width: 0.05, softness: 0 }); // a narrow band: most of the frame is a dark gap
  const out = mixOverlays({ baseByStrip: base({ r: 100, g: 100, b: 100 }), overlays: [normalizeOverlay({ id: 'o1', picture: gaps, amount: 0.5 })], strips: STRIPS });
  const dark = out.get('a').leds.find((led, index) => !placedLookSample(gaps, STRIPS[0].pixels[index], 0).level);
  assert.deepEqual([dark.r, dark.g, dark.b], [50, 50, 50]);
});

test('add light: black changes nothing, colour adds and stops at 255', () => {
  const black = pictureOverA({ colours: [[0, 0, 0], [0, 0, 0]] });
  const none = mixOverlays({ baseByStrip: base({ r: 10, g: 20, b: 30 }), overlays: [normalizeOverlay({ id: 'o1', picture: black, blend: 'add' })], strips: STRIPS });
  assert.deepEqual(none.get('a').leds.map(led => [led.r, led.g, led.b]), Array(4).fill([10, 20, 30]));
  const red = mixOverlays({ baseByStrip: base({ r: 100, g: 20, b: 30 }), overlays: [normalizeOverlay({ id: 'o1', picture: pictureOverA(), blend: 'add' })], strips: STRIPS });
  const sample = placedLookSample(pictureOverA(), STRIPS[0].pixels[1], 0);
  assert.equal(red.get('a').leds[1].r, Math.min(255, 100 + sample.rgb[0]));
  assert.equal(red.get('a').leds[1].g, 20);
});

test('shape: the pattern keeps its colours and the picture sets the brightness', () => {
  const picture = pictureOverA({ width: 0.4, softness: 1 });
  const out = mixOverlays({ baseByStrip: base({ r: 200, g: 100, b: 50 }), overlays: [normalizeOverlay({ id: 'o1', picture, blend: 'shape' })], strips: STRIPS });
  STRIPS[0].pixels.forEach((point, index) => {
    const level = placedLookSample(picture, point, 0).level;
    const led = out.get('a').leds[index];
    assert.deepEqual([led.r, led.g, led.b], [200, 100, 50].map(value => Math.round(value * level)));
  });
  assert.deepEqual(out.get('b').leds.map(led => led.r), [200, 200, 200, 200]);
});

test('the list is top first: the top overlay is applied last and wins; hidden overlays do nothing', () => {
  const green = pictureOverA({ colours: [[0, 200, 0], [0, 200, 0]] });
  const top = normalizeOverlay({ id: 'top', picture: green });
  const bottom = normalizeOverlay({ id: 'bottom', picture: pictureOverA() });
  const mixed = mixOverlays({ baseByStrip: base({ r: 0, g: 0, b: 0 }), overlays: [top, bottom], strips: STRIPS });
  assert.ok(mixed.get('a').leds[1].g > 0 && mixed.get('a').leds[1].r === 0);
  const hiddenTop = mixOverlays({ baseByStrip: base({ r: 0, g: 0, b: 0 }), overlays: [{ ...top, hidden: true }, bottom], strips: STRIPS });
  assert.ok(hiddenTop.get('a').leds[1].r > 0 && hiddenTop.get('a').leds[1].g === 0);
});

test('mixing does not change its input and keeps strips that are not showing', () => {
  const input = base({ r: 1, g: 2, b: 3 });
  const snapshot = JSON.stringify([...input]);
  const out = mixOverlays({ baseByStrip: input, overlays: [normalizeOverlay({ id: 'o1', picture: pictureOverA() })], strips: [STRIPS[0]] });
  assert.equal(JSON.stringify([...input]), snapshot);
  assert.equal(out.get('b'), input.get('b'));
});

test('alike on sides: side 2 takes side 1\'s picture through the symmetry plan', () => {
  const symmetry = { fold: 2, orientation: 'same', sides: [{ id: 's1', stripIds: ['a'] }, { id: 's2', stripIds: ['b'] }] };
  const out = mixOverlays({ baseByStrip: base({ r: 0, g: 0, b: 0 }), overlays: [normalizeOverlay({ id: 'o1', picture: pictureOverA() })], strips: STRIPS, symmetry });
  assert.deepEqual(out.get('b').leds.map(led => led.r), out.get('a').leds.map(led => led.r));
  const own = mixOverlays({ baseByStrip: base({ r: 0, g: 0, b: 0 }), overlays: [normalizeOverlay({ id: 'o1', picture: pictureOverA({ alikeOnSides: false }) })], strips: STRIPS, symmetry });
  assert.deepEqual(own.get('b').leds.map(led => led.r), [0, 0, 0, 0]);
});

test('copyOverlays gives fresh ids that do not collide with the record', () => {
  const state = addOverlay(record(), 'g1', { picture: pictureOverA() }).state;
  const copies = copyOverlays(state, state.groupings[0].overlays);
  assert.equal(copies[0].id, 'o2');
});

// ---- targets

// Three strips: a and b inside a nested layer under "Wings", c on its own layer.
const STRIPS3 = [strip('a', 0), strip('b', 100), strip('c', 200)];
const base3 = colour => new Map(STRIPS3.map(s => [s.id, { id: s.id, leds: s.pixels.map(() => ({ ...colour })) }]));
const pictureEverywhere = normalizePlacedLook({
  mode: 'sweep', speed: 0, width: 0.9, softness: 0, repeat: 1, colours: [[200, 0, 0], [200, 0, 0]],
  frame: { x: 115, y: 0, halfWidth: 200, halfHeight: 10, turn: 0 },
});
const nested = () => normalizeGroupings({ groupings: [{ id: 'g1', name: 'Tree', layers: [
  { id: 'l1', name: 'Wings', children: [{ id: 'l2', name: 'Inner', children: [{ stripId: 'a' }, { stripId: 'b' }] }] },
  { id: 'l3', name: 'Tail', children: [{ stripId: 'c' }] },
] }] }, STRIPS3);
const g = state => state.groupings[0];

test('a targeted overlay changes only the LEDs inside its targets; a layer covers its nested layers', () => {
  const state = nested();
  const overlay = normalizeOverlay({ id: 'o1', picture: pictureEverywhere, targets: ['layer:l1'] });
  assert.deepEqual([...overlayStripIds(overlay, g(state))], ['a', 'b']);
  const mixed = mixOverlays({ baseByStrip: base3({ r: 0, g: 0, b: 90 }), overlays: [overlay], strips: STRIPS3, grouping: g(state) });
  assert.ok(mixed.get('a').leds.every(led => led.r > 0 && led.b === 0), 'inside the layer the picture covers');
  assert.ok(mixed.get('b').leds.every(led => led.r > 0));
  assert.deepEqual(mixed.get('c').leds, Array(4).fill({ r: 0, g: 0, b: 90 }), 'the other layer keeps its pattern');
  const onStrip = normalizeOverlay({ id: 'o2', picture: pictureEverywhere, targets: ['strip:c', 'strip:c', 'nonsense'] });
  assert.deepEqual(onStrip.targets, ['strip:c']);
  const only = mixOverlays({ baseByStrip: base3({ r: 0, g: 0, b: 90 }), overlays: [onStrip], strips: STRIPS3, grouping: g(state) });
  assert.deepEqual(only.get('a').leds, Array(4).fill({ r: 0, g: 0, b: 90 }));
  assert.ok(only.get('c').leds.every(led => led.r > 0));
});

test('no targets is everything, and such a record saves byte for byte as before', () => {
  const raw = { version: 3, activeId: 'g1', swatches: {}, groupings: [{ id: 'g1', name: 'Tree', seeded: false, stripLooks: {},
    layers: [{ id: 'l1', name: 'All', mirrorOf: null, look: null, children: [{ stripId: 'a' }] }],
    overlays: [{ id: 'o1', name: 'Sweep', picture: pictureEverywhere, amount: 1, blend: 'cover', hidden: false }] }] };
  const once = JSON.stringify(groupingsForProject(raw, STRIPS3));
  assert.equal(JSON.stringify(groupingsForProject(JSON.parse(once), STRIPS3)), once);
  assert.ok(!once.includes('targets'), 'no targets key is written');
  const cleared = setOverlayTargets(normalizeGroupings(raw, STRIPS3), 'g1', 'o1', []);
  assert.ok(!JSON.stringify(cleared).includes('targets'));
});

test('targets are set, added to, and listed under each targeted row', () => {
  let state = nested();
  state = addOverlay(state, 'g1', { picture: pictureEverywhere }).state;
  state = setOverlayTargets(state, 'g1', 'o1', ['layer:l3']);
  assert.deepEqual(g(state).overlays[0].targets, ['layer:l3']);
  state = addOverlayTarget(state, 'g1', 'o1', 'layer:l2');
  assert.deepEqual(g(state).overlays[0].targets, ['layer:l3', 'layer:l2']);
  assert.deepEqual(overlaysOnRef(g(state), 'layer:l2').map(item => item.id), ['o1']);
  assert.deepEqual(overlaysOnRef(g(state), 'layer:l1'), []);
  state = setOverlayTargets(state, 'g1', 'o1', []);
  assert.equal(g(state).overlays[0].targets, undefined, 'back to everything');
});

test('targets survive rename, moves, Save a copy (the copy\'s layers) and a strip id remap; a split strip keeps it on both halves', () => {
  let state = nested();
  state = addOverlay(state, 'g1', { picture: pictureEverywhere, targets: ['layer:l2', 'strip:c'] }).state;
  state = renameLayer(state, 'g1', 'l2', 'Inner wings');
  state = moveNodes(state, 'g1', ['layer:l2'], { parentId: 'l3' });
  state = normalizeGroupings(state, STRIPS3);
  assert.deepEqual(g(state).overlays[0].targets, ['layer:l2', 'strip:c']);
  assert.deepEqual([...overlayStripIds(g(state).overlays[0], g(state))].sort(), ['a', 'b', 'c']);

  const copied = normalizeGroupings(addGrouping(state, 'Copy'), STRIPS3);
  const copy = copied.groupings[1];
  const [target] = copy.overlays[0].targets;
  assert.notEqual(target, 'layer:l2', 'the copy targets its own layer');
  assert.equal(findLayer(copy, target.slice(6)).name, 'Inner wings');
  assert.deepEqual(copied.groupings[0].overlays[0].targets, ['layer:l2', 'strip:c'], 'the original is untouched');

  const renumbered = normalizeGroupings(remapGroupingsStripIds(state, new Map([['c', 'z']])), [strip('a', 0), strip('b', 100), strip('z', 200)]);
  assert.deepEqual(g(renumbered).overlays[0].targets, ['layer:l2', 'strip:z']);

  const split = insertStripAfter(state, 'c', 'c2');
  assert.deepEqual(g(split).overlays[0].targets, ['layer:l2', 'strip:c', 'strip:c2']);
});

test('deleting a target removes the ref; deleting the last one removes the overlay', () => {
  let state = nested();
  state = addOverlay(state, 'g1', { picture: pictureEverywhere, targets: ['layer:l3', 'layer:l2'] }).state;
  state = addOverlay(state, 'g1', { picture: pictureEverywhere }).state; // o2, everything
  state = normalizeGroupings(removeLayer(state, 'g1', 'l3'), STRIPS3);
  assert.deepEqual(g(state).overlays.find(item => item.id === 'o1').targets, ['layer:l2']);
  state = normalizeGroupings(removeLayer(state, 'g1', 'l1'), STRIPS3); // l2 sits inside l1
  assert.deepEqual(g(state).overlays.map(item => item.id), ['o2'], 'the targeted overlay went with its last layer; the other stays');
  // A deleted strip works the same way.
  let byStrip = addOverlay(nested(), 'g1', { picture: pictureEverywhere, targets: ['strip:c'] }).state;
  byStrip = normalizeGroupings(byStrip, [strip('a', 0), strip('b', 100)]);
  assert.equal(g(byStrip).overlays, undefined);
});

test('a targeted overlay below the top of the list mixes on its own strips only (and does not throw)', () => {
  // mixOverlays once passed the list position to the target check, which threw for
  // a targeted overlay at position 2 or lower.
  const grouping = record().groupings[0];
  const plain = { id: 'o1', picture: pictureOverA({ colours: [[0, 0, 200], [0, 0, 200]] }), amount: 1, blend: 'add' };
  const targeted = { id: 'o2', picture: pictureOverA(), amount: 1, targets: ['strip:b'] };
  const below = { id: 'o3', picture: pictureOverA(), amount: 1, targets: ['strip:a'] };
  const mixed = mixOverlays({ baseByStrip: base({ r: 0, g: 9, b: 0 }), overlays: [plain, targeted, below], strips: STRIPS, t: 0, grouping });
  // o3 (bottom, on a) covers a with red, then o1 adds blue on top; o2 is on b, where the frame is not.
  assert.deepEqual(mixed.get('a').leds.map(led => [led.r, led.g, led.b]), Array(4).fill([200, 0, 200]));
  assert.deepEqual(mixed.get('b').leds.map(led => [led.r, led.g, led.b]), Array(4).fill([0, 9, 0]));
  const gone = mixOverlays({ baseByStrip: base({ r: 0, g: 9, b: 0 }), overlays: [plain, { ...below, targets: ['strip:b'] }], strips: STRIPS, t: 0, grouping });
  assert.deepEqual(gone.get('a').leds.map(led => [led.r, led.g, led.b]), Array(4).fill([0, 9, 200]));
});
