import test from 'node:test';
import assert from 'node:assert/strict';

import { createHttpFrameTransport } from './cardFrameStream.js';

function jsonResponse(body) {
  return { ok: true, status: 200, json: async () => body };
}

test('HTTP frames acquire a lease, carry bounded monotonic chunks, and Stop revokes it', async () => {
  const calls = [];
  const authority = {
    transport: 'direct-lna', host: '192.168.18.70', cardId: 'lw-card-a', bootId: 'boot-2',
    ownerSessionId: 'owner-1', operationGeneration: 4, revoked: false,
    ownerCapability: 'cap-1', ownerCapabilityExpectedHead: 'head-1',
    snapshot() { return { host: this.host, cardId: this.cardId, bootId: this.bootId, ownerSessionId: this.ownerSessionId, operationGeneration: this.operationGeneration }; },
  };
  const transport = createHttpFrameTransport('192.168.18.70', {
    authority,
    fetchImpl: async (url, init) => {
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push({ path: new URL(url).pathname, body });
      return jsonResponse(calls.length === 1
        ? { cardId: 'lw-card-a', bootId: 'boot-2', capabilities: { physicalFrameOrder: { version: 1 } } }
        : calls.length === 2 ? { ok: true, leaseId: 'lease-1', expiresInMs: 4000, nextSequence: 7 }
          : { ok: true, nextSequence: 8 });
    },
    nowImpl: () => 1000,
    maxChunkPixels: 2,
  });
  await transport.sendFrame(['FF0000', '00FF00', '0000FF'], 0, { sequence: 7, physicalOrder: true });
  await transport.sendCancel();
  assert.deepEqual(calls.map(call => call.path), [
    '/api/status', '/api/stream/lease', '/api/stream/frame', '/api/stream/frame', '/api/stream/stop',
  ]);
  assert.deepEqual(calls.slice(2, 4).map(call => call.body.sequence), [7, 8]);
  assert.deepEqual(calls.slice(2, 4).map(call => call.body.start), [0, 2]);
  assert.deepEqual(calls.slice(2, 4).map(call => call.body.lwPhysical), [1, 1]);
  assert.equal(calls[1].body.capability, 'cap-1');
  assert.equal(calls[1].body.expectedHead, 'head-1');
  await assert.rejects(() => transport.sendFrame(['FFFFFF'], 0, { sequence: 8 }), /revoked/i);
});

test('HTTP physical frames refuse unsupported firmware before acquiring a lease', async () => {
  const paths = [];
  const authority = {
    transport: 'direct-lna', host: '192.168.18.70', cardId: 'lw-card-a', bootId: 'boot-2',
    ownerSessionId: 'owner-1', operationGeneration: 4, ownerCapability: 'cap-1',
    snapshot() { return { host: this.host, cardId: this.cardId, bootId: this.bootId, ownerSessionId: this.ownerSessionId, operationGeneration: this.operationGeneration }; },
  };
  const transport = createHttpFrameTransport(authority.host, {
    authority,
    fetchImpl: async url => { paths.push(new URL(url).pathname); return jsonResponse({ cardId: authority.cardId, bootId: authority.bootId }); },
  });
  await assert.rejects(transport.sendFrame(['FF0000'], 0, { physicalOrder: true }), error => error.reason === 'physical-frame-unsupported');
  // Asked where the firmware reports it, still refused before any lease.
  assert.deepEqual(paths, ['/api/status', '/api/firmware-info']);
});

test('HTTP transport rejects non-monotonic frames and authority drift before sending', async () => {
  let calls = 0;
  const authority = {
    transport: 'local-origin', host: 'lightweaver.local', cardId: 'lw-a', bootId: 'b1',
    ownerSessionId: 'o1', operationGeneration: 1,
    ownerCapability: 'cap-2', ownerCapabilityExpectedHead: null,
    snapshot() { return { host: this.host, cardId: this.cardId, bootId: this.bootId, ownerSessionId: this.ownerSessionId, operationGeneration: this.operationGeneration }; },
  };
  const transport = createHttpFrameTransport('lightweaver.local', {
    authority,
    fetchImpl: async () => { calls += 1; return jsonResponse(calls === 1 ? { leaseId: 'l1', expiresInMs: 9999, nextSequence: 3 } : { ok: true, nextSequence: 4 }); },
    nowImpl: () => 1,
  });
  await transport.sendFrame(['FFFFFF'], 0, { sequence: 3 });
  await assert.rejects(() => transport.sendFrame(['FFFFFF'], 0, { sequence: 3 }), /sequence/i);
  authority.bootId = 'b2';
  await assert.rejects(() => transport.sendFrame(['FFFFFF'], 0, { sequence: 4 }), /revoked/i);
});

