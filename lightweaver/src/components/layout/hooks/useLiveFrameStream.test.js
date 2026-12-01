import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureLiveStreamPermission } from './useLiveFrameStream.js';

test('a directly reached card is asked for its owner permission before a live stream', async () => {
  const asked = [];
  const authority = {
    transport: 'direct-lna', readiness: { projectHead: 'head-7' },
    issueOwnerCapability: async request => { asked.push(request); return 'token'; },
  };
  assert.equal(await ensureLiveStreamPermission('192.168.1.9', { getAuthority: () => authority, socketOpen: false }), true);
  assert.deepEqual(asked, [{ commissioningProof: 'owner-confirmed-physical-control', expectedProjectHead: 'head-7' }]);
});

test('the card-page bridge and an unconnected card are not asked', async () => {
  let asked = 0;
  const bridge = { transport: 'legacy-bridge', issueOwnerCapability: async () => { asked += 1; } };
  assert.equal(await ensureLiveStreamPermission('', { getAuthority: () => bridge, socketOpen: false }), false);
  assert.equal(await ensureLiveStreamPermission('', { getAuthority: () => null, socketOpen: false }), false);
  assert.equal(asked, 0);
});

test('a refused permission is reported, not swallowed', async () => {
  const authority = { transport: 'local-origin', issueOwnerCapability: async () => { throw new Error('refused'); } };
  await assert.rejects(ensureLiveStreamPermission('', { getAuthority: () => authority, socketOpen: false }), /refused/);
});

test('a page that can open the card socket itself asks for nothing', async () => {
  let asked = 0;
  const authority = { transport: 'direct-lna', issueOwnerCapability: async () => { asked += 1; } };
  assert.equal(await ensureLiveStreamPermission('', { getAuthority: () => authority, socketOpen: true }), false);
  assert.equal(asked, 0);
});
