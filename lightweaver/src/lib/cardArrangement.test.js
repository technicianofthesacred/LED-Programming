// Layout arrangements on the card: the zones Studio sends must play what the
// Layout preview plays (docs/layout-layers-design.md, "How it plays on the
// card"). The firmware half is firmware/lightweaver-controller/tests/zone-symmetry.*.
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildCardRuntimePackageFromProject } from './cardRuntimeProject.js';
import fs from 'node:fs';
import { assertCardSymmetrySupport } from './cardPushClient.js';
import { prepareCardDeployment } from './cardDeployment.js';
import { prepareCardStoragePayload } from './cardStoragePayload.js';
import { arrangementCardZoneSets, arrangementCardFit, arrangementCardZones, arrangementPlays, cardArrangementOf, cardHueShift, CardArrangementError } from './cardArrangement.js';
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


// ---- zone sets: a playlist over several arrangements -------------------------

const LOOK_ZONE_SETS = { lookZoneSets: 1 };
const entry = (id, groupingId, extra = {}) => ({ id, type: 'pattern', patternId: 'ocean', label: id, enabled: true, ...(groupingId ? { groupingId } : {}), ...extra });
const playlistProject = playlist => ({ standaloneController: { playlist } });

// Two arrangements over strips a, b, c: "One" mirrors b onto a; "Two" plays c and a as one line.
function twoArrangements(p) {
  let state = arrange(p.strips, s => {
    let next = add(s, { name: 'Left', refs: [ref('a')] });
    next = add(next, { name: 'Right', refs: [ref('b')] });
    return setLayerMirror(next, gid(next), layerId(next, 'Right'), layerId(next, 'Left'), { flip: true });
  });
  const one = gid(state);
  state = addBlankGrouping(state, 'Two');
  const two = gid(state);
  state = add(state, { name: 'Line', refs: [ref('c'), ref('a')] });
  return { state, one, two };
}

test('without the capability a mixed playlist builds exactly what it did', () => {
  const p = piece({ a: 6, b: 6, c: 4 });
  const { state, one, two } = twoArrangements(p);
  const extra = playlistProject([entry('x', one), entry('y', two)]);
  const off = cardFor(p, state, extra).config;
  const empty = cardFor(p, state, { ...extra, cardCapabilities: { symmetrySides: 1 } }).config;
  assert.deepEqual(empty, off);
  assert.equal('zoneSets' in off, false);
  assert.ok(off.looks.every(look => look.zoneSet === undefined));
});

test('one arrangement across the playlist needs no zone sets, even on a capable card', () => {
  const p = piece({ a: 6, b: 6, c: 4 });
  const { state, one } = twoArrangements(p);
  const extra = playlistProject([entry('x', one), entry('y', one), entry('z')]);
  assert.deepEqual(cardFor(p, state, { ...extra, cardCapabilities: LOOK_ZONE_SETS }).config, cardFor(p, state, extra).config);
});

test('a mixed playlist: set 0 is the first entry, the others get a set, and set looks are lean', () => {
  const p = piece({ a: 6, b: 6, c: 4 });
  const { state, one, two } = twoArrangements(p);
  const extra = playlistProject([entry('x', one), entry('y', two, { patternId: 'fire' }), entry('z', one), entry('w', two)]);
  const config = cardFor(p, state, { ...extra, cardCapabilities: LOOK_ZONE_SETS }).config;
  // Entries sharing an arrangement share a set: one extra set for "Two".
  assert.equal(config.zoneSets.length, 1);
  assert.deepEqual(config.looks.slice(0, 4).map(look => look.zoneSet ?? 0), [0, 1, 0, 1]);
  const live = config.zones.find(zone => zone.label === 'Right');
  assert.ok(live.mirrorOf, 'set 0 keeps its mirror');
  const set = config.zoneSets[0];
  assert.deepEqual(set.map(zone => zone.label), ['Line', 'Strip b']);
  assert.deepEqual(set[0].ranges, [{ start: 12, count: 4 }, { start: 0, count: 6 }], 'listed order, c then a');
  assert.equal(set[0].continuous, true);
  assert.ok(!('patternId' in set[0]), 'a set zone carries geometry, not appearance');
  // A set look is appearance only: no mirrorOf, ids from the set.
  const setLook = config.looks[1];
  assert.equal(setLook.zoneSet, 1);
  // Compact wire form: flat r, no ranges, no label that equals the id.
  const wire = prepareCardStoragePayload(cardFor(p, state, { ...extra, cardCapabilities: LOOK_ZONE_SETS })).config;
  assert.deepEqual(wire.zoneSets[0][0].r, [12, 4, 0, 6]);
  assert.ok(wire.zoneSets[0].every(zone => !('ranges' in zone) && zone.mirrorFlip !== false));
});

