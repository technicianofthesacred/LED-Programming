import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveFirstRunGuide, markFirstRunGuideDone, readFirstRunGuideDone } from './firstRunGuide.js';

function memoryStorage() {
  const data = {};
  return { getItem: key => (key in data ? data[key] : null), setItem: (key, value) => { data[key] = String(value); } };
}

test('shows three steps while the browser holds only the starter and something is missing', () => {
  const guide = deriveFirstRunGuide({ starterPending: true, signedIn: true });
  assert.equal(guide.visible, true);
  assert.deepEqual(guide.steps.map(step => [step.id, step.done]), [['sign-in', true], ['card', false], ['project', false]]);
});

test('stays away from a browser that holds the owner’s own work', () => {
  assert.equal(deriveFirstRunGuide({ starterPending: false }).visible, false);
});

test('is finished when all three are true, and when it was put away', () => {
  const all = deriveFirstRunGuide({ starterPending: true, signedIn: true, cardAnswering: true, cardProjectOpen: true });
  assert.equal(all.complete, true);
  assert.equal(all.visible, false);
  assert.equal(deriveFirstRunGuide({ starterPending: true, done: true }).visible, false);
});

test('remembers being done, and survives storage that throws', () => {
  const storage = memoryStorage();
  assert.equal(readFirstRunGuideDone(storage), false);
  markFirstRunGuideDone(storage);
  assert.equal(readFirstRunGuideDone(storage), true);
  const broken = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } };
  assert.equal(readFirstRunGuideDone(broken), false);
  assert.doesNotThrow(() => markFirstRunGuideDone(broken));
});
