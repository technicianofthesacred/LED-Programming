import test from 'node:test';
import assert from 'node:assert/strict';

import {
  arrangementUseCounts,
  entryArrangementId,
  repointPlaylistArrangement,
  stampArrangement,
} from './playlistArrangements.js';

const two = { activeId: 'g2', groupings: [{ id: 'g1', name: 'By GPIO' }, { id: 'g2', name: 'Canopy' }] };
const one = { activeId: 'g1', groupings: [{ id: 'g1', name: 'By GPIO' }] };

test('entryArrangementId uses the entry arrangement, else the first, never throws', () => {
  assert.equal(entryArrangementId({ groupingId: 'g2' }, two), 'g2');
  assert.equal(entryArrangementId({}, two), 'g1');
  assert.equal(entryArrangementId({ groupingId: 'gone' }, two), 'g1');
  assert.equal(entryArrangementId(null, two), 'g1');
  assert.equal(entryArrangementId({ groupingId: 'g2' }, null), null);
});

test('arrangementUseCounts counts only explicit ids that exist', () => {
  const counts = arrangementUseCounts([
    { groupingId: 'g2' }, { groupingId: 'g2' }, { groupingId: 'g1' }, {}, { groupingId: 'gone' },
  ], two);
  assert.equal(counts.get('g2'), 2);
  assert.equal(counts.get('g1'), 1);
  assert.equal(counts.has('gone'), false);
  assert.equal(arrangementUseCounts(null, two).size, 0);
});

test('repointPlaylistArrangement returns the same array when nothing used the id', () => {
  const list = [{ id: 'a', groupingId: 'g1' }, { id: 'b' }];
  assert.equal(repointPlaylistArrangement(list, 'g2', 'g1'), list);
});

test('repointPlaylistArrangement moves only the entries that used the id', () => {
  const list = [{ id: 'a', groupingId: 'g2' }, { id: 'b', groupingId: 'g1' }, { id: 'c' }];
  const next = repointPlaylistArrangement(list, 'g2', 'g1');
  assert.notEqual(next, list);
  assert.deepEqual(next, [{ id: 'a', groupingId: 'g1' }, { id: 'b', groupingId: 'g1' }, { id: 'c' }]);
  assert.equal(next[1], list[1]);
  assert.equal(list[0].groupingId, 'g2');
});

test('stampArrangement stamps only when arrangements are stored and there are two or more', () => {
  const entry = { id: 'fire' };
  assert.deepEqual(stampArrangement(entry, two, { version: 3 }), { id: 'fire', groupingId: 'g2' });
  assert.equal(stampArrangement(entry, two, null), entry);
  assert.equal(stampArrangement(entry, one, { version: 3 }), entry);
  assert.equal(stampArrangement(null, two, { version: 3 }), null);
});
