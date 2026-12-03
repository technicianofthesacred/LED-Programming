import test from 'node:test';
import assert from 'node:assert/strict';
import {
  activeGrouping, addGrouping, addLayer, canMirror, canMoveNodes, compileGroupingMap, findLayer, flattenGrouping, groupingLines,
  insertStripAfter, layerRef, mirrorChoices, mirrorSource, moveNodes, normalizeGroupings, releaseNodes, parentOf, parseRef, removeGrouping,
  removeLayer, renameLayer, seedGrouping, selectGrouping, setLayerLook, setLayerMirror, setLayerMirrorFlip, setStripLook, stripIdsIn, stripLookOf, stripRef, unsortedStripIds,
  addBlankGrouping, mirrorLayerHalves, customSwatches, duplicateLayer, duplicateSwatch, groupingsAreEmpty, removeSwatch, resolveGrouping, resolveLook, resolvedActiveGrouping, swatchOf, swatchUsage, updateSwatch,
  addMirrorGroup, removeMirrorEffect, refreshMirrorFlips, syncMirrorGroups, isMirrorGroup,
} from './groupings.js';
import { applyGroupingToPreviewSegments } from './groupingPreview.js';

const strips = [['a', 3], ['b', 2], ['c', 4], ['d', 1]].map(([id, pixelCount]) => ({ id, pixelCount }));
const fresh = () => normalizeGroupings(null, strips);
const grouping = state => activeGrouping(state);
// A readable picture of a tree: strips are their ids, layers are [name, [children]].
const pick = nodes => nodes.map(node => (node.stripId ? node.stripId : [node.name, pick(node.children)]));
const shape = state => pick(grouping(state).layers);
const look = patternId => ({ patternId, speed: 2, brightness: 0.5, hueShift: 10 });
// What a layer stores after setLayerLook(look(x)), and what resolving it gives.
const stored = patternId => ({ swatchId: patternId });
const resolved = patternId => ({ swatchId: patternId, ...look(patternId) });
// The active grouping with every look resolved: what compile and preview read.
const rg = state => resolveGrouping(state, grouping(state));

// Builds: Top[ a, Mid[ b, Deep[ c ] ] ], and d unsorted.
function nested() {
  let state = fresh();
  const top = addLayer(state, 'g1', { name: 'Top', refs: [stripRef('a')] });
  const mid = addLayer(top.state, 'g1', { parentId: top.layerId, name: 'Mid', refs: [stripRef('b')] });
  const deep = addLayer(mid.state, 'g1', { parentId: mid.layerId, name: 'Deep', refs: [stripRef('c')] });
  state = deep.state;
  return { state, top: top.layerId, mid: mid.layerId, deep: deep.layerId };
}

test('refs round trip', () => {
  assert.equal(layerRef('l1'), 'layer:l1');
  assert.equal(stripRef('s'), 'strip:s');
  assert.deepEqual(parseRef('layer:l1'), { type: 'layer', id: 'l1' });
  assert.deepEqual(parseRef('strip:a:b'), { type: 'strip', id: 'a:b' });
  assert.equal(parseRef('nope'), null);
});

test('normalize: always one grouping, no duplicate strips, no dead strips, empty layers kept', () => {
  assert.deepEqual(fresh(), { version: 3, activeId: 'g1', swatches: {}, groupings: [{ id: 'g1', name: 'By GPIO', seeded: false, layers: [], stripLooks: {} }] });
  const messy = normalizeGroupings({ activeId: 'nope', groupings: [{ id: 'g1', seeded: true, layers: [
    { id: 'l1', name: 'One', children: [{ stripId: 'a' }, { stripId: 'gone' }, { id: 'l2', name: 'Inner', children: [{ stripId: 'a' }, { stripId: 'b' }] }] },
    { id: 'l3', children: [{ stripId: 'b' }] },
    { id: 'l1', name: 'Dup', children: [{ stripId: 'd' }] },
    { id: 'l4', name: 'Empty', children: [] },
  ] }, { id: 'g1', layers: [] }] }, strips);
  assert.deepEqual(shape(messy), [['One', ['a', ['Inner', ['b']]]], ['Layer', []], ['Empty', []]]);
  assert.equal(messy.activeId, 'g1');
  assert.equal(messy.groupings.length, 1);
  assert.equal(grouping(messy).seeded, true);
});

test('normalize: layer ids are unique across the whole record, not just one grouping', () => {
  const state = normalizeGroupings({ groupings: [
    { id: 'g1', layers: [{ id: 'l1', children: [{ stripId: 'a' }] }] },
    { id: 'g2', layers: [{ id: 'l1', children: [{ stripId: 'a' }] }, { id: 'l2', children: [{ stripId: 'a' }] }] },
  ] }, strips);
  assert.deepEqual(state.groupings[1].layers.map(layer => layer.id), ['l2']);
  assert.deepEqual(stripIdsIn(state.groupings[1].layers[0]), ['a']);
});

test('normalize: looks are checked, numbers default', () => {
  const state = normalizeGroupings({ groupings: [{ id: 'g1', layers: [
    { id: 'l1', look: { patternId: 'fire' }, children: [] },
    { id: 'l2', look: { patternId: '  ', speed: 3 }, children: [] },
    { id: 'l3', look: { patternId: 'x', speed: NaN, brightness: 0.4, hueShift: 'a' }, children: [] },
  ] }] });
  // Version 2 settings move onto swatches: defaults stay the built-in, the rest become its override.
  assert.deepEqual(grouping(state).layers.map(layer => layer.look), [{ swatchId: 'fire' }, null, { swatchId: 'x' }]);
  assert.deepEqual(state.swatches, { x: { patternId: 'x', speed: 1, brightness: 0.4, hueShift: 0 } });
});

test('normalize: version 1 folders become root layers and the divider is ignored', () => {
  const state = normalizeGroupings({ version: 1, activeId: 'g2', groupings: [
    { id: 'g1', name: 'Rings', folders: [{ id: 'f1', name: 'Centre', mirrorAt: 1, stripIds: ['c', 'a'] }, { id: 'f2', name: 'Edge', mirrorAt: null, stripIds: ['a', 'b'] }] },
    { id: 'g2', name: 'Other', folders: [{ id: 'f1', stripIds: ['d'] }] },
  ] }, strips);
  assert.equal(state.version, 3);
  assert.deepEqual(state.groupings[0].layers.map(layer => [layer.name, layer.mirrorOf, layer.look]), [['Centre', null, null], ['Edge', null, null]]);
  assert.deepEqual(shape({ ...state, activeId: 'g1' }), [['Centre', ['c', 'a']], ['Edge', ['b']]]);
  const ids = state.groupings.flatMap(item => item.layers.map(layer => layer.id));
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(state.activeId, 'g2');
});

test('normalize: invalid mirror links are dropped', () => {
  const state = normalizeGroupings({ groupings: [{ id: 'g1', layers: [
    { id: 'l1', mirrorOf: 'l1', children: [] },
    { id: 'l2', mirrorOf: 'l9', children: [] },
    { id: 'l3', mirrorOf: 'l4', look: { patternId: 'fire' }, children: [{ id: 'l5', mirrorOf: 'l3', children: [] }] },
    { id: 'l4', children: [] },
  ] }] });
  const links = Object.fromEntries(flattenGrouping(grouping(state)).filter(row => row.type === 'layer').map(row => [row.layer.id, row.layer.mirrorOf]));
  assert.deepEqual(links, { l1: null, l2: null, l3: 'l6', l5: null, l4: null, l6: null });
  // The sibling link l3 -> l4 is wrapped in a Mirror group when the record is read: the
  // group takes l4's id (it had no pattern of its own) and the source moves to l6.
  assert.equal(findLayer(grouping(state), 'l4').effect, 'mirror');
  // A mirror never keeps its own look.
  assert.equal(findLayer(grouping(state), 'l3').look, null);
});

test('nesting three deep: rows come out depth first with their depths', () => {
  const { state, top, mid, deep } = nested();
  assert.deepEqual(shape(state), [['Top', ['a', ['Mid', ['b', ['Deep', ['c']]]]]]]);
  const rows = flattenGrouping(grouping(state)).map(row => [row.type === 'layer' ? row.layer.name : row.stripId, row.depth, row.parentId]);
  assert.deepEqual(rows, [['Top', 0, null], ['a', 1, top], ['Mid', 1, top], ['b', 2, mid], ['Deep', 2, mid], ['c', 3, deep]]);
  assert.deepEqual(stripIdsIn(findLayer(grouping(state), top)), ['a', 'b', 'c']);
  assert.equal(parentOf(grouping(state), deep).id, mid);
  assert.equal(parentOf(grouping(state), top), null);
  assert.equal(findLayer(grouping(state), 'nope'), null);
  assert.deepEqual(unsortedStripIds(grouping(state), strips), ['d']);
});

test('addLayer wraps refs in tree order, unsorted strips after, and honours beforeRef', () => {
  let state = fresh();
  const one = addLayer(state, 'g1', { name: 'One', refs: [stripRef('b'), stripRef('a')] });
  assert.deepEqual(shape(one.state), [['One', ['b', 'a']]]);
  // a and b are unsorted here: they follow the order given. Now wrap a sorted layer and an unsorted strip.
  const two = addLayer(one.state, 'g1', { refs: [stripRef('d'), layerRef(one.layerId), stripRef('c')] });
  assert.deepEqual(shape(two.state), [['Layer 2', [['One', ['b', 'a']], 'd', 'c']]]);
  assert.equal(findLayer(grouping(two.state), two.layerId).name, 'Layer 2');
  // Inside a parent, before a sibling.
  const inner = addLayer(two.state, 'g1', { parentId: two.layerId, name: 'Squeezed', beforeRef: stripRef('d') });
  assert.deepEqual(shape(inner.state), [['Layer 2', [['One', ['b', 'a']], ['Squeezed', []], 'd', 'c']]]);
  // Ids are fresh across the record.
  assert.equal(new Set([one.layerId, two.layerId, inner.layerId]).size, 3);
  // Refs inside another wrapped layer travel with it and are not pulled out.
  const both = addLayer(one.state, 'g1', { name: 'Both', refs: [layerRef(one.layerId), stripRef('a')] });
  assert.deepEqual(shape(both.state), [['Both', [['One', ['b', 'a']]]]]);
  // A bad parent changes nothing.
  assert.equal(addLayer(state, 'g1', { parentId: 'zzz' }).state, state);
});

test('moveNodes: reorder inside a parent, and beforeRef among moving refs means "at that spot"', () => {
  let { state } = addLayer(fresh(), 'g1', { name: 'P', refs: [stripRef('a'), stripRef('b'), stripRef('c'), stripRef('d')] });
  const p = grouping(state).layers[0].id;
  state = moveNodes(state, 'g1', [stripRef('c')], { parentId: p, beforeRef: stripRef('a') });
  assert.deepEqual(shape(state), [['P', ['c', 'a', 'b', 'd']]]);
  state = moveNodes(state, 'g1', [stripRef('a')], { parentId: p });
  assert.deepEqual(shape(state), [['P', ['c', 'b', 'd', 'a']]]);
  // before a ref that is itself moving: lands where that ref stood, i.e. before the next stayer.
  state = moveNodes(state, 'g1', [stripRef('b'), stripRef('d')], { parentId: p, beforeRef: stripRef('b') });
  assert.deepEqual(shape(state), [['P', ['c', 'b', 'd', 'a']]]);
  assert.equal(canMoveNodes(grouping(state), [stripRef('b'), stripRef('d')], { parentId: p, beforeRef: stripRef('b') }), false);
  state = moveNodes(state, 'g1', [stripRef('c'), stripRef('d')], { parentId: p, beforeRef: stripRef('d') });
  assert.deepEqual(shape(state), [['P', ['b', 'c', 'd', 'a']]]);
  // Moved nodes keep their tree order, not the order of the refs.
  state = moveNodes(state, 'g1', [stripRef('a'), stripRef('b')], { parentId: p, beforeRef: stripRef('c') });
  assert.deepEqual(shape(state), [['P', ['b', 'a', 'c', 'd']]]);
  // An unsorted strip can be dropped straight into a layer.
  const emptied = moveNodes(state, 'g1', [stripRef('d')], { parentId: null });
  assert.deepEqual(shape(emptied), [['P', ['b', 'a', 'c']]]);
});

