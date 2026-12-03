// A comp is a playlist entry that plays one Layout arrangement, by reference
// (docs/layout-layers-design.md, "Comps"). The arrangement record is the one
// source of truth: tune a swatch and every comp that uses it follows.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { buildCardRuntimePackageFromProject } from './cardRuntimeProject.js';
import { CardArrangementError, compLookZones } from './cardArrangement.js';
import {
  CARD_PLAYLIST_ENTRY_LIMIT,
  buildCardPlaylistConfig,
  makeCompPlaylistItem,
  normalizeCardPlaylist,
  playlistContainsComp,
} from './cardPlaylist.js';
import { arrangementUseCounts, entryArrangementId, renamePlaylistComps, repointPlaylistArrangement } from './playlistArrangements.js';
import { activeGrouping, addBlankGrouping, addLayer, normalizeGroupings, removeGrouping, setLayerLook, setLayerMirror, updateSwatch } from './groupings.js';
import { applyGroupingToPreviewSegments } from './groupingPreview.js';
import { resolveGrouping } from './groupings.js';
import { createDefaultPatchBoard } from './patchBoard.js';
import { compileWiring } from './wiringCompiler.js';
import { makeDefaultWiring } from './wiringModel.js';

const strip = (id, pixelCount) => ({
  id, name: `Strip ${id}`, pixelCount,
  pixels: Array.from({ length: pixelCount }, (_, index) => ({ x: index, y: 0 })),
});
const strips = [strip('a', 6), strip('b', 6), strip('c', 4)];
const wiring = makeDefaultWiring(strips);
const patchBoard = createDefaultPatchBoard(strips);
const gid = state => activeGrouping(state).id;
const add = (state, options) => addLayer(state, gid(state), options).state;
const layerId = (state, name) => {
  const find = layers => layers.flatMap(layer => [layer, ...find(layer.children.filter(node => !node.stripId))]);
  return find(activeGrouping(state).layers).find(layer => layer.name === name).id;
};
const SETS = { lookZoneSets: 1 };

// "One": Left (a) and Right (b), Right mirroring Left, each with its own look.
// "Two": one line through c then a.
function twoArrangements() {
  let state = normalizeGroupings(null, strips);
  state = add(state, { name: 'Left', refs: ['strip:a'] });
  state = add(state, { name: 'Right', refs: ['strip:b'] });
  state = setLayerMirror(state, gid(state), layerId(state, 'Right'), layerId(state, 'Left'), { flip: true });
  const one = gid(state);
  state = setLayerLook(state, one, layerId(state, 'Left'), 'aurora');
  state = addBlankGrouping(state, 'Two');
  const two = gid(state);
  state = add(state, { name: 'Line', refs: ['strip:c', 'strip:a'] });
  state = setLayerLook(state, two, layerId(state, 'Line'), 'ocean');
  return { state, one, two };
}

const comp = (groupingId, extra = {}) => ({ ...makeCompPlaylistItem({ id: groupingId, name: `Comp ${groupingId}` }), createdAt: 0, ...extra });
const build = (groupings, playlist, extra = {}) => buildCardRuntimePackageFromProject({
  projectId: 'piece', strips, wiring, patchBoard, groupings, standaloneController: { playlist }, ...extra,
}).config;
const compiledOf = () => compileWiring({ wiring, strips });

test('normalizeCardPlaylist keeps a comp, drops one whose arrangement is gone, and leaves comps alone when arrangements are unknown', () => {
  const list = [comp('g1'), comp('g2'), { id: 'ocean', type: 'pattern', patternId: 'ocean' }];
  assert.deepEqual(normalizeCardPlaylist(list, { allowEmpty: true }).map(item => item.id), ['comp-g1', 'comp-g2', 'ocean']);
  assert.deepEqual(normalizeCardPlaylist(list, { allowEmpty: true, groupingIds: ['g2'] }).map(item => item.id), ['comp-g2', 'ocean']);
  const [first] = normalizeCardPlaylist([comp('g1', { dwellSeconds: 5000 })], { allowEmpty: true });
  assert.equal(first.type, 'comp');
  assert.equal(first.dwellSeconds, 3600, 'dwell is clamped like any entry');
  assert.equal('lookId' in first, false);
  assert.equal(normalizeCardPlaylist([{ type: 'comp', id: 'x' }], { allowEmpty: true }).length, 0, 'a comp needs an arrangement id');
  assert.equal(playlistContainsComp([first], 'g1'), true);
  assert.equal(playlistContainsComp([first], 'g2'), false);
});

