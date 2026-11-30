import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DIVIDER, activeGrouping, addFolder, addGrouping, compileGroupingMap, insertStripAfter, looseStripIds, mirrorSource,
  moveDivider, moveFolder, moveStrips, normalizeGroupings, removeFolder, removeGrouping, selectGrouping, updateFolder,
} from './groupings.js';
import { applyGroupingToPreviewSegments } from './groupingPreview.js';

const strips = [['a', 3], ['b', 2], ['c', 4], ['d', 1]].map(([id, pixelCount]) => ({ id, pixelCount }));
const fresh = () => normalizeGroupings(null, strips);
const shape = state => activeGrouping(state).folders.map(folder => [folder.name, folder.stripIds]);

test('a piece always has one grouping, and a strip sits in one folder per grouping', () => {
  assert.deepEqual(fresh(), { version: 1, activeId: 'g1', groupings: [{ id: 'g1', name: 'Grouping 1', folders: [] }] });
  const messy = normalizeGroupings({ activeId: 'nope', groupings: [{ id: 'g1', folders: [
    { id: 'f1', name: 'One', stripIds: ['a', 'b', 'gone'] }, { id: 'f2', stripIds: ['b', 'c'] }, { id: 'f1', stripIds: ['d'] },
  ] }] }, strips);
  assert.deepEqual(shape(messy), [['One', ['a', 'b']], ['Folder', ['c']]]);
  assert.equal(messy.activeId, 'g1');
});

test('folders: order is play order, strips move between folders and back out', () => {
  let { state, folderId } = addFolder(fresh(), 'g1', { name: 'Centre', stripIds: ['c', 'a'] });
  const second = addFolder(state, 'g1', { stripIds: ['a'] });
  state = second.state;
  assert.deepEqual(shape(state), [['Centre', ['c']], ['Folder 2', ['a']]]);
  state = moveStrips(state, 'g1', ['a', 'b'], folderId, 'c');
  assert.deepEqual(shape(state), [['Centre', ['a', 'b', 'c']], ['Folder 2', []]]);
  state = moveStrips(state, 'g1', ['c'], folderId, 'a');
  assert.deepEqual(shape(state)[0], ['Centre', ['c', 'a', 'b']]);
  state = moveStrips(state, 'g1', ['a'], null);
  assert.deepEqual(looseStripIds(activeGrouping(state), strips), ['a', 'd']);
  state = moveFolder(state, 'g1', second.folderId, folderId);
  assert.deepEqual(shape(state).map(item => item[0]), ['Folder 2', 'Centre']);
  state = updateFolder(state, 'g1', folderId, { mirror: true, name: '  Core ' });
  assert.deepEqual(activeGrouping(state).folders[1], { id: folderId, name: 'Core', mirrorAt: 1, stripIds: ['c', 'b'] });
  assert.deepEqual(shape(removeFolder(state, 'g1', folderId)), [['Folder 2', []]]);
});

test('groupings are independent: a strip can sit in different folders in each', () => {
  let { state } = addFolder(fresh(), 'g1', { name: 'Centre', stripIds: ['a', 'b'] });
  state = addGrouping(state, 'Inside out');
  assert.equal(state.activeId, 'g2');
  const copied = activeGrouping(state).folders[0];
  state = moveStrips(state, 'g2', ['b'], null);
  state = addFolder(state, 'g2', { name: 'Edge', stripIds: ['b', 'd'] }).state;
  assert.deepEqual(shape(state), [['Centre', ['a']], ['Edge', ['b', 'd']]]);
  assert.deepEqual(shape(selectGrouping(state, 'g1')), [['Centre', ['a', 'b']]]);
  assert.notEqual(copied.id, state.groupings[0].folders[0].id);
  // A split keeps the new half beside its strip in every grouping.
  const split = insertStripAfter(state, 'a', 'a2');
  assert.deepEqual(split.groupings.map(grouping => grouping.folders[0].stripIds), [['a', 'a2', 'b'], ['a', 'a2']]);
  assert.equal(removeGrouping(removeGrouping(state, 'g2'), 'g1').groupings.length, 1);
});

