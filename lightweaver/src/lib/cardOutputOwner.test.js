import test from 'node:test';
import assert from 'node:assert/strict';
import { claimCardOutput, currentCardOutputOwner, releaseCardOutput, resetCardOutputOwnerForTest } from './cardOutputOwner.js';

test('a new owner waits for the previous owner to let go of the lights', async () => {
  resetCardOutputOwnerForTest();
  const order = [];
  await claimCardOutput('show-live-sound', async () => {
    order.push('show releasing');
    await new Promise(resolve => setTimeout(resolve, 5));
    order.push('show released');
  });
  assert.equal(currentCardOutputOwner(), 'show-live-sound');
  await claimCardOutput('playlist');
  order.push('playlist writes');
  assert.deepEqual(order, ['show releasing', 'show released', 'playlist writes']);
  assert.equal(currentCardOutputOwner(), 'playlist');
});

test('claiming again as the same owner does not release it', async () => {
  resetCardOutputOwnerForTest();
  let released = 0;
  await claimCardOutput('show-live-sound', () => { released += 1; });
  await claimCardOutput('show-live-sound', () => { released += 1; });
  assert.equal(released, 0);
});

test('releasing hands the lights back to no one, and only the owner can release', async () => {
  resetCardOutputOwnerForTest();
  await claimCardOutput('playlist');
  releaseCardOutput('show-live-sound');
  assert.equal(currentCardOutputOwner(), 'playlist');
  releaseCardOutput('playlist');
  assert.equal(currentCardOutputOwner(), '');
});

test('a release that throws still lets the next owner in', async () => {
  resetCardOutputOwnerForTest();
  await claimCardOutput('show-live-sound', () => { throw new Error('stream already closed'); });
  await claimCardOutput('playlist');
  assert.equal(currentCardOutputOwner(), 'playlist');
});