test('mirrors in a set stay in the set and flip travels only when true', () => {
  const p = piece({ a: 6, b: 6, c: 4 });
  const { state, one, two } = twoArrangements(p);
  // "Two" first, so the mirrored arrangement "One" becomes set 1.
  const config = cardFor(p, state, { ...playlistProject([entry('x', two), entry('y', one)]), cardCapabilities: LOOK_ZONE_SETS }).config;
  const set = config.zoneSets[0];
  const mirror = set.find(zone => zone.mirrorOf);
  assert.ok(mirror);
  assert.equal(mirror.mirrorFlip, true);
  const look = config.looks.find(item => item.zoneSet === 1);
  assert.ok(look.zoneSet === 1 && look.zones === undefined, 'a plain look on a set names the set and nothing else');
  const wire = prepareCardStoragePayload(config).config;
  assert.equal(wire.zoneSets[0].find(zone => zone.mirrorOf).mirrorFlip, true);
});

test('disabled and dangling entries do not make sets', () => {
  const p = piece({ a: 6, b: 6, c: 4 });
  const { state, one, two } = twoArrangements(p);
  const off = playlistProject([entry('x', one), entry('y', two, { enabled: false })]);
  assert.equal(cardFor(p, state, { ...off, cardCapabilities: LOOK_ZONE_SETS }).config.zoneSets, undefined);
  // An id that names no arrangement plays on the first, so it is not a second one.
  const dangling = playlistProject([entry('x', one), entry('y', 'gone')]);
  const config = cardFor(p, state, { ...dangling, cardCapabilities: LOOK_ZONE_SETS }).config;
  assert.equal(config.zoneSets, undefined);
});

test('two layerless arrangements with the same zones share one set', () => {
  const p = piece({ a: 6, b: 6 });
  let state = normalizeGroupings(null, p.strips);
  const first = gid(state);
  state = addBlankGrouping(state, 'Plain');
  const plain = gid(state);
  state = addBlankGrouping(state, 'Plain 2');
  const plain2 = gid(state);
  state = selectGrouping(state, first);
  state = add(state, { name: 'Both', refs: [ref('a'), ref('b')] });
  const config = cardFor(p, state, { ...playlistProject([entry('x', first), entry('y', plain), entry('z', plain2)]), cardCapabilities: LOOK_ZONE_SETS }).config;
  assert.equal(config.zoneSets.length, 1, 'the two plain arrangements are one set');
  assert.deepEqual(config.looks.slice(0, 3).map(look => look.zoneSet ?? 0), [0, 1, 1]);
});

test('a fifth arrangement stops the save with a sentence', () => {
  const p = piece({ a: 4, b: 4, c: 4, d: 4, e: 4 });
  let state = normalizeGroupings(null, p.strips);
  const ids = [gid(state)];
  state = add(state, { name: 'L0', refs: [ref('a')] });
  for (let i = 1; i < 5; i++) {
    state = addBlankGrouping(state, `Arr ${i}`);
    ids.push(gid(state));
    state = add(state, { name: `L${i}`, refs: [ref('abcde'[i])] });
  }
  const playlist = ids.map((id, i) => entry(`e${i}`, id));
  assert.throws(
    () => cardFor(p, state, { ...playlistProject(playlist), cardCapabilities: LOOK_ZONE_SETS }),
    error => error instanceof CardArrangementError && error.code === 'arrangement-set-limit' && /fewer arrangements/.test(error.message),
  );
  // Four arrangements fit.
  assert.ok(cardFor(p, state, { ...playlistProject(playlist.slice(0, 4)), cardCapabilities: LOOK_ZONE_SETS }).config.zoneSets.length === 3);
});