test('moveNodes: into a nested layer, layer reordering at the root, and refusing a layer into itself', () => {
  const { state, top, mid, deep } = nested();
  const two = addLayer(state, 'g1', { name: 'Second', refs: [stripRef('d')] });
  let next = moveNodes(two.state, 'g1', [stripRef('d')], { parentId: deep });
  assert.deepEqual(shape(next), [['Top', ['a', ['Mid', ['b', ['Deep', ['c', 'd']]]]]], ['Second', []]]);
  // Reorder root layers.
  next = moveNodes(next, 'g1', [layerRef(two.layerId)], { parentId: null, beforeRef: layerRef(top) });
  assert.deepEqual(shape(next).map(layer => layer[0]), ['Second', 'Top']);
  // A layer into its own descendant, or into itself, is refused.
  assert.equal(canMoveNodes(grouping(next), [layerRef(top)], { parentId: deep }), false);
  assert.equal(moveNodes(next, 'g1', [layerRef(top)], { parentId: deep }), next);
  assert.equal(moveNodes(next, 'g1', [layerRef(mid)], { parentId: mid }), next);
  // A real move says so.
  assert.equal(canMoveNodes(grouping(next), [layerRef(deep)], { parentId: top }), true);
  next = moveNodes(next, 'g1', [layerRef(deep)], { parentId: top });
  assert.deepEqual(shape(next)[1], ['Top', ['a', ['Mid', ['b']], ['Deep', ['c', 'd']]]]);
});

test('moveNodes: a child of a moving layer travels with it and is not moved on its own', () => {
  const { state, top, mid } = nested();
  const other = addLayer(state, 'g1', { name: 'Other' });
  // `b` sits inside Mid, which is moving too: it stays inside Mid.
  const next = moveNodes(other.state, 'g1', [layerRef(mid), stripRef('b')], { parentId: other.layerId });
  assert.deepEqual(shape(next), [['Top', ['a']], ['Other', [['Mid', ['b', ['Deep', ['c']]]]]]]);
  assert.equal(findLayer(grouping(next), top).children.length, 1);
});

test('moveNodes: a strip moved to the root leaves the tree and becomes unsorted', () => {
  const { state } = nested();
  const next = moveNodes(state, 'g1', [stripRef('a')], { parentId: null });
  assert.deepEqual(shape(next), [['Top', [['Mid', ['b', ['Deep', ['c']]]]]]]);
  assert.deepEqual(unsortedStripIds(grouping(next), strips), ['a', 'd']);
  assert.equal(canMoveNodes(grouping(state), [stripRef('d')], { parentId: null }), false);
  assert.equal(canMoveNodes(grouping(state), [stripRef('a')], { parentId: null }), true);
  assert.equal(moveNodes(state, 'nope', [stripRef('a')], {}), state);
});

test('moveNodes: a mirror link that stops being valid after a move is cleared', () => {
  const a = addLayer(fresh(), 'g1', { name: 'A', refs: [stripRef('a')] });
  const b = addLayer(a.state, 'g1', { name: 'B', refs: [stripRef('b')] });
  let state = setLayerMirror(b.state, 'g1', b.layerId, a.layerId);
  assert.equal(findLayer(grouping(state), b.layerId).mirrorOf, a.layerId);
  // Putting B inside A makes A an ancestor of B.
  state = moveNodes(state, 'g1', [layerRef(b.layerId)], { parentId: a.layerId });
  assert.equal(findLayer(grouping(state), b.layerId).mirrorOf, null);
});

test('removeLayer: takes everything inside, strips become unsorted, links to it are cleared', () => {
  const { state, top, mid } = nested();
  const other = addLayer(state, 'g1', { name: 'Other', refs: [stripRef('d')] });
  let next = setLayerMirror(other.state, 'g1', other.layerId, mid);
  assert.equal(findLayer(grouping(next), other.layerId).mirrorOf, mid);
  next = removeLayer(next, 'g1', top);
  assert.deepEqual(shape(next), [['Other', ['d']]]);
  assert.equal(findLayer(grouping(next), other.layerId).mirrorOf, null);
  assert.deepEqual(unsortedStripIds(grouping(next), strips), ['a', 'b', 'c']);
  assert.equal(removeLayer(next, 'g1', 'missing'), next);
  assert.equal(findLayer(grouping(renameLayer(next, 'g1', other.layerId, '  Renamed ')), other.layerId).name, 'Renamed');
});

test('mirror rules: not itself, not an ancestor, not a descendant, not a mirror of a mirror', () => {
  const { state, top, mid, deep } = nested();
  const side = addLayer(state, 'g1', { name: 'Side', refs: [stripRef('d')] });
  const sideB = addLayer(side.state, 'g1', { name: 'SideB' });
  const g = grouping(sideB.state);
  assert.equal(canMirror(g, mid, mid), false);
  assert.equal(canMirror(g, deep, top), false);
  assert.equal(canMirror(g, top, deep), false);
  assert.equal(canMirror(g, mid, 'nope'), false);
  assert.equal(canMirror(g, side.layerId, deep), true);
  assert.deepEqual(mirrorChoices(g, deep).map(layer => layer.name), ['Side', 'SideB']);
  assert.deepEqual(mirrorChoices(g, side.layerId).map(layer => layer.name), ['Top', 'Mid', 'Deep', 'SideB']);
  // Refused links leave the state alone.
  assert.equal(setLayerMirror(sideB.state, 'g1', deep, top), sideB.state);
  // Mirror of a mirror: refused, in either direction.
  const linked = setLayerMirror(sideB.state, 'g1', side.layerId, mid);
  assert.equal(findLayer(grouping(linked), side.layerId).mirrorOf, mid);
  assert.equal(canMirror(grouping(linked), sideB.layerId, side.layerId), false);
  assert.equal(canMirror(grouping(linked), mid, side.layerId), false);
  assert.equal(canMirror(grouping(linked), mid, sideB.layerId), false, 'a layer someone mirrors cannot become a mirror');
  // And a layer inside a mirror layer is not a source either.
  const inside = addLayer(linked, 'g1', { parentId: side.layerId, name: 'Inside' });
  assert.equal(canMirror(grouping(inside.state), sideB.layerId, inside.layerId), false);
  // Clearing the link.
  assert.equal(findLayer(grouping(setLayerMirror(linked, 'g1', side.layerId, null)), side.layerId).mirrorOf, null);
});

test('look and mirror exclude each other', () => {
  const a = addLayer(fresh(), 'g1', { name: 'A', refs: [stripRef('a')] });
  const b = addLayer(a.state, 'g1', { name: 'B', refs: [stripRef('b')] });
  let state = setLayerLook(b.state, 'g1', b.layerId, look('fire'));
  assert.deepEqual(findLayer(grouping(state), b.layerId).look, stored('fire'));
  state = setLayerMirror(state, 'g1', b.layerId, a.layerId);
  assert.deepEqual([findLayer(grouping(state), b.layerId).look, findLayer(grouping(state), b.layerId).mirrorOf], [null, a.layerId]);
  state = setLayerLook(state, 'g1', b.layerId, look('ocean'));
  assert.deepEqual([findLayer(grouping(state), b.layerId).look.swatchId, findLayer(grouping(state), b.layerId).mirrorOf], ['ocean', null]);
  assert.equal(findLayer(grouping(setLayerLook(state, 'g1', b.layerId, null)), b.layerId).look, null);
  assert.equal(setLayerLook(state, 'g1', b.layerId, { patternId: '' }), state);
});

test('addGrouping copies the tree with fresh ids and remapped mirror links; groupings are independent', () => {
  const { state, top, mid } = nested();
  const side = addLayer(state, 'g1', { name: 'Side', refs: [stripRef('d')] });
  const linked = setLayerMirror(side.state, 'g1', side.layerId, mid);
  const copy = addGrouping(linked, '  Variation ');
  assert.equal(copy.activeId, 'g2');
  assert.equal(grouping(copy).name, 'Variation');
  assert.deepEqual(shape(copy), shape(linked));
  const originalIds = new Set(flattenGrouping(copy.groupings[0]).filter(row => row.type === 'layer').map(row => row.layer.id));
  const copiedLayers = flattenGrouping(grouping(copy)).filter(row => row.type === 'layer').map(row => row.layer);
  assert.equal(copiedLayers.length, originalIds.size);
  assert.ok(copiedLayers.every(layer => !originalIds.has(layer.id)));
  const copiedMid = copiedLayers.find(layer => layer.name === 'Mid');
  assert.equal(copiedLayers.find(layer => layer.name === 'Side').mirrorOf, copiedMid.id);
  assert.notEqual(copiedMid.id, mid);
  // Change the copy: the original does not move.
  const edited = moveNodes(copy, 'g2', [stripRef('a')], { parentId: null });
  assert.deepEqual(unsortedStripIds(edited.groupings[1], strips), ['a']);
  assert.deepEqual(unsortedStripIds(edited.groupings[0], strips), []);
  assert.deepEqual(findLayer(edited.groupings[0], top).children.length, 2);
  assert.equal(new Set(copy.groupings.flatMap(item => flattenGrouping(item).filter(row => row.type === 'layer').map(row => row.layer.id))).size, originalIds.size * 2);
  // Selecting and removing.
  assert.equal(selectGrouping(edited, 'g1').activeId, 'g1');
  assert.equal(selectGrouping(edited, 'zzz'), edited);
  assert.equal(removeGrouping(removeGrouping(edited, 'g2'), 'g1').groupings.length, 1);
  assert.equal(addGrouping(copy).groupings[2].name, 'Arrangement 3');
});

test('insertStripAfter keeps the split half beside its strip, in every grouping that has it', () => {
  const { state } = nested();
  const second = addGrouping(state, 'Two');
  const split = insertStripAfter(second, 'b', 'b2');
  assert.deepEqual(pick(split.groupings[0].layers), [['Top', ['a', ['Mid', ['b', 'b2', ['Deep', ['c']]]]]]]);
  assert.deepEqual(pick(split.groupings[1].layers), pick(split.groupings[0].layers));
  // Unsorted strips and already placed halves change nothing.
  assert.deepEqual(pick(insertStripAfter(second, 'd', 'd2').groupings[0].layers), pick(second.groupings[0].layers));
  assert.deepEqual(pick(insertStripAfter(split, 'b', 'b2').groupings[0].layers), pick(split.groupings[0].layers));
});

test('seedGrouping fills an empty grouping once', () => {
  const buckets = [{ name: 'Left', stripIds: ['a', 'b'] }, { name: 'Empty', stripIds: [] }, { name: 'Right', stripIds: ['b', 'c'] }];
  const seeded = seedGrouping(fresh(), 'g1', buckets);
  assert.deepEqual(shape(seeded), [['Left', ['a', 'b']], ['Right', ['c']]]);
  assert.equal(grouping(seeded).seeded, true);
  assert.equal(seedGrouping(seeded, 'g1', [{ name: 'Again', stripIds: ['d'] }]), seeded);
  // Emptying it by hand does not refill it.
  const emptied = removeLayer(removeLayer(seeded, 'g1', grouping(seeded).layers[0].id), 'g1', grouping(seeded).layers[1].id);
  assert.equal(seedGrouping(emptied, 'g1', buckets), emptied);
  // Nothing to seed from: stays open to seeding later.
  const nothing = fresh();
  assert.equal(seedGrouping(nothing, 'g1', []), nothing);
});

test('mirrorSource: first with first, last with last, in step between', () => {
  assert.deepEqual([0, 1, 2, 3, 4].map(position => mirrorSource(position, 5, 2)), [0, 0, 1, 1, 1]);
  assert.deepEqual([0, 1, 2].map(position => mirrorSource(position, 3, 3)), [0, 1, 2]);
  assert.deepEqual([0, 1, 2].map(position => mirrorSource(position, 3, 5)), [0, 2, 4]);
  assert.equal(mirrorSource(0, 1, 5), 0);
  assert.equal(mirrorSource(3, 5, 1), 0);
});

test('compile: a root layer with a sublayer is one line through both', () => {
  const { state, top } = nested();
  const map = compileGroupingMap(grouping(state), strips);
  assert.equal(map.groupingId, 'g1');
  assert.deepEqual(map.players, [{
    layerId: top, name: 'Top', look: null, length: 9,
    runs: [{ stripId: 'a', count: 3 }, { stripId: 'b', count: 2 }, { stripId: 'c', count: 4 }],
  }]);
  assert.deepEqual(map.mirrors, []);
  assert.deepEqual(map.unsorted, ['d']);
});