test('two comps for one arrangement get distinct ids', () => {
  const ids = normalizeCardPlaylist([comp('g1'), comp('g1')], { allowEmpty: true }).map(item => item.id);
  assert.equal(new Set(ids).size, 2);
});

test('comps count against the same card limits as any entry', () => {
  const many = Array.from({ length: CARD_PLAYLIST_ENTRY_LIMIT + 1 }, (_, i) => comp('g1', { id: `comp-g1-${i}` }));
  assert.throws(() => buildCardPlaylistConfig(many, [], { enabled: true }), /timed playlist supports 16 entries/);
  assert.equal(buildCardPlaylistConfig(many, [], { enabled: false }).entries.length, 17);
});

test('a comp compiles to an ordinary combo look whose zones are the arrangement zones', () => {
  const { state, one } = twoArrangements();
  const config = build(state, [comp(one)]);
  const look = config.looks.find(item => item.id === `comp-${one}`);
  assert.equal(look.mode, 'combo');
  assert.ok(look.zones.length >= 2);
  const zones = compLookZones({ groupings: state, groupingId: one, zones: compiledOf().zones.map(zone => ({ ...zone, patternId: 'aurora', brightness: 1, speed: 1, hueShift: 0 })), compiled: compiledOf() });
  assert.deepEqual(look.zones.map(zone => zone.id), zones.map(zone => zone.id));
  const mirror = look.zones.find(zone => zone.mirrorOf);
  assert.ok(mirror && mirror.mirrorFlip === true, 'the mirror layer still copies its source');
  assert.equal(look.zones.find(zone => zone.label === 'Left').patternId, 'aurora');
  assert.deepEqual(config.controls.encoder.patternCycleIds, [`comp-${one}`], 'the dial cycles to the comp look');
});

test('tuning a swatch changes the comp on the card: the arrangement is the only copy', () => {
  const { state, one } = twoArrangements();
  const before = build(state, [comp(one)]).looks[0].zones.find(zone => zone.label === 'Left');
  const tuned = updateSwatch(state, 'aurora', { speed: 2.5, brightness: 0.4, hueShift: 30 });
  const after = build(tuned, [comp(one)]).looks[0].zones.find(zone => zone.label === 'Left');
  assert.equal(before.speed, 1);
  assert.equal(after.speed, 2.5);
  assert.equal(after.brightness, 0.4);
  assert.equal(after.hueShift, 30);
});

test('two comps of one arrangement share its geometry, so there is no zone set', () => {
  const { state, one } = twoArrangements();
  const config = build(state, [comp(one), comp(one, { id: 'comp-again' })], { cardCapabilities: SETS });
  assert.equal(config.zoneSets, undefined);
  assert.equal(config.looks.length, 2);
  assert.ok(config.looks.every(look => look.zoneSet === undefined));
});

test('comps with different geometry play on zone sets, appearance only', () => {
  const { state, one, two } = twoArrangements();
  const config = build(state, [comp(one), comp(two)], { cardCapabilities: SETS });
  assert.equal(config.zoneSets.length, 1);
  const second = config.looks.find(item => item.id === `comp-${two}`);
  assert.equal(second.zoneSet, 1);
  assert.ok(second.zones.every(zone => zone.mirrorOf === undefined));
  assert.equal(config.looks.find(item => item.id === `comp-${one}`).zoneSet, undefined);
});

test('without the zone-set capability a comp on another geometry stops the save with a sentence', () => {
  const { state, one, two } = twoArrangements();
  assert.throws(
    () => build(state, [comp(one), comp(two)]),
    error => error instanceof CardArrangementError && error.code === 'arrangement-set-unsupported' && /Update the card/.test(error.message),
  );
});