// The firmware reports physicalFrameOrder on /api/firmware-info, never on
// /api/status (LightweaverStorage.cpp runtimeStatusJson). A real card must
// still stream physical frames; another card's firmware-info must not count.
for (const [label, infoCard, expectSent] of [['the same card', 'lw-card-a', true], ['a different card', 'lw-card-b', false]]) {
  test(`physical frames read the capability from firmware-info when status lacks it: ${label}`, async () => {
    const paths = [];
    const authority = {
      transport: 'direct-lna', host: '192.168.18.70', cardId: 'lw-card-a', bootId: 'boot-2',
      ownerSessionId: 'owner-1', operationGeneration: 4, revoked: false,
      ownerCapability: 'cap-1', ownerCapabilityExpectedHead: 'head-1',
      snapshot() { return { host: this.host, cardId: this.cardId, bootId: this.bootId, ownerSessionId: this.ownerSessionId, operationGeneration: this.operationGeneration }; },
    };
    const transport = createHttpFrameTransport('192.168.18.70', {
      authority,
      fetchImpl: async url => {
        const path = new URL(url).pathname;
        paths.push(path);
        if (path === '/api/status') return jsonResponse({ cardId: 'lw-card-a', bootId: 'boot-2', capabilities: { symmetrySides: 1 } });
        if (path === '/api/firmware-info') return jsonResponse({ cardId: infoCard, bootId: 'boot-2', capabilities: { physicalFrameOrder: { version: 1 } } });
        if (path === '/api/stream/lease') return jsonResponse({ ok: true, leaseId: 'lease-1', expiresInMs: 4000, nextSequence: 1 });
        return jsonResponse({ ok: true, nextSequence: 2 });
      },
      nowImpl: () => 1000,
    });
    const sent = await transport.sendFrame(['FF0000'], 0, { sequence: 1, physicalOrder: true }).then(() => true, error => error.reason);
    assert.equal(sent, expectSent ? true : 'physical-frame-unsupported');
    assert.equal(paths.includes('/api/stream/frame'), expectSent);
  });
}

test('HTTP frames sent without a named sequence follow the card, and a running stream keeps one lease', async () => {
  const calls = [];
  let now = 1000;
  let cardNext = 1;
  const authority = {
    transport: 'direct-lna', host: '192.168.18.70', cardId: 'lw-card-a', bootId: 'boot-2',
    ownerSessionId: 'owner-1', operationGeneration: 4, revoked: false, ownerCapability: 'cap-1',
    snapshot() { return { host: this.host, cardId: this.cardId, bootId: this.bootId, ownerSessionId: this.ownerSessionId, operationGeneration: this.operationGeneration }; },
  };
  const transport = createHttpFrameTransport(authority.host, {
    authority,
    nowImpl: () => now,
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push({ path, body });
      if (path === '/api/stream/lease') { cardNext = 1; return jsonResponse({ ok: true, leaseId: 'lease-1', expiresInMs: 1500, nextSequence: 1 }); }
      assert.equal(body.sequence, cardNext, 'the card takes only its next sequence');
      cardNext += 1;
      return jsonResponse({ ok: true, nextSequence: cardNext, expiresInMs: 1500 });
    },
  });
  // The stream pump names no sequence. The card starts a lease at 1.
  for (let frame = 0; frame < 5; frame += 1) {
    await transport.sendFrame(['FF0000'], undefined, {});
    now += 850;
  }
  assert.deepEqual(calls.filter(call => call.path === '/api/stream/frame').map(call => call.body.sequence), [1, 2, 3, 4, 5]);
  assert.equal(calls.filter(call => call.path === '/api/stream/lease').length, 1);
});

test('one refused frame takes a fresh lease and is sent again; a second refusal is reported', async () => {
  const paths = [];
  let refuse = 1;
  const authority = {
    transport: 'direct-lna', host: '192.168.18.70', cardId: 'lw-card-a', bootId: 'boot-2',
    ownerSessionId: 'owner-1', operationGeneration: 4, revoked: false, ownerCapability: 'cap-1',
    snapshot() { return { host: this.host, cardId: this.cardId, bootId: this.bootId, ownerSessionId: this.ownerSessionId, operationGeneration: this.operationGeneration }; },
  };
  const transport = createHttpFrameTransport(authority.host, {
    authority,
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      paths.push(path);
      if (path === '/api/stream/lease') return jsonResponse({ ok: true, leaseId: `lease-${paths.length}`, expiresInMs: 1500, nextSequence: 1 });
      if (refuse > 0) { refuse -= 1; return { ok: false, status: 409, json: async () => ({}) }; }
      return jsonResponse({ ok: true, nextSequence: 2, expiresInMs: 1500 });
      void init;
    },
  });
  assert.equal((await transport.sendFrame(['FF0000'], undefined, {})).ok, true);
  assert.deepEqual(paths, ['/api/stream/lease', '/api/stream/frame', '/api/stream/lease', '/api/stream/frame']);
  refuse = 2;
  await assert.rejects(transport.sendFrame(['FF0000'], undefined, {}), error => error.reason === 'http-frame-failed');
});