test('compile: a sublayer with its own look is its own player and the parent line skips it', () => {
  const { state, top, mid, deep } = nested();
  const withLook = setLayerLook(state, 'g1', deep, look('fire'));
  const map = compileGroupingMap(rg(withLook), strips);
  assert.deepEqual(map.players.map(player => [player.layerId, player.length, player.runs.map(run => run.stripId)]), [
    [top, 5, ['a', 'b']], [deep, 4, ['c']],
  ]);
  assert.deepEqual(map.players[1].look, resolved('fire'));
  assert.equal(map.players[0].look, null);
  // A look on the middle layer takes both b and c with it.
  const mid2 = compileGroupingMap(rg(setLayerLook(state, 'g1', mid, look('ocean'))), strips);
  assert.deepEqual(mid2.players.map(player => [player.layerId, player.runs.map(run => run.stripId)]), [[top, ['a']], [mid, ['b', 'c']]]);
});

test('compile: a mirror layer is left out of its parent line and carries sourceRuns', () => {
  const { state, top, mid } = nested();
  const side = addLayer(state, 'g1', { parentId: top, name: 'Wing', refs: [stripRef('d')] });
  const linked = setLayerMirror(side.state, 'g1', side.layerId, mid);
  const map = compileGroupingMap(grouping(linked), strips);
  assert.deepEqual(map.players.map(player => [player.layerId, player.runs.map(run => run.stripId), player.length]), [[top, ['a', 'b', 'c'], 9]]);
  assert.deepEqual(map.mirrors, [{
    layerId: side.layerId, name: 'Wing', ofLayerId: mid, runs: [{ stripId: 'd', count: 1 }], length: 1,
    sourceRuns: [{ stripId: 'b', count: 2 }, { stripId: 'c', count: 4 }], sourceLength: 6,
    flip: false,
  }]);
  assert.deepEqual(map.unsorted, []);
  // Zero-pixel and unknown strips are skipped, and empty lines vanish.
  const thin = compileGroupingMap(grouping(linked), [{ id: 'a', pixelCount: 0 }, { id: 'd', pixelCount: 2 }]);
  assert.deepEqual(thin.players, []);
  assert.deepEqual(thin.mirrors, []);
});

const pixel = (stripId, sourceLed) => ({ stripId, sourceLed, x: 0, y: 0 });
const ids = segment => segment.pixels.map(item => `${item.stripId}${item.sourceLed}`);
const makeSegments = () => [
  { id: 'sa', patternId: 'fire', sourcePatternId: 'fire', speed: 1, brightness: 1, palette: ['red'], visualLook: { glow: 1 },
    pixels: [pixel('a', 0), pixel('a', 1), pixel('a', 2)], playbackOrder: [2, 1, 0] },
  { id: 'sb', patternId: 'ocean', pixels: [pixel('b', 0), pixel('b', 1)] },
  { id: 'sc', patternId: 'plasma', pixels: [pixel('c', 0), pixel('c', 1), pixel('c', 2), pixel('c', 3)] },
  { id: 'sd', patternId: 'ember', pixels: [pixel('d', 0)] },
];

test('preview: nothing placed returns the same array', () => {
  const segments = makeSegments();
  assert.equal(applyGroupingToPreviewSegments(segments, grouping(fresh())), segments);
  assert.equal(applyGroupingToPreviewSegments(segments, grouping(addLayer(fresh(), 'g1', {}).state)), segments);
  assert.equal(applyGroupingToPreviewSegments(segments, null), segments);
});