test('arrangementCardZoneSets gives nothing for one arrangement', () => {
  const p = piece({ a: 6, b: 6, c: 4 });
  const { state, one } = twoArrangements(p);
  const compiled = compileWiring({ wiring: p.wiring, strips: p.strips });
  assert.equal(arrangementCardZoneSets({ groupings: state, zones: compiled.zones, compiled, playlist: [entry('x', one)] }), null);
});

test('an older card refuses a config that carries zone sets', () => {
  const p = piece({ a: 6, b: 6, c: 4 });
  const { state, one, two } = twoArrangements(p);
  const pkg = cardFor(p, state, { ...playlistProject([entry('x', one), entry('y', two)]), cardCapabilities: LOOK_ZONE_SETS });
  const evidence = capabilities => normalizeCardProjectEvidence({
    app: 'Lightweaver', cardId: 'lw-aabbccddeeff', firmwareVersion: '1.2.17', buildId: 'build-1',
    projectRevision: 1, projectFingerprint: 'a'.repeat(16), capabilities,
  });
  assert.throws(() => assertCardSymmetrySupport(pkg, evidence({ symmetrySides: 1, layerArrangements: 1 })), error => error.reason === 'arrangement-unsupported');
  assert.equal(assertCardSymmetrySupport(pkg, evidence({ symmetrySides: 1, layerArrangements: 1, lookZoneSets: 1, frameReadback: 1 })), true);
  assert.deepEqual(evidence({ lookZoneSets: 2, frameReadback: 0 }).capabilities, { lookZoneSets: 1, frameReadback: 0 });
});

test('a real card project with a mixed playlist still fits the card', () => {
  const snap = JSON.parse(fs.readFileSync(new URL('../../tests/fixtures/real-card-project-2026-11-24.json', import.meta.url), 'utf8'));
  const strips = snap.layout.strips;
  const [s1, s2, s3, s4] = strips.map(strip => `strip:${strip.id}`);
  let state = normalizeGroupings(null, strips);
  state = add(state, { name: 'Inner', refs: [s1, s2] });
  const first = gid(state);
  state = addBlankGrouping(state, 'Two');
  const second = gid(state);
  state = add(state, { name: 'A', refs: [s3] });
  state = add(state, { name: 'B', refs: [s4] });
  state = setLayerMirror(state, second, layerId(state, 'B'), layerId(state, 'A'), { flip: true });
  const playlist = snap.devices.standaloneController.playlist.map((item, index) => ({ ...item, groupingId: index % 2 ? second : first }));
  const build = cardCapabilities => prepareCardDeployment({
    projectId: snap.id, projectName: snap.name, projectRevision: 1, projectFingerprint: 'a'.repeat(64),
    strips, patchBoard: snap.layout.patchBoard, wiring: snap.layout.wiring, groupings: state, cardCapabilities,
    standaloneController: { ...snap.devices.standaloneController, playlist },
  });
  const withSets = prepareCardStoragePayload(build(LOOK_ZONE_SETS).runtimePackage);
  assert.ok(withSets.config.zoneSets.length >= 1);
  assert.ok(withSets.bytes < 3968, `${withSets.bytes} bytes`);
  assert.ok(prepareCardStoragePayload(build(undefined).runtimePackage).bytes < withSets.bytes);
});

test('lookZones on a set lists drawing zones only, without mirrors or labels the set already has', () => {
  const p = piece({ a: 6, b: 6, c: 4 });
  const { state, one, two } = twoArrangements(p);
  const compiled = compileWiring({ wiring: p.wiring, strips: p.strips });
  const sections = compiled.zones.map(zone => ({ ...zone, patternId: 'aurora', brightness: 1, speed: 1, hueShift: 0 }));
  const plan = arrangementCardZoneSets({ groupings: state, zones: sections, compiled, playlist: [entry('x', two), entry('y', one)] });
  assert.equal(plan.zoneSets.length, 1);
  assert.equal(plan.setOfEntry.get('x'), 0);
  assert.equal(plan.setOfEntry.get('y'), 1);
  const asked = sections.map(zone => ({ id: zone.id, label: zone.id, patternId: 'fire', brightness: 0.5, speed: 1, hueShift: 0 }));
  const lean = plan.lookZones(1, asked);
  const set = plan.zoneSets[0];
  const mirror = set.find(zone => zone.mirrorOf);
  assert.ok(mirror && lean.length === set.length - 1);
  assert.ok(lean.every(zone => zone.id !== mirror.id && zone.mirrorOf === undefined && zone.patternId === 'fire'));
  assert.ok(lean.every(zone => zone.label === undefined || zone.label !== set.find(item => item.id === zone.id).label));
});

