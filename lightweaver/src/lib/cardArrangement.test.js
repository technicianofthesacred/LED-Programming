// Layout arrangements on the card: the zones Studio sends must play what the
// Layout preview plays (docs/layout-layers-design.md, "How it plays on the
// card"). The firmware half is firmware/lightweaver-controller/tests/zone-symmetry.*.
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildCardRuntimePackageFromProject } from './cardRuntimeProject.js';
import { assertCardSymmetrySupport } from './cardPushClient.js';
import { arrangementCardFit, arrangementCardZones, arrangementPlays, cardArrangementOf, cardHueShift, CardArrangementError } from './cardArrangement.js';
import { normalizeCardProjectEvidence } from './cardIdentity.js';
import { runtimeConfigUsesArrangementLines } from './cardRuntimeContract.js';
import { addGrouping, addBlankGrouping, selectGrouping, addLayer, normalizeGroupings, setLayerLook, setLayerMirror, setStripLook, mirrorSource, activeGrouping } from './groupings.js';
import { createDefaultPatchBoard } from './patchBoard.js';
import { compileWiring } from './wiringCompiler.js';
import { makeDefaultWiring } from './wiringModel.js';
import { compileGroupingMap, resolvedActiveGrouping } from './groupings.js';

const strip = (id, pixelCount) => ({
  id, name: `Strip ${id}`, pixelCount,
  pixels: Array.from({ length: pixelCount }, (_, index) => ({ x: index, y: 0 })),
});

function piece(counts, { secondOutput = [] } = {}) {
  const strips = Object.entries(counts).map(([id, count]) => strip(id, count));
  const wiring = makeDefaultWiring(strips);
  if (secondOutput.length) {
    const moved = new Set(secondOutput.map(id => `run-${id}`));
    wiring.outputs = [
      { ...wiring.outputs[0], runIds: wiring.outputs[0].runIds.filter(id => !moved.has(id)) },
      { id: 'out2', name: 'Output 2', pin: 18, runIds: [...moved] },
    ];
  }
  return { strips, wiring, patchBoard: createDefaultPatchBoard(strips) };
}

const gid = state => activeGrouping(state).id;
const layerId = (state, name) => {
  const find = layers => layers.flatMap(layer => [layer, ...find(layer.children.filter(node => !node.stripId))]);
  return find(activeGrouping(state).layers).find(layer => layer.name === name).id;
};
const ref = id => `strip:${id}`;
const add = (state, options) => addLayer(state, gid(state), options).state;

function arrange(strips, build) {
  let state = normalizeGroupings(null, strips);
  state = build(state);
  return state;
}

function cardFor(p, groupings, extra = {}) {
  return buildCardRuntimePackageFromProject({ projectId: 'piece', strips: p.strips, wiring: p.wiring, patchBoard: p.patchBoard, groupings, ...extra });
}

// Which strip and LED each logical card pixel is, so a zone can be read back as strips.
function stripsOf(p, zone) {
  const compiled = compileWiring({ wiring: p.wiring, strips: p.strips });
  return zone.ranges.flatMap(range => Array.from({ length: range.count }, (_, k) => compiled.pixels[range.start + k].stripId));
}

test('a project with no arrangement installs exactly as before', () => {
  const p = piece({ a: 4, b: 3 });
  const before = cardFor(p, undefined).config;
  const empty = cardFor(p, normalizeGroupings(null, p.strips)).config;
  assert.deepEqual(empty, before);
  assert.equal(arrangementPlays(null), false);
  assert.equal(arrangementPlays(normalizeGroupings(null, p.strips)), false);
});

