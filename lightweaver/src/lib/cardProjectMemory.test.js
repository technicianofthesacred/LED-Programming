import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ensureLibraryRecordFor, forgetCardProject, readCardProjectMemory, recallCardProject, rememberCardProject,
} from './cardProjectMemory.js';

function fakeStorage() {
  const data = new Map();
  return { getItem: k => (data.has(k) ? data.get(k) : null), setItem: (k, v) => data.set(k, String(v)), removeItem: k => data.delete(k) };
}

test('remembers a card project and recalls it by card id', () => {
  const storage = fakeStorage();
  rememberCardProject('lw-a', { projectId: 'p1', name: 'Gallery Lotus', fingerprint: 'AB12', libraryRecordId: 'r1' }, { storage, now: 5 });
  assert.deepEqual(recallCardProject('lw-a', { storage }), {
    libraryRecordId: 'r1', cloudId: '', projectId: 'p1', name: 'Gallery Lotus', fingerprint: 'ab12', at: 5,
  });
  assert.equal(recallCardProject('lw-b', { storage }), null);
});

test('an entry without a project id or a card id is refused', () => {
  const storage = fakeStorage();
  assert.equal(rememberCardProject('lw-a', { name: 'x' }, { storage }), null);
  assert.equal(rememberCardProject('', { projectId: 'p' }, { storage }), null);
  assert.deepEqual(readCardProjectMemory({ storage }), {});
});

test('corrupt storage reads as empty and a missing storage never throws', () => {
  const storage = fakeStorage();
  storage.setItem('lw_card_project_memory_v1', '{nope');
  assert.deepEqual(readCardProjectMemory({ storage }), {});
  assert.equal(rememberCardProject('lw-a', { projectId: 'p' }, { storage: null }), null);
});

test('forgetting removes one card and keeps the rest', () => {
  const storage = fakeStorage();
  rememberCardProject('lw-a', { projectId: 'p1' }, { storage });
  rememberCardProject('lw-b', { projectId: 'p2' }, { storage });
  forgetCardProject('lw-a', { storage });
  assert.equal(recallCardProject('lw-a', { storage }), null);
  assert.equal(recallCardProject('lw-b', { storage }).projectId, 'p2');
});

test('the library record is reused when present and created when absent', () => {
  const records = [{ id: 'r9', project: { id: 'p9' } }];
  const deps = {
    listRecords: () => records,
    createRecord: project => ({ id: 'new', project }),
    saveRecord: record => { records.push(record); return record; },
  };
  assert.equal(ensureLibraryRecordFor({ id: 'p9' }, deps), 'r9');
  assert.equal(ensureLibraryRecordFor({ id: 'p2' }, deps), 'new');
  assert.equal(records.length, 2);
  assert.equal(ensureLibraryRecordFor({ id: 'p2' }, deps), 'new');
  assert.equal(records.length, 2);
});

test('the library record id is kept when known', () => {
  const storage = fakeStorage();
  rememberCardProject('lw-a', { projectId: 'p1', cloudId: 'c9' }, { storage });
  assert.equal(recallCardProject('lw-a', { storage }).cloudId, 'c9');
});