test('a comp whose arrangement was deleted is dropped, not installed', () => {
  const { state, one, two } = twoArrangements();
  const gone = removeGrouping(state, two);
  const config = build(gone, [comp(one), comp(two)]);
  assert.deepEqual(config.looks.map(item => item.id), [`comp-${one}`]);
  assert.deepEqual(config.controls.encoder.patternCycleIds, [`comp-${one}`], 'the dial cycles to the comp look');
});

test('deleting an arrangement removes its comp entries and repoints the rest; renaming relabels', () => {
  const list = [comp('g1'), comp('g2'), { id: 'x', type: 'pattern', patternId: 'ocean', groupingId: 'g2' }];
  const out = repointPlaylistArrangement(list, 'g2', 'g1');
  assert.deepEqual(out.map(item => item.id), ['comp-g1', 'x']);
  assert.equal(out[1].groupingId, 'g1');
  assert.equal(repointPlaylistArrangement(list, 'zzz', 'g1'), list);
  const renamed = renamePlaylistComps(list, 'g2', 'Night');
  assert.equal(renamed[1].label, 'Night');
  assert.equal(renamePlaylistComps(renamed, 'g2', 'Night'), renamed);
  const { state, one } = twoArrangements();
  assert.equal(arrangementUseCounts([comp(one)], state).get(one), 1);
  assert.equal(entryArrangementId(comp(one), state), one);
});

test('a project without comps posts the same config it always did', () => {
  const golden = JSON.parse(fs.readFileSync(new URL('../../tests/fixtures/no-comp-config-golden.json', import.meta.url), 'utf8'));
  let state = normalizeGroupings(null, strips);
  state = add(state, { name: 'Left', refs: ['strip:a'] });
  state = add(state, { name: 'Right', refs: ['strip:b'] });
  state = setLayerMirror(state, gid(state), layerId(state, 'Right'), layerId(state, 'Left'), { flip: true });
  const one = gid(state);
  state = addBlankGrouping(state, 'Two');
  const two = gid(state);
  state = add(state, { name: 'Line', refs: ['strip:c', 'strip:a'] });
  const entry = (id, groupingId, extra = {}) => ({ id, type: 'pattern', patternId: 'ocean', label: id, enabled: true, ...(groupingId ? { groupingId } : {}), ...extra });
  const mine = {
    plain: build(state, [entry('x'), entry('y', null, { patternId: 'fire' })]),
    oneArrangement: build(state, [entry('x', one), entry('y', one, { patternId: 'fire' })]),
    twoArrangementsWithSets: build(state, [entry('x', two), entry('y', one)], { cardCapabilities: SETS }),
    noGroupings: buildCardRuntimePackageFromProject({ projectId: 'piece', strips, wiring, patchBoard, standaloneController: { playlist: [entry('x')] } }).config,
  };
  assert.deepEqual(JSON.parse(JSON.stringify(mine)), golden);
});

test('preview parity: the colours Layout previews for an arrangement are the comp zones the card gets', () => {
  const { state, one } = twoArrangements();
  const tuned = updateSwatch(state, 'aurora', { speed: 2, brightness: 0.5 });
  const grouping = resolveGrouping(tuned, tuned.groupings.find(item => item.id === one));
  const line = (stripId, count) => Array.from({ length: count }, (_, sourceLed) => ({ stripId, sourceLed, index: sourceLed }));
  const segments = [
    { id: 'sa', patternId: 'ocean', brightness: 1, speed: 1, pixels: line('a', 6) },
    { id: 'sb', patternId: 'ocean', brightness: 1, speed: 1, pixels: line('b', 6) },
  ];
  const previewed = applyGroupingToPreviewSegments(segments, grouping);
  const left = previewed.find(segment => segment.label === 'Left');
  const card = build(tuned, [comp(one)]).looks[0].zones.find(zone => zone.label === 'Left');
  assert.equal(left.patternId, card.patternId);
  assert.equal(left.speed, card.speed);
  assert.equal(left.brightness, card.brightness);
});