test('a layer is one continuous line through its strips, across outputs, in listed order', () => {
  const p = piece({ a: 4, b: 3, c: 5 }, { secondOutput: ['c'] });
  const compiled = compileWiring({ wiring: p.wiring, strips: p.strips });
  assert.equal(compiled.ok, true);
  const outputsOf = ids => new Set(ids.map(id => compiled.pixels.find(px => px.stripId === id).outputId));
  assert.equal(outputsOf(['a', 'c']).size, 2, 'the layer crosses GPIOs');
  const state = arrange(p.strips, s => add(s, { name: 'Canopy', refs: [ref('c'), ref('a')] }));
  const config = cardFor(p, state).config;
  const canopy = config.zones.find(zone => zone.label === 'Canopy');
  assert.ok(canopy, 'the layer is a card zone');
  assert.deepEqual(stripsOf(p, canopy), ['c', 'c', 'c', 'c', 'c', 'a', 'a', 'a', 'a'], 'listed order, c first');
  assert.equal(canopy.continuous, true, 'crosses outputs as one run');
  // The card's line is the preview's: the same strips, counts and order.
  const map = compileGroupingMap(resolvedActiveGrouping(state), p.strips);
  assert.deepEqual(map.players[0].runs, [{ stripId: 'c', count: 5 }, { stripId: 'a', count: 4 }]);
  // The strip in no layer plays on its own, as it did.
  const b = config.zones.find(zone => zone.id === 'b');
  assert.ok(b);
  assert.deepEqual(stripsOf(p, b), ['b', 'b', 'b']);
  // Every pixel belongs to exactly one drawing zone.
  const drawn = config.zones.filter(zone => !zone.sourceOnly && !zone.mirrorOf).flatMap(zone => stripsOf(p, zone));
  assert.equal(drawn.length, 12);
});

test("a layer's own look reaches the card; the startup look keeps it", () => {
  const p = piece({ a: 4, b: 3 });
  const state = arrange(p.strips, s => {
    let next = add(s, { name: 'Left', refs: [ref('a')] });
    next = add(next, { name: 'Right', refs: [ref('b')] });
    return setLayerLook(next, gid(next), layerId(next, 'Right'), { patternId: 'fire', speed: 2, brightness: 0.5, hueShift: 200 });
  });
  const config = cardFor(p, state).config;
  const right = config.zones.find(zone => zone.label === 'Right');
  assert.equal(right.brightness, 0.5);
  assert.equal(right.speed, 2);
  assert.equal(right.hueShift, cardHueShift(200));
  assert.equal(cardHueShift(200), -56);
  assert.notEqual(right.patternId, config.zones.find(zone => zone.label === 'Left').patternId);
  const startup = config.looks.find(look => look.id === config.startupPatternId);
  assert.equal(startup.mode, 'combo', 'a plain startup look would paint over the layer looks');
  assert.equal(startup.zones.find(zone => zone.id === right.id).brightness, 0.5);
});

test('a mirror of a one-part layer names that zone and stretches to its own length', () => {
  const p = piece({ a: 6, b: 4, c: 2 });
  const state = arrange(p.strips, s => {
    let next = add(s, { name: 'Left wing', refs: [ref('a')] });
    next = add(next, { name: 'Right wing', refs: [ref('b'), ref('c')] });
    return setLayerMirror(next, gid(next), layerId(next, 'Right wing'), layerId(next, 'Left wing'));
  });
  const config = cardFor(p, state).config;
  const left = config.zones.find(zone => zone.label === 'Left wing');
  const right = config.zones.find(zone => zone.label === 'Right wing');
  assert.equal(right.mirrorOf, left.id);
  assert.equal(right.mirrorFlip, false);
  assert.equal(runtimeConfigUsesArrangementLines(config), false, 'no source-only line, so any symmetry-capable card plays it');
  assert.deepEqual(stripsOf(p, right), ['b', 'b', 'b', 'b', 'c', 'c']);
  // The card stretches 6 onto 6 here; the rule is the preview's.
  assert.equal(mirrorSource(5, 6, 6), 5);
  // Mirrors come after every zone that draws.
  assert.ok(config.zones.indexOf(right) > config.zones.indexOf(left));
});

test('a reversed mirror reaches the card as mirrorFlip, on the zone and on every look', () => {
  const p = piece({ a: 6, b: 6 });
  const state = arrange(p.strips, s => {
    let next = add(s, { name: 'Left wing', refs: [ref('a')] });
    next = add(next, { name: 'Right wing', refs: [ref('b')] });
    return setLayerMirror(next, gid(next), layerId(next, 'Right wing'), layerId(next, 'Left wing'), { flip: true });
  });
  const config = cardFor(p, state).config;
  const right = config.zones.find(zone => zone.label === 'Right wing');
  assert.equal(right.mirrorFlip, true);
  for (const look of config.looks || []) {
    const entry = (look.zones || []).find(zone => zone.id === right.id);
    if (entry) assert.equal(entry.mirrorFlip, true, `look ${look.id} keeps the flip`);
  }
});