test('the divider: strips above play, strips below show the same, and it travels with its rows', () => {
  let { state, folderId } = addFolder(fresh(), 'g1', { name: 'Wings', stripIds: ['a', 'b', 'c', 'd'] });
  const folder = () => activeGrouping(state).folders[0];
  state = updateFolder(state, 'g1', folderId, { mirror: true });
  assert.equal(folder().mirrorAt, 2);
  // A strip dropped on the divider lands just above it; one leaving from above pulls the divider up.
  state = moveStrips(state, 'g1', ['d'], folderId, DIVIDER);
  assert.deepEqual([folder().stripIds, folder().mirrorAt], [['a', 'b', 'd', 'c'], 3]);
  state = moveStrips(state, 'g1', ['a'], null);
  assert.deepEqual([folder().stripIds, folder().mirrorAt], [['b', 'd', 'c'], 2]);
  state = moveDivider(state, 'g1', folderId, 'd');
  assert.equal(folder().mirrorAt, 1);
  assert.deepEqual(compileGroupingMap(activeGrouping(state), strips).folders[0], {
    id: folderId, name: 'Wings',
    runs: [{ stripId: 'b', count: 2 }], length: 2,
    mirrorRuns: [{ stripId: 'd', count: 1 }, { stripId: 'c', count: 4 }], mirrorLength: 5,
  });
  // First with first, last with last, in step between.
  assert.deepEqual([0, 1, 2, 3, 4].map(position => mirrorSource(position, 5, 2)), [0, 0, 1, 1, 1]);
  assert.deepEqual([0, 1, 2].map(position => mirrorSource(position, 3, 3)), [0, 1, 2]);
  // A divider at an edge mirrors nothing, and Mirror off removes it.
  state = moveDivider(state, 'g1', folderId, null);
  assert.equal(compileGroupingMap(activeGrouping(state), strips).folders[0].mirrorLength, 0);
  assert.equal(activeGrouping(updateFolder(state, 'g1', folderId, { mirror: false })).folders[0].mirrorAt, null);
});

test('the preview plays a folder as one segment and leaves other strips alone', () => {
  const pixel = (stripId, sourceLed) => ({ stripId, sourceLed, x: 0, y: 0 });
  const segments = [
    { id: 'sa', patternId: 'fire', pixels: [pixel('a', 0), pixel('a', 1), pixel('a', 2)], playbackOrder: [2, 1, 0] },
    { id: 'sb', patternId: 'ocean', pixels: [pixel('b', 0), pixel('b', 1)] },
    { id: 'sc', patternId: 'plasma', pixels: [pixel('c', 0), pixel('c', 1), pixel('c', 2), pixel('c', 3)] },
  ];
  assert.equal(applyGroupingToPreviewSegments(segments, fresh().groupings[0]), segments);
  let { state, folderId } = addFolder(fresh(), 'g1', { name: 'Centre', stripIds: ['c', 'a'] });
  let out = applyGroupingToPreviewSegments(segments, activeGrouping(state));
  assert.deepEqual(out.map(segment => segment.id), ['sb', `folder:${folderId}`]);
  // Plasma (the first strip's pattern) runs through c, then a in a's own play direction.
  assert.equal(out[1].patternId, 'plasma');
  assert.deepEqual(out[1].pixels.map(item => `${item.stripId}${item.sourceLed}`), ['c0', 'c1', 'c2', 'c3', 'a2', 'a1', 'a0']);
  // With the divider between them, c plays and a shows the same thing, in a's own direction.
  out = applyGroupingToPreviewSegments(segments, activeGrouping(updateFolder(state, 'g1', folderId, { mirror: true })));
  assert.deepEqual(out[1].pixels.map(item => `${item.stripId}${item.sourceLed}`), ['c0', 'c1', 'c2', 'c3']);
  assert.deepEqual(out[1].echo, [
    { stripId: 'a', sourceLed: 2, ledIndex: 0 }, { stripId: 'a', sourceLed: 1, ledIndex: 2 }, { stripId: 'a', sourceLed: 0, ledIndex: 3 },
  ]);
});