test('preview: a player is one segment through its strips, each in its own play order', () => {
  const segments = makeSegments();
  const { state, layerId } = addLayer(fresh(), 'g1', { name: 'Centre', refs: [stripRef('c'), stripRef('a')] });
  const out = applyGroupingToPreviewSegments(segments, grouping(state));
  assert.deepEqual(out.map(segment => segment.id), ['sb', 'sd', `layer:${layerId}`]);
  assert.equal(out[0], segments[1]);
  const player = out[2];
  // Plasma (the first strip's pattern) renders through c, then a, in logical
  // order as the card does; a's flip (its playbackOrder) then moves the
  // finished colours, so x/y patterns flip too, not only index patterns.
  assert.equal(player.patternId, 'plasma');
  assert.deepEqual(ids(player), ['c0', 'c1', 'c2', 'c3', 'a0', 'a1', 'a2']);
  assert.deepEqual(player.pixels.map(item => item.index), [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual([player.label, player.layerId, player.run, player.playbackOrder, player.echo], ['Centre', layerId, { before: 0, length: 7 }, [0, 1, 2, 3, 6, 5, 4], undefined]);
});

test('preview: a segment that loses some strips keeps the rest as a plain line', () => {
  const segments = [{ id: 'both', patternId: 'fire', pixels: [pixel('a', 0), pixel('b', 0), pixel('b', 1)], playbackOrder: [0, 2, 1] }];
  const { state } = addLayer(fresh(), 'g1', { refs: [stripRef('a')] });
  const out = applyGroupingToPreviewSegments(segments, grouping(state));
  assert.deepEqual(out.map(segment => segment.id), ['both', out[1].id]);
  assert.deepEqual(ids(out[0]), ['b0', 'b1']);
  assert.deepEqual([out[0].playbackOrder, out[0].pixels.map(item => item.index)], [[1, 0], [0, 1]]);
});

test('preview: a look overrides the pattern, speed, brightness, visual look and palette', () => {
  const { state, layerId } = addLayer(fresh(), 'g1', { name: 'Lit', refs: [stripRef('a'), stripRef('b')] });
  const looked = setLayerLook(state, 'g1', layerId, look('ocean'));
  const palettes = [];
  const out = applyGroupingToPreviewSegments(makeSegments(), rg(looked), { paletteForPattern: patternId => { palettes.push(patternId); return ['teal']; } });
  const player = out.find(segment => segment.layerId === layerId);
  assert.deepEqual([player.patternId, player.sourcePatternId, player.speed, player.brightness], ['ocean', 'ocean', 2, 0.5]);
  assert.deepEqual(player.visualLook, { glow: 1, patternId: 'ocean', speed: 2, brightness: 0.5, hueShift: 10 });
  assert.deepEqual(player.palette, ['teal']);
  assert.deepEqual(palettes, ['ocean']);
  // No palette function, or one with no answer: the template palette stays.
  assert.deepEqual(applyGroupingToPreviewSegments(makeSegments(), rg(looked)).find(segment => segment.layerId === layerId).palette, ['red']);
  assert.deepEqual(applyGroupingToPreviewSegments(makeSegments(), rg(looked), { paletteForPattern: () => null }).find(segment => segment.layerId === layerId).palette, ['red']);
});

test('preview: a mirror layer echoes the segment that renders its source', () => {
  // Wing (d) mirrors Core (c, then a reversed by its own play order); Core is a root player.
  let { state, layerId: core } = addLayer(fresh(), 'g1', { name: 'Core', refs: [stripRef('c'), stripRef('a')] });
  const wing = addLayer(state, 'g1', { name: 'Wing', refs: [stripRef('b'), stripRef('d')] });
  state = setLayerMirror(wing.state, 'g1', wing.layerId, core);
  const out = applyGroupingToPreviewSegments(makeSegments(), grouping(state));
  assert.deepEqual(out.map(segment => segment.id), [`layer:${core}`]);
  // Mirror line: b0 b1 d0 (3 positions) over a 7 pixel source line: positions 0, 3, 6 of [c0 c1 c2 c3 a0 a1 a2],
  // read in render (logical) order, before a's flip moves its colours.
  assert.deepEqual(out[0].echo, [
    { stripId: 'b', sourceLed: 0, ledIndex: 0 },
    { stripId: 'b', sourceLed: 1, ledIndex: 3 },
    { stripId: 'd', sourceLed: 0, ledIndex: 6 },
  ]);
});

test('preview: a mirror of a nested layer lands inside the bigger player, offset in its line', () => {
  const { state, top, mid } = nested();
  const wing = addLayer(state, 'g1', { name: 'Wing', refs: [stripRef('d')] });
  const linked = setLayerMirror(wing.state, 'g1', wing.layerId, mid);
  const out = applyGroupingToPreviewSegments(makeSegments(), grouping(linked));
  const player = out.find(segment => segment.layerId === top);
  // Top plays a (3), b (2), c (4); Mid is b then c, which is positions 3..8 of Top's line.
  assert.deepEqual(ids(player), ['a0', 'a1', 'a2', 'b0', 'b1', 'c0', 'c1', 'c2', 'c3']);
  assert.deepEqual(player.playbackOrder, [2, 1, 0, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(player.echo, [{ stripId: 'd', sourceLed: 0, ledIndex: 3 }]);
  // The mirror's own strip is drawn by no segment of its own.
  assert.equal(out.some(segment => segment.pixels.some(item => item.stripId === 'd')), false);

  // When the source is its own player, the echo lands on that player's segment at its own index.
  const lit = setLayerLook(linked, 'g1', mid, look('fire'));
  const split = applyGroupingToPreviewSegments(makeSegments(), rg(lit));
  const midSegment = split.find(segment => segment.layerId === mid);
  assert.deepEqual(ids(split.find(segment => segment.layerId === top)), ['a0', 'a1', 'a2']);
  assert.deepEqual(split.find(segment => segment.layerId === top).playbackOrder, [2, 1, 0]);
  assert.equal(split.find(segment => segment.layerId === top).echo, undefined);
  assert.deepEqual(midSegment.echo, [{ stripId: 'd', sourceLed: 0, ledIndex: 0 }]);
});

test('preview: a mirror pixel whose source is drawn by no segment is skipped', () => {
  const { state, layerId } = addLayer(fresh(), 'g1', { name: 'Core', refs: [stripRef('a')] });
  const wing = addLayer(state, 'g1', { name: 'Wing', refs: [stripRef('b')] });
  const linked = setLayerMirror(wing.state, 'g1', wing.layerId, layerId);
  // Strip a is hidden: no segment carries its pixels, so there is nothing to echo.
  const segments = makeSegments().filter(segment => segment.id !== 'sa');
  const out = applyGroupingToPreviewSegments(segments, grouping(linked));
  assert.deepEqual(out.map(segment => segment.id), ['sc', 'sd']);
});

test('a layer effect can be switched off and on without losing it, and a layer duplicates as structure', async () => {
  const { addLayer, setLayerLook, setLayerLookOn, duplicateLayer, compileGroupingMap, activeGrouping, normalizeGroupings, findLayer, playsOwnLook, resolvedActiveGrouping } = await import('./groupings.js');
  const strips = [['a', 3], ['b', 2], ['c', 4]].map(([id, pixelCount]) => ({ id, pixelCount }));
  let state = normalizeGroupings(null, strips);
  const top = addLayer(state, 'g1', { name: 'Tree', refs: ['strip:a', 'strip:b'] });
  const inner = addLayer(top.state, 'g1', { parentId: top.layerId, name: 'Core', refs: ['strip:b'] });
  state = setLayerLook(inner.state, 'g1', inner.layerId, { patternId: 'fire', speed: 0.5 });
  const lines = () => compileGroupingMap(resolvedActiveGrouping(state), strips).players.map(player => [player.name, player.runs.map(run => run.stripId), player.look?.patternId ?? null]);
  assert.deepEqual(lines(), [['Tree', ['a'], null], ['Core', ['b'], 'fire']]);
  // Off: the top layer plays it again; the pattern and its speed are still there.
  state = setLayerLookOn(state, 'g1', inner.layerId, false);
  assert.deepEqual(lines(), [['Tree', ['a', 'b'], null]]);
  assert.equal(findLayer(resolvedActiveGrouping(state), inner.layerId).look.speed, 0.5);
  assert.equal(playsOwnLook(findLayer(activeGrouping(state), inner.layerId)), false);
  assert.equal(normalizeGroupings(state, strips).groupings[0].layers[0].children.find(node => node.id === inner.layerId).lookOn, false);
  state = setLayerLookOn(state, 'g1', inner.layerId, true);
  assert.deepEqual(lines(), [['Tree', ['a'], null], ['Core', ['b'], 'fire']]);
  // Duplicate: same sublayers and patterns, no strips, set down right after, mirroring the original.
  const copy = duplicateLayer(state, 'g1', top.layerId, { mirror: true });
  const roots = activeGrouping(copy.state).layers;
  assert.deepEqual(roots.map(layer => layer.name), ['Tree', 'Tree copy']);
  assert.equal(roots[1].mirrorOf, top.layerId);
  assert.deepEqual(roots[1].children.map(node => [node.name, node.look?.swatchId, node.children.length]), [['Core', 'fire', 0]]);
  assert.notEqual(roots[1].children[0].id, inner.layerId);
  // Read back, the sibling link is wrapped in a Mirror group; reading again changes nothing more.
  const read = normalizeGroupings(copy.state, strips);
  assert.deepEqual(activeGrouping(read).layers.map(layer => [layer.effect, layer.children.map(node => node.name)]), [['mirror', ['Tree', 'Tree copy']]]);
  assert.deepEqual(normalizeGroupings(read, strips), read);
});

// ---- a single strip can take its own pattern

test('normalize: stripLooks keeps valid looks, drops invalid and dead-strip entries, is always an object', () => {
  const state = normalizeGroupings({ groupings: [{ id: 'g1', layers: [], stripLooks: {
    a: { patternId: 'fire' }, b: { patternId: '  ' }, gone: look('ocean'), c: 'nope',
  } }] }, strips);
  assert.deepEqual(grouping(state).stripLooks, { a: { swatchId: 'fire' } });
  // Without a strip list nothing can be called dead.
  assert.deepEqual(Object.keys(grouping(normalizeGroupings({ groupings: [{ id: 'g1', stripLooks: { gone: look('x') } }] })).stripLooks), ['gone']);
  assert.deepEqual(grouping(normalizeGroupings({ groupings: [{ id: 'g1', stripLooks: [1, 2] }] }, strips)).stripLooks, {});
  assert.deepEqual(grouping(normalizeGroupings({ groupings: [{ id: 'g1' }] }, strips)).stripLooks, {});
});

test('setStripLook sets, clears, refuses an invalid look; stripLookOf reads it', () => {
  const placed = addLayer(fresh(), 'g1', { refs: [stripRef('a')] });
  // Works for a strip in a layer and for one in no layer.
  let state = setStripLook(placed.state, 'g1', 'a', look('fire'));
  state = setStripLook(state, 'g1', 'd', look('ocean'));
  assert.deepEqual(stripLookOf(grouping(state), 'a'), stored('fire'));
  assert.deepEqual(stripLookOf(grouping(state), 'd'), stored('ocean'));
  assert.equal(stripLookOf(grouping(state), 'b'), null);
  assert.equal(stripLookOf(null, 'a'), null);
  // The original state was not touched.
  assert.equal(stripLookOf(grouping(placed.state), 'a'), null);
  // Invalid look: the very same state object comes back.
  assert.equal(setStripLook(state, 'g1', 'a', { patternId: '' }), state);
  assert.equal(setStripLook(state, 'g1', 'a', 5), state);
  // Clearing.
  const cleared = setStripLook(state, 'g1', 'a', null);
  assert.equal(stripLookOf(grouping(cleared), 'a'), null);
  assert.deepEqual(Object.keys(grouping(cleared).stripLooks), ['d']);
  // Unknown grouping changes nothing.
  assert.equal(setStripLook(state, 'nope', 'a', look('x')), state);
});

test('addGrouping copies stripLooks independently; insertStripAfter gives the new half the same look', () => {
  const { state } = nested();
  const looked = setStripLook(setStripLook(state, 'g1', 'b', look('fire')), 'g1', 'd', look('ocean'));
  const copy = addGrouping(looked, 'Two');
  assert.deepEqual(copy.groupings[1].stripLooks, copy.groupings[0].stripLooks);
  assert.notEqual(copy.groupings[1].stripLooks.b, copy.groupings[0].stripLooks.b);
  const edited = setStripLook(copy, 'g2', 'b', look('plasma'));
  assert.equal(stripLookOf(edited.groupings[0], 'b').swatchId, 'fire');
  assert.equal(stripLookOf(edited.groupings[1], 'b').swatchId, 'plasma');
  // Split b: the new half beside it plays the same pattern, in every grouping that had one.
  const split = insertStripAfter(copy, 'b', 'b2');
  assert.deepEqual(stripLookOf(split.groupings[0], 'b2'), stored('fire'));
  assert.deepEqual(stripLookOf(split.groupings[1], 'b2'), stored('fire'));
  assert.notEqual(split.groupings[0].stripLooks.b2, split.groupings[0].stripLooks.b);
  // An unplaced strip with a look passes it on too, without joining a layer.
  const unplaced = insertStripAfter(copy, 'd', 'd2');
  assert.deepEqual(stripLookOf(unplaced.groupings[0], 'd2'), stored('ocean'));
  assert.deepEqual(pick(unplaced.groupings[0].layers), pick(copy.groupings[0].layers));
  // A strip with no look passes nothing.
  assert.equal(stripLookOf(insertStripAfter(copy, 'a', 'a2').groupings[0], 'a2'), null);
});

test('compile: a strip with its own look leaves the layer line and becomes a strip player', () => {
  const layer = addLayer(fresh(), 'g1', { name: 'Row', refs: [stripRef('a'), stripRef('b'), stripRef('c')] });
  const state = setStripLook(layer.state, 'g1', 'b', look('fire'));
  const map = compileGroupingMap(rg(state), strips);
  assert.deepEqual(map.players.map(player => [player.layerId, player.runs.map(run => run.stripId), player.length]), [[layer.layerId, ['a', 'c'], 7]]);
  assert.deepEqual(map.stripPlayers, [{ stripId: 'b', look: resolved('fire'), count: 2 }]);
  assert.deepEqual(map.unsorted, ['d']);
  // The lines API says where it plays.
  assert.deepEqual(groupingLines(rg(state)).strips, [{ stripId: 'b', look: resolved('fire'), placed: true }]);
  // No own looks: nothing changes.
  assert.deepEqual(compileGroupingMap(grouping(layer.state), strips).stripPlayers, []);
  // Zero pixels and unknown strips are skipped.
  assert.deepEqual(compileGroupingMap(rg(state), [{ id: 'a', pixelCount: 3 }, { id: 'b', pixelCount: 0 }]).stripPlayers, []);
});

test('compile: inside a mirror layer a strip look is ignored, and the source line still has every strip', () => {
  const core = addLayer(fresh(), 'g1', { name: 'Core', refs: [stripRef('a'), stripRef('b')] });
  const wing = addLayer(core.state, 'g1', { name: 'Wing', refs: [stripRef('c'), stripRef('d')] });
  const linked = setLayerMirror(wing.state, 'g1', wing.layerId, core.layerId);
  const state = setStripLook(setStripLook(linked, 'g1', 'c', look('fire')), 'g1', 'b', look('ocean'));
  const map = compileGroupingMap(rg(state), strips);
  // c is inside the mirror: not a strip player. b is inside the source: it plays its own look.
  assert.deepEqual(map.stripPlayers.map(entry => entry.stripId), ['b']);
  assert.deepEqual(map.mirrors[0].runs.map(run => run.stripId), ['c', 'd']);
  // The mirror copies whatever the source's pixels show, so b is still in the source line.
  assert.deepEqual(map.mirrors[0].sourceRuns.map(run => run.stripId), ['a', 'b']);
  assert.deepEqual(map.players[0].runs.map(run => run.stripId), ['a']);
});

test('compile: a strip with a look and no layer is a strip player and still unsorted', () => {
  const state = setStripLook(fresh(), 'g1', 'd', look('ocean'));
  const map = compileGroupingMap(rg(state), strips);
  assert.deepEqual(map.stripPlayers, [{ stripId: 'd', look: resolved('ocean'), count: 1 }]);
  assert.deepEqual(map.unsorted, ['a', 'b', 'c', 'd']);
  assert.deepEqual(map.players, []);
  assert.deepEqual(groupingLines(rg(state)).strips, [{ stripId: 'd', look: resolved('ocean'), placed: false }]);
});

test('preview: a placed strip with its own look gets its own segment and the layer skips it', () => {
  const layer = addLayer(fresh(), 'g1', { name: 'Row', refs: [stripRef('a'), stripRef('b'), stripRef('c')] });
  const state = setStripLook(layer.state, 'g1', 'b', look('ocean'));
  const palettes = [];
  const out = applyGroupingToPreviewSegments(makeSegments(), rg(state), { paletteForPattern: patternId => { palettes.push(patternId); return ['teal']; } });
  assert.deepEqual(out.map(segment => segment.id), ['sd', `layer:${layer.layerId}`, 'strip:b']);
  assert.deepEqual(ids(out[1]), ['a0', 'a1', 'a2', 'c0', 'c1', 'c2', 'c3']);
  assert.deepEqual(out[1].playbackOrder, [2, 1, 0, 3, 4, 5, 6]);
  const own = out[2];
  assert.deepEqual(ids(own), ['b0', 'b1']);
  assert.deepEqual(own.pixels.map(item => item.index), [0, 1]);
  assert.deepEqual([own.patternId, own.sourcePatternId, own.speed, own.brightness], ['ocean', 'ocean', 2, 0.5]);
  assert.deepEqual(own.palette, ['teal']);
  assert.deepEqual(own.visualLook, { patternId: 'ocean', speed: 2, brightness: 0.5, hueShift: 10 });
  assert.deepEqual([own.run, own.playbackOrder, own.echo, own.label], [{ before: 0, length: 2 }, undefined, undefined, undefined]);
  assert.deepEqual(palettes, ['ocean']);
});

test('preview: an unplaced strip look overrides just that strip, even inside a shared segment', () => {
  const segments = [{ id: 'both', label: 'Both', patternId: 'fire', palette: ['red'], pixels: [pixel('a', 0), pixel('b', 0), pixel('b', 1)] }];
  const state = setStripLook(fresh(), 'g1', 'b', look('ocean'));
  const out = applyGroupingToPreviewSegments(segments, grouping(state), { resolvePatternId: id => `engine-${id}` });
  assert.deepEqual(out.map(segment => segment.id), ['both', 'strip:b']);
  assert.deepEqual(ids(out[0]), ['a0']);
  assert.deepEqual(out[0].pixels.map(item => item.index), [0]);
  assert.deepEqual(ids(out[1]), ['b0', 'b1']);
  assert.deepEqual([out[1].patternId, out[1].sourcePatternId, out[1].label], ['engine-ocean', 'ocean', 'Both']);
  // A segment holding only that strip is replaced outright.
  const whole = applyGroupingToPreviewSegments(makeSegments(), grouping(setStripLook(fresh(), 'g1', 'd', look('plasma'))));
  assert.deepEqual(whole.map(segment => segment.id), ['sa', 'sb', 'sc', 'strip:d']);
  assert.deepEqual(whole[0].pixels.map(item => item.stripId), ['a', 'a', 'a']);
  assert.equal(whole[3].patternId, 'plasma');
});

test('preview: nothing placed and no usable strip look returns the same array', () => {
  const segments = makeSegments();
  assert.equal(applyGroupingToPreviewSegments(segments, { layers: [], stripLooks: {} }), segments);
  assert.equal(applyGroupingToPreviewSegments(segments, { layers: [] }), segments);
  assert.equal(applyGroupingToPreviewSegments(segments, grouping(setStripLook(fresh(), 'g1', 'd', null))), segments);
  assert.notEqual(applyGroupingToPreviewSegments(segments, grouping(setStripLook(fresh(), 'g1', 'd', look('fire')))), segments);
});

test('preview: a mirror of a layer holding a strip with its own look echoes into the strip segment', () => {
  // Core plays c and, as its own player, b. Wing (a reversed by play order, then d) mirrors Core's whole line: c0 c1 c2 c3 b0 b1.
  let { state, layerId: core } = addLayer(fresh(), 'g1', { name: 'Core', refs: [stripRef('c'), stripRef('b')] });
  const wing = addLayer(state, 'g1', { name: 'Wing', refs: [stripRef('a'), stripRef('d')] });
  state = setStripLook(setLayerMirror(wing.state, 'g1', wing.layerId, core), 'g1', 'b', look('ocean'));
  const out = applyGroupingToPreviewSegments(makeSegments(), grouping(state));
  assert.deepEqual(out.map(segment => segment.id), [`layer:${core}`, 'strip:b']);
  assert.deepEqual(ids(out[0]), ['c0', 'c1', 'c2', 'c3']);
  // Wing line a0 a1 a2 d0 (4 positions) over 6 source positions: 0, 2, 3, 5 = c0, c2, c3, b1.
  // a is flipped, so as on the card its LEDs show that copy back to front:
  // a0 shows position 2 (c3), a1 position 1 (c2), a2 position 0 (c0).
  assert.deepEqual(out[0].echo, [
    { stripId: 'a', sourceLed: 0, ledIndex: 3 },
    { stripId: 'a', sourceLed: 1, ledIndex: 2 },
    { stripId: 'a', sourceLed: 2, ledIndex: 0 },
  ]);
  assert.deepEqual(out[1].echo, [{ stripId: 'd', sourceLed: 0, ledIndex: 1 }]);
});

// ---- patterns are global swatches (record version 3)

const v2look = (patternId, speed = 1, brightness = 1, hueShift = 0) => ({ patternId, speed, brightness, hueShift });
const v2record = layers => ({ version: 2, activeId: 'g1', groupings: [{ id: 'g1', layers, stripLooks: {} }] });
const rawLayer = (id, patternLook, stripId) => ({ id, name: id, mirrorOf: null, look: patternLook, children: [{ stripId }] });

// Two layers, a strip look and a second grouping, all on `fire` (as swatch ids).
function sharedFire() {
  const first = addLayer(fresh(), 'g1', { name: 'One', refs: [stripRef('a')] });
  const second = addLayer(first.state, 'g1', { name: 'Two', refs: [stripRef('b')] });
  let state = setLayerLook(second.state, 'g1', first.layerId, 'fire');
  state = setLayerLook(state, 'g1', second.layerId, 'fire');
  state = setStripLook(state, 'g1', 'd', 'fire');
  state = selectGrouping(addGrouping(state, 'Other'), 'g1'); // g2 copies the looks; g1 stays the one in view
  return { state, one: first.layerId, two: second.layerId };
}

test('migration: version 2 looks with default settings point at the built-in swatch and store nothing', () => {
  const state = normalizeGroupings(v2record([rawLayer('l1', v2look('fire'), 'a'), rawLayer('l2', v2look('fire'), 'b')]), strips);
  assert.equal(state.version, 3);
  assert.deepEqual(state.swatches, {});
  assert.deepEqual(grouping(state).layers.map(layer => layer.look), [{ swatchId: 'fire' }, { swatchId: 'fire' }]);
});

test('migration: the first non-default settings of a pattern become the built-in override', () => {
  const state = normalizeGroupings(v2record([rawLayer('l1', v2look('fire', 2, 0.5, 10), 'a'), rawLayer('l2', v2look('fire', 2, 0.5, 10), 'b')]), strips);
  assert.deepEqual(state.swatches, { fire: { patternId: 'fire', speed: 2, brightness: 0.5, hueShift: 10 } });
  assert.deepEqual(grouping(state).layers.map(layer => layer.look), [{ swatchId: 'fire' }, { swatchId: 'fire' }]);
  assert.deepEqual(rg(state).layers.map(layer => layer.look), [resolved('fire'), resolved('fire')]);
});

test('migration: a second different setting for the same pattern becomes a custom swatch and both layers keep their values', () => {
  const state = normalizeGroupings(v2record([
    rawLayer('l1', v2look('fire', 2, 0.5, 10), 'a'),
    rawLayer('l2', v2look('fire', 0.5, 1, 0), 'b'),
    rawLayer('l3', v2look('fire', 0.5, 1, 0), 'c'),
  ]), strips);
  assert.deepEqual(state.swatches.fire, { patternId: 'fire', speed: 2, brightness: 0.5, hueShift: 10 });
  assert.deepEqual(state.swatches.s1, { patternId: 'fire', name: 'fire 2', speed: 0.5, brightness: 1, hueShift: 0 });
  assert.deepEqual(grouping(state).layers.map(layer => layer.look.swatchId), ['fire', 's1', 's1']);
  assert.deepEqual(rg(state).layers.map(layer => [layer.look.patternId, layer.look.speed, layer.look.brightness, layer.look.hueShift]), [
    ['fire', 2, 0.5, 10], ['fire', 0.5, 1, 0], ['fire', 0.5, 1, 0],
  ]);
  // A third kind takes the next free name.
  const third = normalizeGroupings(v2record([
    rawLayer('l1', v2look('fire', 2), 'a'), rawLayer('l2', v2look('fire', 3), 'b'), rawLayer('l3', v2look('fire', 4), 'c'),
  ]), strips);
  assert.deepEqual(customSwatches(third).map(entry => entry.name), ['fire 2', 'fire 3']);
});

test('migration: default-looking layers keep playing the defaults when another layer uses non-default settings', () => {
  // Making the built-in carry speed 2 would silently change the default layer.
  const state = normalizeGroupings(v2record([rawLayer('l1', v2look('fire'), 'a'), rawLayer('l2', v2look('fire', 2), 'b')]), strips);
  assert.deepEqual(rg(state).layers.map(layer => layer.look.speed), [1, 2]);
  assert.equal(state.swatches.fire, undefined);
});

test('migration: strip looks join the same swatches as layer looks', () => {
  const raw = v2record([rawLayer('l1', v2look('fire', 2), 'a')]);
  raw.groupings[0].stripLooks = { b: v2look('fire', 2), c: v2look('fire', 3) };
  const state = normalizeGroupings(raw, strips);
  assert.deepEqual(grouping(state).stripLooks, { b: { swatchId: 'fire' }, c: { swatchId: 's1' } });
  assert.deepEqual(rg(state).stripLooks.c.speed, 3);
});

test('normalize: a look naming a custom swatch that does not exist is dropped; empty swatch entries and extra keys are dropped', () => {
  const state = normalizeGroupings({ version: 3, groupings: [{ id: 'g1', layers: [
    { id: 'l1', look: { swatchId: 's7' }, lookOn: false, children: [] },
    { id: 'l2', look: { swatchId: 's1', extra: 1 }, children: [] },
  ], stripLooks: { a: { swatchId: 's9' }, b: { swatchId: 'plasma' } } }],
  swatches: { s1: { patternId: 'fire', name: 'Slow', speed: 0.5, junk: true }, s2: { patternId: '  ' }, fire: { patternId: 'fire', speed: 1 } } }, strips);
  assert.deepEqual(grouping(state).layers.map(layer => layer.look), [null, { swatchId: 's1' }]);
  assert.equal('lookOn' in grouping(state).layers[0], false);
  assert.deepEqual(grouping(state).stripLooks, { b: { swatchId: 'plasma' } });
  assert.deepEqual(state.swatches, { s1: { patternId: 'fire', name: 'Slow', speed: 0.5, brightness: 1, hueShift: 0 } });
  // The effect-off flag survives for a look that resolves.
  const off = normalizeGroupings({ groupings: [{ id: 'g1', layers: [{ id: 'l1', look: { swatchId: 'fire' }, lookOn: false, children: [] }] }] });
  assert.equal(grouping(off).layers[0].lookOn, false);
});

test('updateSwatch on a built-in changes every layer and strip using it, in every grouping', () => {
  const { state, one } = sharedFire();
  const edited = updateSwatch(state, 'fire', { speed: 3, hueShift: 40 });
  for (const item of edited.groupings) {
    const resolvedGrouping = resolveGrouping(edited, item);
    assert.deepEqual(resolvedGrouping.stripLooks.d, { swatchId: 'fire', patternId: 'fire', speed: 3, brightness: 1, hueShift: 40 });
    assert.deepEqual(resolvedGrouping.layers.map(layer => layer.look.speed), [3, 3]);
  }
  assert.equal(swatchOf(edited, 'fire').changed, true);
  assert.deepEqual(swatchUsage(edited, 'fire'), { layers: 4, strips: 2 });
  // Nothing stored on the users changed.
  assert.deepEqual(findLayer(edited.groupings[0], one).look, { swatchId: 'fire' });
  assert.deepEqual(edited.groupings[1].layers.map(layer => layer.look), [{ swatchId: 'fire' }, { swatchId: 'fire' }]);
});

test('updateSwatch: an override equal to the defaults disappears; no change and unknown custom ids return the same state', () => {
  const edited = updateSwatch(fresh(), 'fire', { speed: 2 });
  assert.deepEqual(edited.swatches, { fire: { patternId: 'fire', speed: 2, brightness: 1, hueShift: 0 } });
  const back = updateSwatch(edited, 'fire', { speed: 1 });
  assert.deepEqual(back.swatches, {});
  assert.equal(updateSwatch(back, 'fire', { speed: 1 }), back);
  assert.equal(updateSwatch(edited, 'fire', { speed: 2 }), edited);
  assert.equal(updateSwatch(edited, 's4', { speed: 2 }), edited);
  assert.equal(updateSwatch(edited, 'fire', { speed: 'fast', brightness: NaN }), edited);
  // A built-in cannot be renamed; a custom swatch can.
  assert.equal(updateSwatch(edited, 'fire', { name: 'Nope' }), edited);
  const { state: withCopy, swatchId } = duplicateSwatch(edited, 'fire');
  assert.equal(swatchOf(updateSwatch(withCopy, swatchId, { name: ' Embers ' }), swatchId).name, 'Embers');
});

test('duplicateSwatch: a named, independent copy', () => {
  const { state, one } = sharedFire();
  const tuned = updateSwatch(state, 'fire', { speed: 2 });
  const first = duplicateSwatch(tuned, 'fire');
  assert.equal(first.swatchId, 's1');
  assert.deepEqual(swatchOf(first.state, 's1'), { id: 's1', patternId: 'fire', name: 'fire copy', speed: 2, brightness: 1, hueShift: 0, custom: true, changed: true });
  const second = duplicateSwatch(first.state, 'fire');
  assert.equal(swatchOf(second.state, second.swatchId).name, 'fire copy 2');
  const third = duplicateSwatch(second.state, 's1');
  assert.equal(swatchOf(third.state, third.swatchId).name, 'fire copy copy');
  assert.equal(swatchOf(duplicateSwatch(third.state, 's1', '  Mine ').state, 's4').name, 'Mine');
  assert.deepEqual(duplicateSwatch(tuned, 's9'), { state: tuned, swatchId: null });
  // Editing the copy leaves every user of the original alone.
  const point = setLayerLook(first.state, 'g1', one, first.swatchId);
  const edited = updateSwatch(point, first.swatchId, { speed: 5, brightness: 0.2 });
  assert.equal(findLayer(rg(edited), one).look.speed, 5);
  assert.deepEqual(rg(edited).stripLooks.d, { swatchId: 'fire', patternId: 'fire', speed: 2, brightness: 1, hueShift: 0 });
  assert.equal(swatchOf(edited, 'fire').speed, 2);
  assert.deepEqual(customSwatches(second.state).map(entry => entry.id), ['s1', 's2']);
});

test('removeSwatch: a custom swatch repoints every user to its built-in; a built-in resets to defaults', () => {
  const { state, one, two } = sharedFire();
  const { state: withCopy, swatchId } = duplicateSwatch(updateSwatch(state, 'fire', { speed: 2 }), 'fire');
  let point = setLayerLook(withCopy, 'g1', one, swatchId);
  point = setStripLook(point, 'g2', 'd', swatchId);
  assert.deepEqual(swatchUsage(point, swatchId), { layers: 1, strips: 1 });
  const removed = removeSwatch(point, swatchId);
  assert.equal(swatchOf(removed, swatchId), null);
  assert.deepEqual(findLayer(removed.groupings[0], one).look, { swatchId: 'fire' });
  assert.deepEqual(removed.groupings[1].stripLooks.d, { swatchId: 'fire' });
  assert.deepEqual(swatchUsage(removed, swatchId), { layers: 0, strips: 0 });
  assert.equal(findLayer(removed.groupings[0], two).look.swatchId, 'fire');
  // Built-in: the override goes, users stay.
  const reset = removeSwatch(removed, 'fire');
  assert.deepEqual(reset.swatches, {});
  assert.equal(removeSwatch(reset, 'fire'), reset);
  assert.equal(removeSwatch(reset, 's9'), reset);
  assert.equal(rg(reset).layers[0].look.speed, 1);
});

test('swatchUsage counts layers and strips across every grouping', () => {
  const { state } = sharedFire();
  assert.deepEqual(swatchUsage(state, 'fire'), { layers: 4, strips: 2 });
  assert.deepEqual(swatchUsage(state, 'ocean'), { layers: 0, strips: 0 });
});

test('setLayerLook / setStripLook: old shape with settings becomes a global edit of that swatch', () => {
  const { state, one } = sharedFire();
  const next = setLayerLook(state, 'g1', one, { patternId: 'fire', speed: 4 });
  assert.deepEqual(next.swatches, { fire: { patternId: 'fire', speed: 4, brightness: 1, hueShift: 0 } });
  // Everyone using fire follows, including the strip look and the other grouping.
  assert.equal(resolveGrouping(next, next.groupings[1]).stripLooks.d.speed, 4);
  assert.equal(rg(next).layers[1].look.speed, 4);
  // Only the settings that differ are applied; giving the current ones changes nothing else.
  assert.deepEqual(setLayerLook(next, 'g1', one, { patternId: 'fire', speed: 4 }).swatches, next.swatches);
  // Without settings it only points.
  const plain = setStripLook(state, 'g1', 'a', { patternId: 'ocean' });
  assert.deepEqual(plain.swatches, {});
  assert.deepEqual(stripLookOf(grouping(plain), 'a'), { swatchId: 'ocean' });
});

test('setLayerLook / setStripLook accept null, a swatch id string and { swatchId }; unknown ids are refused', () => {
  const { state, one } = sharedFire();
  const { state: withCopy, swatchId } = duplicateSwatch(state, 'fire');
  const byString = setLayerLook(withCopy, 'g1', one, swatchId);
  assert.deepEqual(findLayer(grouping(byString), one).look, { swatchId });
  const byObject = setStripLook(byString, 'g1', 'a', { swatchId });
  assert.deepEqual(stripLookOf(grouping(byObject), 'a'), { swatchId });
  assert.equal(findLayer(grouping(setLayerLook(byObject, 'g1', one, null)), one).look, null);
  assert.equal(stripLookOf(grouping(setStripLook(byObject, 'g1', 'a', null)), 'a'), null);
  assert.equal(setLayerLook(withCopy, 'g1', one, 's9'), withCopy);
  assert.equal(setLayerLook(withCopy, 'g1', one, { swatchId: 's9' }), withCopy);
  assert.equal(setStripLook(withCopy, 'g1', 'a', ''), withCopy);
  assert.equal(setLayerLook(withCopy, 'g1', 'nope', 'fire'), withCopy);
  assert.equal(setLayerLook(withCopy, 'zzz', one, 'fire'), withCopy);
});

test('resolveLook and resolvedActiveGrouping give full values; a look that does not resolve is dropped', () => {
  const { state, one } = sharedFire();
  const tuned = updateSwatch(state, 'fire', { brightness: 0.4 });
  assert.deepEqual(resolveLook(tuned, { swatchId: 'fire' }), { swatchId: 'fire', patternId: 'fire', speed: 1, brightness: 0.4, hueShift: 0 });
  assert.deepEqual(resolveLook(tuned, 'fire'), resolveLook(tuned, { swatchId: 'fire' }));
  assert.equal(resolveLook(tuned, null), null);
  assert.equal(resolveLook(tuned, { swatchId: 's3' }), null);
  assert.equal(findLayer(resolvedActiveGrouping(tuned), one).look.brightness, 0.4);
  // The stored grouping is untouched.
  assert.deepEqual(findLayer(grouping(tuned), one).look, { swatchId: 'fire' });
  const dead = { ...tuned, groupings: [{ ...tuned.groupings[0], layers: [{ ...tuned.groupings[0].layers[0], look: { swatchId: 's3' }, lookOn: false }], stripLooks: { d: { swatchId: 's3' } } }] };
  const out = resolveGrouping(dead, dead.groupings[0]);
  assert.equal(out.layers[0].look, null);
  assert.equal('lookOn' in out.layers[0], false);
  assert.deepEqual(out.stripLooks, {});
});

test('compile and lines tolerate an unresolved look: it counts as a look and its pattern is the swatch id', () => {
  const layer = addLayer(fresh(), 'g1', { name: 'Row', refs: [stripRef('a'), stripRef('b')] });
  const state = setStripLook(setLayerLook(layer.state, 'g1', layer.layerId, 'fire'), 'g1', 'b', 'ocean');
  const map = compileGroupingMap(grouping(state), strips);
  assert.deepEqual(map.players[0].look, { swatchId: 'fire', patternId: 'fire', speed: 1, brightness: 1, hueShift: 0 });
  assert.deepEqual(map.players[0].runs.map(run => run.stripId), ['a']);
  assert.deepEqual(map.stripPlayers.map(entry => [entry.stripId, entry.look.patternId]), [['b', 'ocean']]);
});

test('preview: a layer pointing at a custom swatch renders with that swatch\'s pattern, speed and brightness', () => {
  const layer = addLayer(fresh(), 'g1', { name: 'Lit', refs: [stripRef('a'), stripRef('b')] });
  let state = duplicateSwatch(updateSwatch(layer.state, 'ocean', { speed: 9 }), 'ocean', 'Slow ocean');
  const id = state.swatchId;
  state = updateSwatch(state.state, id, { speed: 0.25, brightness: 0.3 });
  state = setLayerLook(state, 'g1', layer.layerId, id);
  const asked = [];
  const out = applyGroupingToPreviewSegments(makeSegments(), resolvedActiveGrouping(state), { paletteForPattern: patternId => { asked.push(patternId); return ['teal']; } });
  const player = out.find(segment => segment.layerId === layer.layerId);
  assert.deepEqual([player.patternId, player.sourcePatternId, player.speed, player.brightness], ['ocean', 'ocean', 0.25, 0.3]);
  assert.deepEqual(player.palette, ['teal']);
  assert.deepEqual(asked, ['ocean']);
  assert.deepEqual(player.visualLook, { glow: 1, patternId: 'ocean', speed: 0.25, brightness: 0.3, hueShift: 0 });
  // The built-in it was copied from is unchanged.
  assert.equal(swatchOf(state, 'ocean').speed, 9);
});

test('groupingsAreEmpty is false when only a swatch override exists', () => {
  assert.equal(groupingsAreEmpty(fresh()), true);
  assert.equal(groupingsAreEmpty(updateSwatch(fresh(), 'fire', { speed: 2 })), false);
  assert.equal(groupingsAreEmpty(duplicateSwatch(fresh(), 'fire').state), false);
});

test('the record normalises to itself, and duplicating a layer or grouping copies swatch pointers', () => {
  const { state, one } = sharedFire();
  const tuned = duplicateSwatch(updateSwatch(state, 'fire', { speed: 2 }), 'fire').state;
  assert.deepEqual(normalizeGroupings(tuned, strips), tuned);
  const copy = duplicateLayer(setLayerLook(tuned, 'g1', one, 's1'), 'g1', one);
  const copied = grouping(copy.state).layers.find(layer => layer.id === copy.layerId);
  assert.deepEqual(copied.look, { swatchId: 's1' });
  assert.deepEqual(swatchUsage(copy.state, 's1'), { layers: 2, strips: 0 });
});

test('addBlankGrouping adds an empty arrangement, makes it active and leaves the others alone', () => {
  const state = addLayer(fresh(), 'g1', { name: 'Top', refs: [stripRef('a')] }).state;
  const blank = addBlankGrouping(state, '  By GPIO 2 ');
  assert.equal(blank.groupings.length, 2);
  assert.equal(blank.activeId, blank.groupings[1].id);
  assert.deepEqual(blank.groupings[1], { id: blank.groupings[1].id, name: 'By GPIO 2', seeded: false, layers: [], stripLooks: {} });
  assert.equal(blank.groupings[0], state.groupings[0]);
  assert.equal(addBlankGrouping(blank).groupings[2].name, 'Arrangement 3');
});

test('addBlankGrouping can be seeded once, as one new arrangement', () => {
  const blank = addBlankGrouping(fresh(), 'By GPIO');
  const seeded = seedGrouping(blank, blank.activeId, [{ name: 'GPIO 1', stripIds: ['a', 'b'] }, { name: 'GPIO 2', stripIds: ['c'] }]);
  assert.deepEqual(pick(grouping(seeded).layers), [['GPIO 1', ['a', 'b']], ['GPIO 2', ['c']]]);
  assert.equal(grouping(seeded).seeded, true);
  assert.equal(seeded.groupings[0].layers.length, 0);
});

test('releaseNodes: a layer and a strip go up one level, right after their parent', () => {
  const { state, top, mid } = nested();
  // Top[ a, Mid[ b, Deep[ c ] ] ]: release Deep out of Mid, then b out of Mid.
  const out = releaseNodes(state, 'g1', [layerRef(findLayer(grouping(state), mid).children[1].id)]);
  assert.deepEqual(shape(out), [['Top', ['a', ['Mid', ['b']], ['Deep', ['c']]]]]);
  const again = releaseNodes(out, 'g1', [stripRef('b')]);
  assert.deepEqual(shape(again), [['Top', ['a', ['Mid', []], 'b', ['Deep', ['c']]]]]);
  assert.equal(parentOf(grouping(again), top), null);
});

test('releaseNodes: a strip leaving a top layer becomes unsorted; rows with no parent do nothing', () => {
  const { state, top } = nested();
  const out = releaseNodes(state, 'g1', [stripRef('a')]);
  assert.deepEqual(shape(out), [['Top', [['Mid', ['b', ['Deep', ['c']]]]]]]);
  assert.ok(unsortedStripIds(grouping(out), strips).includes('a'));
  assert.equal(releaseNodes(state, 'g1', [layerRef(top)]), state);
  assert.equal(releaseNodes(state, 'g1', [stripRef('d')]), state);
});

test('releaseNodes: rows from different parents each land after their own parent', () => {
  const { state } = nested();
  const out = releaseNodes(state, 'g1', [stripRef('b'), stripRef('c')]);
  assert.deepEqual(shape(out), [['Top', ['a', ['Mid', [['Deep', []], 'c']], 'b']]]);
});

// ---- mirror direction

function twoLayers() {
  const a = addLayer(fresh(), 'g1', { name: 'Left', refs: [stripRef('a')] });
  const b = addLayer(a.state, 'g1', { name: 'Right', refs: [stripRef('c')] });
  return { state: b.state, left: a.layerId, right: b.layerId };
}

test('mirrorFlip: the key exists only when true, only on a mirror layer', () => {
  const { state, left, right } = twoLayers();
  assert.equal('mirrorFlip' in findLayer(grouping(state), right), false);
  const plain = setLayerMirror(state, 'g1', right, left);
  assert.equal('mirrorFlip' in findLayer(grouping(plain), right), false);
  const flipped = setLayerMirror(state, 'g1', right, left, { flip: true });
  assert.equal(findLayer(grouping(flipped), right).mirrorFlip, true);
  assert.equal('mirrorFlip' in findLayer(grouping(flipped), left), false);
  // A flag on a layer with no valid mirror is dropped on read.
  const raw = JSON.parse(JSON.stringify(flipped));
  raw.groupings[0].layers.find(layer => layer.id === left).mirrorFlip = true;
  const read = normalizeGroupings(raw, strips);
  assert.equal('mirrorFlip' in findLayer(grouping(read), left), false);
  assert.equal(findLayer(grouping(read), right).mirrorFlip, true);
  raw.groupings[0].layers.find(layer => layer.id === right).mirrorOf = 'l99';
  assert.equal('mirrorFlip' in findLayer(grouping(normalizeGroupings(raw, strips)), right), false);
});

test('setLayerMirror: flip option sets, clears, and clearing the mirror clears the flag', () => {
  const { state, left, right } = twoLayers();
  const flipped = setLayerMirror(state, 'g1', right, left, { flip: true });
  assert.equal(findLayer(grouping(flipped), right).mirrorFlip, true);
  const back = setLayerMirror(flipped, 'g1', right, left, { flip: false });
  assert.equal('mirrorFlip' in findLayer(grouping(back), right), false);
  assert.equal(findLayer(grouping(back), right).mirrorOf, left);
  const kept = setLayerMirror(flipped, 'g1', right, left);
  assert.equal('mirrorFlip' in findLayer(grouping(kept), right), false, 'a call without options means no flip');
  const cleared = setLayerMirror(flipped, 'g1', right, null);
  const layer = findLayer(grouping(cleared), right);
  assert.deepEqual([layer.mirrorOf, 'mirrorFlip' in layer], [null, false]);
  // Giving the layer its own look also ends the mirror and the flag.
  const looked = setLayerLook(flipped, 'g1', right, look('fire'));
  assert.equal('mirrorFlip' in findLayer(grouping(looked), right), false);
});

test('setLayerMirrorFlip: identity when unchanged or not a mirror', () => {
  const { state, left, right } = twoLayers();
  assert.equal(setLayerMirrorFlip(state, 'g1', right, true), state, 'not a mirror');
  const linked = setLayerMirror(state, 'g1', right, left);
  assert.equal(setLayerMirrorFlip(linked, 'g1', right, false), linked);
  assert.equal(setLayerMirrorFlip(linked, 'g1', 'l99', true), linked);
  const on = setLayerMirrorFlip(linked, 'g1', right, true);
  assert.equal(findLayer(grouping(on), right).mirrorFlip, true);
  assert.equal(setLayerMirrorFlip(on, 'g1', right, true), on);
  const off = setLayerMirrorFlip(on, 'g1', right, false);
  assert.equal('mirrorFlip' in findLayer(grouping(off), right), false);
});

test('mirrorFlip: removing the source drops it; duplicateLayer passes it through', () => {
  const { state, left, right } = twoLayers();
  const flipped = setLayerMirror(state, 'g1', right, left, { flip: true });
  const gone = removeLayer(flipped, 'g1', left);
  const layer = findLayer(grouping(gone), right);
  assert.deepEqual([layer.mirrorOf, 'mirrorFlip' in layer], [null, false]);
  const dup = duplicateLayer(state, 'g1', left, { mirror: true, flip: true });
  assert.equal(findLayer(grouping(dup.state), dup.layerId).mirrorFlip, true);
  const plain = duplicateLayer(state, 'g1', left, { mirror: true });
  assert.equal('mirrorFlip' in findLayer(grouping(plain.state), plain.layerId), false);
  // Duplicating a flipped mirror makes a plain copy, not a flipped mirror.
  const again = duplicateLayer(flipped, 'g1', right);
  assert.equal('mirrorFlip' in findLayer(grouping(again.state), again.layerId), false);
});

test('compileGroupingMap: mirrors carry flip; an arrangement copy keeps it', () => {
  const { state, left, right } = twoLayers();
  const flipped = setLayerMirror(state, 'g1', right, left, { flip: true });
  assert.equal(compileGroupingMap(grouping(flipped), strips).mirrors[0].flip, true);
  assert.equal(compileGroupingMap(grouping(setLayerMirror(state, 'g1', right, left)), strips).mirrors[0].flip, false);
  assert.equal(groupingLines(grouping(flipped)).mirrors[0].flip, true);
  const copied = addGrouping(flipped, 'Copy');
  const layers = grouping(copied).layers;
  assert.equal(layers.find(layer => layer.name === 'Right').mirrorFlip, true);
  assert.equal(compileGroupingMap(grouping(copied), strips).mirrors[0].flip, true);
});

test('preview: a flipped mirror echoes the source from its other end', () => {
  const four = [{ id: 's', pixelCount: 4 }, { id: 't', pixelCount: 4 }];
  const segs = () => ['s', 't'].map(id => ({
    id: `seg-${id}`, pixels: [0, 1, 2, 3].map(sourceLed => ({ stripId: id, sourceLed, index: sourceLed })),
  }));
  const base = normalizeGroupings(null, four);
  const src = addLayer(base, 'g1', { name: 'Src', refs: [stripRef('s')] });
  const dst = addLayer(src.state, 'g1', { name: 'Dst', refs: [stripRef('t')] });
  const echoes = flip => {
    const state = setLayerMirror(dst.state, 'g1', dst.layerId, src.layerId, { flip });
    const out = applyGroupingToPreviewSegments(segs(), grouping(state));
    return out.find(segment => segment.layerId === src.layerId).echo.map(entry => [entry.sourceLed, entry.ledIndex]);
  };
  assert.deepEqual(echoes(false), [[0, 0], [1, 1], [2, 2], [3, 3]]);
  assert.deepEqual(echoes(true), [[0, 3], [1, 2], [2, 1], [3, 0]]);
});

// ---- mirror halves

function wholeLayer() {
  const made = addLayer(fresh(), 'g1', { name: 'Whole', refs: ['a', 'b', 'c', 'd'].map(stripRef) });
  return { state: made.state, layer: made.layerId };
}

test('mirrorLayerHalves splits a layer into two sublayers and links the second to the first', () => {
  const { state, layer } = wholeLayer();
  const out = mirrorLayerHalves(state, 'g1', layer, { first: ['c', 'a'], second: ['b'], flip: true });
  assert.notEqual(out.state, state);
  assert.deepEqual(shape(out.state), [['Whole', [['Whole', [['Left', ['c', 'a']], ['Right', ['b']]]], 'd']]]);
  const right = findLayer(grouping(out.state), out.secondId);
  assert.equal(right.mirrorOf, out.firstId);
  assert.equal(right.mirrorFlip, true);
  assert.equal(findLayer(grouping(out.state), out.firstId).mirrorOf, null);
  assert.equal(new Set([layer, out.firstId, out.secondId]).size, 3);
  assert.deepEqual(normalizeGroupings(out.state, strips), out.state);
});

test('mirrorLayerHalves names the halves, and leaves out the flip when not asked', () => {
  const { state, layer } = wholeLayer();
  const out = mirrorLayerHalves(state, 'g1', layer, { first: ['a'], second: ['d'], names: ['Top', 'Bottom'] });
  assert.deepEqual(shape(out.state), [['Whole', [['Whole', [['Top', ['a']], ['Bottom', ['d']]]], 'b', 'c']]]);
  assert.equal('mirrorFlip' in findLayer(grouping(out.state), out.secondId), false);
});

test('mirrorLayerHalves takes strips from nested layers and keeps their own looks', () => {
  const { state, top, mid } = nested();
  const looked = setStripLook(state, 'g1', 'c', look('plasma'));
  const out = mirrorLayerHalves(looked, 'g1', top, { first: ['a'], second: ['c'] });
  assert.deepEqual(stripIdsIn(findLayer(grouping(out.state), out.secondId)), ['c']);
  assert.deepEqual(stripIdsIn(findLayer(grouping(out.state), mid)), ['b']);
  assert.ok(stripLookOf(grouping(out.state), 'c'));
});

test('mirrorLayerHalves changes nothing for a missing layer, a mirror, or an empty side', () => {
  const { state, layer } = wholeLayer();
  const none = out => { assert.equal(out.state, state); assert.equal(out.firstId, null); assert.equal(out.secondId, null); };
  none(mirrorLayerHalves(state, 'g1', 'nope', { first: ['a'], second: ['b'] }));
  none(mirrorLayerHalves(state, 'g1', layer, { first: [], second: ['b'] }));
  none(mirrorLayerHalves(state, 'g1', layer, { first: ['a'], second: [] }));
  none(mirrorLayerHalves(state, 'g1', layer, { first: ['a'], second: ['zzz'] }));
  none(mirrorLayerHalves(state, 'g1', layer, { first: ['a'], second: ['a'] }));
  const src = addLayer(state, 'g1', { name: 'Src' });
  const linked = setLayerMirror(src.state, 'g1', layer, src.layerId);
  assert.equal(findLayer(grouping(linked), layer).mirrorOf, src.layerId);
  const refused = mirrorLayerHalves(linked, 'g1', layer, { first: ['a'], second: ['b'] });
  assert.equal(refused.state, linked);
  assert.equal(refused.firstId, null);
});

// ---- Mirror groups

// A Mirror group of two sides (a | b) at the root; `c` and `d` stay unsorted.
function twoSides() {
  const made = addMirrorGroup(fresh(), 'g1', [stripRef('a'), stripRef('b')], { stripNames: { a: 'Left', b: 'Right' } });
  const group = findLayer(grouping(made.state), made.layerId);
  const [source, copy] = group.children;
  return { state: made.state, group: made.layerId, source: source.id, copy: copy.id };
}

test('addMirrorGroup wraps strips as sides: the first plays, the rest copy it', () => {
  const { state, group, source, copy } = twoSides();
  assert.equal(findLayer(grouping(state), group).effect, 'mirror');
  assert.equal(findLayer(grouping(state), group).name, 'Mirror');
  assert.deepEqual(shape(state), [['Mirror', [['Left', ['a']], ['Right', ['b']]]]]);
  assert.equal(findLayer(grouping(state), source).mirrorOf, null);
  assert.equal(findLayer(grouping(state), copy).mirrorOf, source);
  assert.deepEqual(normalizeGroupings(state, strips), state);
});

test('addMirrorGroup with layers keeps them, takes the first one\'s place, and refuses bad refs', () => {
  let state = fresh();
  const one = addLayer(state, 'g1', { name: 'One', refs: [stripRef('a')] });
  const mid = addLayer(one.state, 'g1', { name: 'Mid', refs: [stripRef('b')] });
  const two = addLayer(mid.state, 'g1', { name: 'Two', refs: [stripRef('c')] });
  const out = addMirrorGroup(two.state, 'g1', [layerRef(one.layerId), layerRef(two.layerId)], { name: 'Pair' });
  assert.deepEqual(shape(out.state), [['Pair', [['One', ['a']], ['Two', ['c']]]], ['Mid', ['b']]]);
  assert.equal(findLayer(grouping(out.state), two.layerId).mirrorOf, one.layerId);
  // A copy inside a group cannot be wrapped again, nor can a layer with one of its own descendants.
  assert.equal(addMirrorGroup(out.state, 'g1', [layerRef(two.layerId)]).layerId, null);
  assert.equal(addMirrorGroup(out.state, 'g1', [layerRef(out.layerId), layerRef(one.layerId)]).layerId, null);
  assert.equal(addMirrorGroup(out.state, 'g1', [layerRef(out.layerId), stripRef('a')]).layerId, null);
  assert.equal(addMirrorGroup(out.state, 'g1', [layerRef(two.layerId)]).state, out.state);
  // Nothing selected: an empty group at the root.
  const empty = addMirrorGroup(state, 'g1', []);
  assert.deepEqual(shape(empty.state), [['Mirror', []]]);
  assert.equal(addMirrorGroup(state, 'nope', []).layerId, null);
});

test('addMirrorGroup puts the group where the first ref was, inside a shared parent', () => {
  const { state, top, mid } = nested();
  const out = addMirrorGroup(state, 'g1', [stripRef('a'), layerRef(mid)]);
  assert.deepEqual(shape(out.state), [['Top', [['Mirror', [['Side 1', ['a']], ['Mid', ['b', ['Deep', ['c']]]]]]]]]);
  assert.equal(parentOf(grouping(out.state), out.layerId).id, top);
});

test('a Mirror group keeps its links in step: reorder, a third side, a look on the group', () => {
  const { state, group, source, copy } = twoSides();
  // Reorder: the second side leads, so the old source becomes the copy.
  const swapped = moveNodes(state, 'g1', [layerRef(copy)], { parentId: group, beforeRef: layerRef(source) });
  assert.equal(findLayer(grouping(swapped), copy).mirrorOf, null);
  assert.equal(findLayer(grouping(swapped), source).mirrorOf, copy);
  // A third side joins as another copy of the lead.
  const third = addLayer(swapped, 'g1', { parentId: group, name: 'Back', refs: [stripRef('c')] });
  assert.equal(findLayer(grouping(third.state), third.layerId).mirrorOf, copy);
  // A look set on the group lands on the source and clears from the group.
  const looked = setLayerLook(third.state, 'g1', group, look('fire'));
  assert.deepEqual(findLayer(grouping(looked), copy).look, stored('fire'));
  assert.equal(findLayer(grouping(looked), group).look, null);
  // A look set on a copy goes to the source too.
  const viaCopy = setLayerLook(third.state, 'g1', source, look('ocean'));
  assert.deepEqual(findLayer(grouping(viaCopy), copy).look, stored('ocean'));
  assert.equal(findLayer(grouping(viaCopy), source).look, null);
  // A group look written straight into a record moves to the source on sync.
  const raw = JSON.parse(JSON.stringify(state));
  findLayer(raw.groupings[0], group).look = { swatchId: 'fire' };
  const moved = syncMirrorGroups(raw.groupings[0].layers);
  assert.equal(findLayer({ layers: moved }, group).look, null);
  assert.deepEqual(findLayer({ layers: moved }, source).look, { swatchId: 'fire' });
});

test('syncMirrorGroups hands back the same array when nothing changes, and keeps a copy\'s direction', () => {
  const { state, group, source, copy } = twoSides();
  const layers = grouping(state).layers;
  assert.equal(syncMirrorGroups(layers), layers);
  const flipped = setLayerMirrorFlip(state, 'g1', copy, true);
  assert.equal(findLayer(grouping(flipped), copy).mirrorFlip, true);
  assert.equal(syncMirrorGroups(grouping(flipped).layers), grouping(flipped).layers);
  // A new link drops the old direction.
  const relinked = moveNodes(flipped, 'g1', [layerRef(copy)], { parentId: group, beforeRef: layerRef(source) });
  assert.equal(findLayer(grouping(relinked), source).mirrorFlip, undefined);
  assert.equal(syncMirrorGroups([]).length, 0);
  assert.equal(isMirrorGroup(findLayer(grouping(state), group)), true);
});

test('strips cannot be moved straight into a Mirror group; layers can', () => {
  const { state, group } = twoSides();
  assert.equal(canMoveNodes(grouping(state), [stripRef('c')], { parentId: group }), false);
  assert.equal(moveNodes(state, 'g1', [stripRef('c')], { parentId: group }), state);
  const made = addLayer(state, 'g1', { name: 'Loose' });
  assert.equal(canMoveNodes(grouping(made.state), [layerRef(made.layerId)], { parentId: group }), true);
  const moved = moveNodes(made.state, 'g1', [layerRef(made.layerId)], { parentId: group });
  assert.equal(findLayer(grouping(moved), made.layerId).mirrorOf != null, true);
  // A new layer inside the group may take strips: they sit in the new side.
  const inside = addLayer(state, 'g1', { parentId: group, name: 'Back', refs: [stripRef('c')] });
  assert.deepEqual(stripIdsIn(findLayer(grouping(inside.state), inside.layerId)), ['c']);
});

test('removeMirrorEffect leaves ordinary layers behind', () => {
  const { state, group, source, copy } = twoSides();
  const flipped = setLayerMirrorFlip(state, 'g1', copy, true);
  const out = removeMirrorEffect(flipped, 'g1', group);
  assert.equal('effect' in findLayer(grouping(out), group), false);
  assert.equal(findLayer(grouping(out), copy).mirrorOf, null);
  assert.equal('mirrorFlip' in findLayer(grouping(out), copy), false);
  assert.deepEqual(shape(out), shape(state));
  assert.equal(removeMirrorEffect(out, 'g1', group), out);
  assert.equal(findLayer(grouping(out), source).mirrorOf, null);
});

test('mirrorLayerHalves makes the layer the group when the halves fill it, else wraps them', () => {
  let state = fresh();
  const only = addLayer(state, 'g1', { name: 'Pair', refs: [stripRef('a'), stripRef('b')] });
  const out = mirrorLayerHalves(only.state, 'g1', only.layerId, { first: ['a'], second: ['b'], names: ['L', 'R'] });
  assert.equal(findLayer(grouping(out.state), only.layerId).effect, 'mirror');
  assert.deepEqual(shape(out.state), [['Pair', [['L', ['a']], ['R', ['b']]]]]);
  assert.equal(findLayer(grouping(out.state), out.secondId).mirrorOf, out.firstId);
  const { state: whole, layer } = wholeLayer();
  const wrapped = mirrorLayerHalves(whole, 'g1', layer, { first: ['a'], second: ['b'] });
  const outer = findLayer(grouping(wrapped.state), layer);
  assert.equal('effect' in outer, false);
  assert.equal(outer.children[0].effect, 'mirror');
  assert.equal(outer.children[0].name, 'Whole');
  assert.equal(new Set([layer, outer.children[0].id, wrapped.firstId, wrapped.secondId]).size, 4);
});

test('refreshMirrorFlips sets the direction of new links only, and keeps identity otherwise', () => {
  const base = twoSides();
  const before = removeMirrorEffect(base.state, 'g1', base.group);
  const relinked = setLayerMirror(before, 'g1', base.copy, base.source);
  const out = refreshMirrorFlips(relinked, before, () => true);
  assert.equal(findLayer(grouping(out), base.copy).mirrorFlip, true);
  // Seeing the result again as "before": nothing is new.
  assert.equal(refreshMirrorFlips(out, out, () => true), out);
  assert.equal(refreshMirrorFlips(out, relinked, () => true), out);
  const keep = refreshMirrorFlips(relinked, before, () => false);
  assert.equal(keep, relinked);
  assert.equal(refreshMirrorFlips(base.state, base.state, () => true), base.state);
});

test('legacy sibling links are wrapped in a Mirror group when read, deterministically', () => {
  const raw = () => ({ groupings: [{ id: 'g1', layers: [
    { id: 'l1', name: 'Src', look: { patternId: 'fire' }, children: [{ stripId: 'a' }] },
    { id: 'l2', name: 'Other', children: [{ stripId: 'c' }] },
    { id: 'l3', name: 'Twin', mirrorOf: 'l1', mirrorFlip: true, children: [{ stripId: 'b' }] },
  ] }] });
  const before = grouping({ ...raw(), groupings: raw().groupings, version: 3 });
  const read = normalizeGroupings(raw(), strips);
  assert.deepEqual(shape(read), [['Src', [['Src', ['a']], ['Twin', ['b']]]], ['Other', ['c']]]);
  const group = grouping(read).layers[0];
  assert.equal(group.effect, 'mirror');
  assert.deepEqual(group.children.map(node => node.id), ['l1', 'l3']);
  assert.equal(findLayer(grouping(read), 'l3').mirrorFlip, true);
  assert.deepEqual(read, normalizeGroupings(raw(), strips));
  assert.deepEqual(normalizeGroupings(read, strips), read);
  assert.equal(new Set(['l1', 'l2', 'l3', group.id]).size, 4);
  void before;
  // Same mirrors on the card compile as before the wrap.
  const legacy = { id: 'g1', layers: normalizeGroupings(raw(), strips).groupings[0].layers };
  const legacyFlat = { ...legacy, layers: [
    { id: 'l1', name: 'Src', mirrorOf: null, look: { swatchId: 'fire' }, children: [{ stripId: 'a' }] },
    { id: 'l2', name: 'Other', mirrorOf: null, look: null, children: [{ stripId: 'c' }] },
    { id: 'l3', name: 'Twin', mirrorOf: 'l1', mirrorFlip: true, look: null, children: [{ stripId: 'b' }] },
  ], stripLooks: {} };
  const pieces = state => compileGroupingMap(resolveGrouping(read, state), strips).mirrors.map(m => [m.ofLayerId, m.runs, m.sourceRuns, m.flip]);
  assert.deepEqual(pieces(grouping(read)), pieces(legacyFlat));
  assert.equal(pieces(grouping(read)).length, 1);
});

test('legacy links that are not siblings stay as links', () => {
  const raw = { groupings: [{ id: 'g1', layers: [
    { id: 'l1', name: 'Src', children: [{ stripId: 'a' }] },
    { id: 'l2', name: 'Box', children: [{ id: 'l3', name: 'Twin', mirrorOf: 'l1', children: [{ stripId: 'b' }] }] },
  ] }] };
  const read = normalizeGroupings(raw, strips);
  assert.deepEqual(shape(read), [['Src', ['a']], ['Box', [['Twin', ['b']]]]]);
  assert.equal(findLayer(grouping(read), 'l3').mirrorOf, 'l1');
  // Two copies, one outside the list: all stay.
  const split = normalizeGroupings({ groupings: [{ id: 'g1', layers: [
    { id: 'l1', name: 'Src', children: [] },
    { id: 'l2', name: 'A', mirrorOf: 'l1', children: [] },
    { id: 'l4', name: 'Box', children: [{ id: 'l3', name: 'B', mirrorOf: 'l1', children: [] }] },
  ] }] });
  assert.equal(grouping(split).layers.some(layer => layer.effect === 'mirror'), false);
});

test('sibling links wrap with ids unique across every grouping, and several copies join one group', () => {
  const raw = { groupings: [
    { id: 'g1', layers: [
      { id: 'l1', name: 'S', children: [] },
      { id: 'l2', name: 'C1', mirrorOf: 'l1', children: [] },
      { id: 'l3', name: 'C2', mirrorOf: 'l1', children: [] },
    ] },
    { id: 'g2', layers: [{ id: 'l4', name: 'Other', children: [] }, { id: 'l5', name: 'Y', mirrorOf: 'l4', children: [] }] },
  ] };
  const read = normalizeGroupings(raw);
  const ids = read.groupings.flatMap(item => flattenGrouping(item).filter(row => row.type === 'layer').map(row => row.layer.id));
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(read.groupings[0].layers[0].children.map(node => node.name), ['S', 'C1', 'C2']);
  assert.equal(read.groupings[0].layers.length, 1);
  assert.equal(read.groupings[1].layers[0].effect, 'mirror');
});

test('a legacy source with no pattern of its own hands its id to the group, so the card config stays the same', () => {
  const raw = { groupings: [{ id: 'g1', layers: [
    { id: 'l1', name: 'Left', children: [{ stripId: 'a' }] },
    { id: 'l2', name: 'Right', mirrorOf: 'l1', mirrorFlip: true, children: [{ stripId: 'b' }] },
  ] }] };
  const read = normalizeGroupings(raw, strips);
  const group = grouping(read).layers[0];
  assert.equal(group.id, 'l1');
  assert.equal(group.effect, 'mirror');
  const [source, copy] = group.children;
  assert.notEqual(source.id, 'l1');
  assert.equal(copy.id, 'l2');
  assert.equal(copy.mirrorOf, source.id);
  assert.equal(copy.mirrorFlip, true);
  assert.deepEqual(normalizeGroupings(read, strips), read);
});

// ---- Mirror group: sides with the same number of layers pair in listed order

const pairRecord = (rightChildren) => normalizeGroupings({ version: 3, activeId: 'g1', groupings: [{ id: 'g1', layers: [
  { id: 'm', name: 'Mirror', effect: 'mirror', children: [
    { id: 'L', name: 'Left', children: [{ id: 'L1', name: 'L1', children: [{ stripId: 'a' }] }, { id: 'L2', name: 'L2', children: [{ stripId: 'b' }] }] },
    { id: 'R', name: 'Right', children: rightChildren },
  ] },
] }] }, strips);

test('Mirror group sides with the same number of layers pair them in listed order', () => {
  const state = pairRecord([{ id: 'R1', name: 'R1', children: [{ stripId: 'c' }] }, { id: 'R2', name: 'R2', children: [{ stripId: 'd' }] }]);
  const g = grouping(state);
  assert.equal(findLayer(g, 'R').mirrorOf, null);
  assert.equal(findLayer(g, 'R1').mirrorOf, 'L1');
  assert.equal(findLayer(g, 'R2').mirrorOf, 'L2');
  const map = compileGroupingMap(g, strips);
  assert.deepEqual(map.mirrors.map(m => [m.layerId, m.ofLayerId]), [['R1', 'L1'], ['R2', 'L2']]);
});

test('reordering the copy side re-pairs it, and a side that no longer matches copies the whole source', () => {
  let state = pairRecord([{ id: 'R1', name: 'R1', children: [{ stripId: 'c' }] }, { id: 'R2', name: 'R2', children: [{ stripId: 'd' }] }]);
  state = moveNodes(state, 'g1', [layerRef('R2')], { parentId: 'R', beforeRef: layerRef('R1') });
  let g = grouping(state);
  assert.equal(findLayer(g, 'R2').mirrorOf, 'L1');
  assert.equal(findLayer(g, 'R1').mirrorOf, 'L2');
  // Take R2 out: one layer against two, so Right copies Left as one line.
  state = moveNodes(state, 'g1', [layerRef('R2')], { parentId: null });
  g = grouping(state);
  assert.equal(findLayer(g, 'R').mirrorOf, 'L');
  assert.equal(findLayer(g, 'R1').mirrorOf, null);
  assert.equal(findLayer(g, 'R2').mirrorOf, null);
});

test('swapping the sides moves the pairing the other way', () => {
  let state = pairRecord([{ id: 'R1', name: 'R1', children: [{ stripId: 'c' }] }, { id: 'R2', name: 'R2', children: [{ stripId: 'd' }] }]);
  state = moveNodes(state, 'g1', [layerRef('R')], { parentId: 'm', beforeRef: layerRef('L') });
  const g = grouping(state);
  assert.equal(findLayer(g, 'L1').mirrorOf, 'R1');
  assert.equal(findLayer(g, 'L2').mirrorOf, 'R2');
  assert.equal(findLayer(g, 'R1').mirrorOf, null);
  assert.equal(findLayer(g, 'R2').mirrorOf, null);
});