test('a mirror of a layer drawn in several parts reads a source-only line', () => {
  const p = piece({ a: 4, b: 3, c: 5, d: 7 });
  const state = arrange(p.strips, s => {
    let next = add(s, { name: 'Left', refs: [ref('a'), ref('b')] });
    next = add(next, { name: 'Tip', parentId: layerId(next, 'Left'), refs: [ref('b')] });
    next = setLayerLook(next, gid(next), layerId(next, 'Tip'), { patternId: 'fire', speed: 1, brightness: 1, hueShift: 0 });
    next = add(next, { name: 'Right', refs: [ref('c'), ref('d')] });
    return setLayerMirror(next, gid(next), layerId(next, 'Right'), layerId(next, 'Left'));
  });
  const config = cardFor(p, state).config;
  const right = config.zones.find(zone => zone.label === 'Right');
  const line = config.zones.find(zone => zone.id === right.mirrorOf);
  assert.equal(line.sourceOnly, true);
  assert.deepEqual(stripsOf(p, line), ['a', 'a', 'a', 'a', 'b', 'b', 'b'], 'the whole source line, listed order');
  assert.ok(config.zones.find(zone => zone.label === 'Tip'), 'the sublayer draws its own part');
  assert.equal(runtimeConfigUsesArrangementLines(config), true);
  // Every look that lists zones names the line too, so its mirror is valid.
  for (const look of config.looks.filter(entry => entry.zones?.length)) {
    assert.ok(look.zones.some(zone => zone.id === line.id));
    assert.equal(look.zones.find(zone => zone.id === right.id).mirrorOf, line.id);
  }

  const evidence = capabilities => normalizeCardProjectEvidence({
    app: 'Lightweaver', cardId: 'lw-aabbccddeeff', firmwareVersion: '1.2.15', buildId: 'build-1',
    projectRevision: 1, projectFingerprint: 'a'.repeat(16), capabilities,
  });
  const old = evidence({ symmetrySides: 1 });
  assert.throws(() => assertCardSymmetrySupport({ config }, old), error => error.reason === 'arrangement-unsupported');
  const current = evidence({ symmetrySides: 1, layerArrangements: 1 });
  assert.equal(assertCardSymmetrySupport({ config }, current), true);
});

test('a saved stack keeps the arrangement: own looks stay, other parts take their section, mirrors stay', () => {
  const p = piece({ a: 4, b: 3, c: 2 });
  const state = arrange(p.strips, s => {
    let next = add(s, { name: 'One', refs: [ref('a'), ref('b')] });
    next = add(next, { name: 'Two', refs: [ref('c')] });
    return setLayerMirror(next, gid(next), layerId(next, 'Two'), layerId(next, 'One'));
  });
  const compiled = compileWiring({ wiring: p.wiring, strips: p.strips });
  const sectionZones = compiled.zones.map(zone => ({ ...zone, patternId: 'aurora', brightness: 1, speed: 1, hueShift: 0 }));
  const arrangement = arrangementCardZones({ groupings: state, zones: sectionZones, compiled });
  const entries = sectionZones.map(zone => ({ id: zone.id, label: zone.id, patternId: zone.id === 'a' ? 'fire' : 'ocean', brightness: 0.4, speed: 1, hueShift: 0 }));
  const laid = arrangement.lookZones(entries);
  const one = laid.find(zone => zone.label === 'One');
  assert.equal(one.patternId, 'fire', 'a look-less layer plays the section of its first strip');
  assert.equal(laid.find(zone => zone.label === 'Two').mirrorOf, one.id);
  assert.deepEqual(laid.map(zone => zone.id), arrangement.zones.map(zone => zone.id), 'one entry per card zone, no stale section ids');
});