// ---- Kaleidoscope: every group is cut into equal parts; part 1 plays, the rest mirror it.
import { addKaleidoscope, setKaleidoscope, layerRef } from './groupings.js';

function kaleidoState(p, { sides = 2, mode } = {}) {
  return arrange(p.strips, s => {
    const group = addLayer(s, gid(s), { name: 'Arm', refs: [ref('a'), ref('b')] });
    const made = addKaleidoscope(group.state, gid(s), [layerRef(group.layerId)], { name: 'Star' });
    return setKaleidoscope(made.state, gid(s), made.layerId, { sides, mode });
  });
}

test('a Kaleidoscope of two equal strips: strip two mirrors strip one, flipped for reflect', () => {
  const p = piece({ a: 4, b: 4, c: 2 });
  const config = cardFor(p, kaleidoState(p)).config;
  const head = config.zones.find(zone => zone.label === 'Arm');
  const copy = config.zones.find(zone => zone.label === 'Arm 2');
  assert.deepEqual(stripsOf(p, head), ['a', 'a', 'a', 'a']);
  assert.deepEqual(stripsOf(p, copy), ['b', 'b', 'b', 'b']);
  assert.equal(copy.mirrorOf, head.id);
  assert.equal(copy.mirrorFlip, true);
  assert.ok(config.zones.indexOf(copy) > config.zones.indexOf(head));
  const repeat = cardFor(p, kaleidoState(p, { mode: 'repeat' })).config.zones.find(zone => zone.label === 'Arm 2');
  assert.equal(repeat.mirrorFlip, false);
});

test('a Kaleidoscope with four sides cuts the chained line in four zones', () => {
  const p = piece({ a: 4, b: 4 });
  const config = cardFor(p, kaleidoState(p, { sides: 4 })).config;
  const zones = config.zones.filter(zone => /^Arm/.test(zone.label));
  assert.deepEqual(zones.map(zone => zone.label), ['Arm', 'Arm 2', 'Arm 3', 'Arm 4']);
  assert.deepEqual(zones.map(zone => stripsOf(p, zone).join('')), ['aa', 'aa', 'bb', 'bb']);
  assert.deepEqual(zones.map(zone => [zone.mirrorOf === zones[0].id, zone.mirrorFlip]), [[false, undefined], [true, true], [true, false], [true, true]]);
  assert.equal(arrangementCardFit({ groupings: kaleidoState(p, { sides: 4 }), compiled: compileWiring({ wiring: p.wiring, strips: p.strips }) }).parts, 4);
});

test('too many Kaleidoscope groups name the one-part-per-side rule', () => {
  const p = piece(Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`s${i}`, 4])));
  const state = arrange(p.strips, s => {
    let next = s;
    const groups = [];
    for (let i = 0; i < 7; i++) {
      const made = addLayer(next, gid(next), { name: `G${i}`, refs: [ref(`s${i}`)] });
      next = made.state;
      groups.push(layerRef(made.layerId));
    }
    const made = addKaleidoscope(next, gid(next), groups, {});
    return setKaleidoscope(made.state, gid(made.state), made.layerId, { sides: 2 });
  });
  assert.throws(() => cardFor(p, state), error => error.code === 'arrangement-zone-limit' && /one card part per side/.test(error.message) && !/—/.test(error.message));
  const fit = arrangementCardFit({ groupings: state, compiled: compileWiring({ wiring: p.wiring, strips: p.strips }) });
  assert.equal(fit.parts, 14);
  assert.match(fit.problem.message, /one card part per side/);
});