test('an arrangement too big for the card says so', () => {
  const counts = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`s${i}`, 2]));
  const p = piece(counts);
  // Four layers of two strips, each with a sublayer of its own look, and four
  // mirrors of them: 8 drawing parts, 4 mirrors and 4 source lines.
  const state = arrange(p.strips, s => {
    let next = s;
    for (let i = 0; i < 4; i++) {
      next = add(next, { name: `L${i}`, refs: [ref(`s${2 * i}`), ref(`s${2 * i + 1}`)] });
      next = add(next, { name: `T${i}`, parentId: layerId(next, `L${i}`), refs: [ref(`s${2 * i + 1}`)] });
      next = setLayerLook(next, gid(next), layerId(next, `T${i}`), { patternId: 'fire', speed: 1, brightness: 1, hueShift: 0 });
      next = add(next, { name: `M${i}`, refs: [ref(`s${8 + i}`)] });
      next = setLayerMirror(next, gid(next), layerId(next, `M${i}`), layerId(next, `L${i}`));
    }
    return next;
  });
  assert.throws(() => cardFor(p, state), error => error instanceof CardArrangementError && error.code === 'arrangement-zone-limit');
});

test('the card plays the arrangement of the first playlist entry when entries name one', () => {
  const p = piece({ a: 4, b: 4 });
  let state = arrange(p.strips, s => add(s, { name: 'Both', refs: [ref('a'), ref('b')] }));
  const first = gid(state);
  state = addBlankGrouping(state, 'Apart');
  const apart = gid(state);
  state = add(state, { name: 'Only A', refs: [ref('a')] });
  // Open in Layout: "Apart". No entry names an arrangement, so that is what plays.
  assert.equal(cardArrangementOf(state, [{ id: 'x', enabled: true }]).id, apart);
  // Entries name arrangements: the first enabled one wins, a disabled one is skipped.
  const playlist = [{ id: 'off', enabled: false, groupingId: apart }, { id: 'on', enabled: true, groupingId: first }, { id: 'b', enabled: true, groupingId: apart }];
  assert.equal(cardArrangementOf(state, playlist).id, first);
  const config = cardFor(p, state, { standaloneController: { playlist: playlist.map(entry => ({ ...entry, type: 'pattern', patternId: 'ocean', label: entry.id })) } }).config;
  assert.ok(config.zones.some(zone => zone.label === 'Both'), 'the zones are the first entry\'s arrangement');
  assert.ok(!config.zones.some(zone => zone.label === 'Only A'));
  assert.equal(selectGrouping(state, first).activeId, first);
});

test('the Layers panel meter counts exactly the parts a save sends', () => {
  const p = piece({ a: 4, b: 4, c: 4 });
  const compiled = compileWiring({ wiring: p.wiring, strips: p.strips });
  const state = arrange(p.strips, s => {
    let next = add(s, { name: 'One', refs: [ref('a')] });
    next = add(next, { name: 'Two', refs: [ref('b')] });
    return setLayerMirror(next, gid(next), layerId(next, 'Two'), layerId(next, 'One'));
  });
  const fit = arrangementCardFit({ groupings: state, compiled });
  const sent = cardFor(p, state).config.zones.length;
  assert.equal(fit.parts, sent, 'strip c in no layer keeps its own part, so the meter and the save agree');
  assert.equal(fit.maxParts, 12);
  assert.equal(fit.problem, null);
});

test('the meter names the limit before a save would stop', () => {
  const counts = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`s${i}`, 2]));
  const p = piece(counts);
  const compiled = compileWiring({ wiring: p.wiring, strips: p.strips });
  const state = arrange(p.strips, s => {
    let next = s;
    for (let i = 0; i < 4; i++) {
      next = add(next, { name: `L${i}`, refs: [ref(`s${2 * i}`), ref(`s${2 * i + 1}`)] });
      next = add(next, { name: `T${i}`, parentId: layerId(next, `L${i}`), refs: [ref(`s${2 * i + 1}`)] });
      next = setLayerLook(next, gid(next), layerId(next, `T${i}`), { patternId: 'fire', speed: 1, brightness: 1, hueShift: 0 });
      next = add(next, { name: `M${i}`, refs: [ref(`s${8 + i}`)] });
      next = setLayerMirror(next, gid(next), layerId(next, `M${i}`), layerId(next, `L${i}`));
    }
    return next;
  });
  const fit = arrangementCardFit({ groupings: state, compiled });
  assert.equal(fit.parts, 16, '8 drawing parts, 4 mirrors and 4 source lines');
  assert.equal(fit.problem.code, 'arrangement-zone-limit');
  assert.throws(() => cardFor(p, state), error => error.code === 'arrangement-zone-limit');
});
