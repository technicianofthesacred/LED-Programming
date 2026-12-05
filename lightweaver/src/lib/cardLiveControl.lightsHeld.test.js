import assert from 'node:assert/strict';
import test from 'node:test';

import { buildLivePreviewControlPayload, pushSectionPreviewToCard, recoverCardLights, stopCardLights } from './cardLiveControl.js';
import { registerLightsHolder } from './lightsHold.js';

const look = { patternId: 'aurora', brightness: 0.5 };

test('a pattern command asks the card to drop its stream when nothing of ours holds the lights', () => {
  registerLightsHolder(null);
  assert.equal(buildLivePreviewControlPayload(look).cancelStream, true);
  const patch = buildLivePreviewControlPayload(look, { installedControlPatch: true, expectedControlPatch: { patternId: 'aurora' } });
  assert.equal(patch.cancelStream, true);
});

test('while this window holds the lights a pattern command does not carry cancelStream', () => {
  registerLightsHolder({ isHeld: () => true, suspend: async () => {} });
  try {
    const payload = buildLivePreviewControlPayload(look);
    assert.equal('cancelStream' in payload, false);
    assert.equal(payload.patternId !== undefined, true, 'the look still goes to the card');
    const patch = buildLivePreviewControlPayload(look, { installedControlPatch: true, expectedControlPatch: { patternId: 'aurora' } });
    assert.equal('cancelStream' in patch, false);
    assert.equal(patch.syncZones, true);
  } finally {
    registerLightsHolder(null);
  }
});

test('a section preview sent while the lights are held does not carry cancelStream', async () => {
  const previousWindow = globalThis.window;
  const previousFetch = globalThis.fetch;
  const values = new Map([['lw_card_identity_v1', JSON.stringify({ version: 1, id: 'lw-held' })]]);
  globalThis.window = {
    location: { protocol: 'https:', search: '' },
    localStorage: { getItem: key => values.get(key) ?? null },
    addEventListener() {},
  };
  const writes = [];
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    const body = options.body ? JSON.parse(options.body) : {};
    if (options.method === 'POST') writes.push(body);
    const response = path === '/api/zones' ? { zones: [{ id: 'left' }, { id: 'right' }] }
      : path === '/api/control' ? { ok: true, cardId: 'lw-held', appliedPatternId: body.patternId }
      : { cardId: 'lw-held', firmwareVersion: '1.0.0', buildId: 'build-test' };
    return { ok: true, json: async () => response, text: async () => JSON.stringify(response) };
  };
  const options = { host: '192.168.50.79', transport: 'direct', latestOnly: false, autoDiscover: false };
  const targets = [{ kind: 'section', zoneId: 'left', look: { patternId: 'aurora' } }];
  try {
    registerLightsHolder({ isHeld: () => true, suspend: async () => {} });
    await pushSectionPreviewToCard(targets, options);
    registerLightsHolder(null);
    await pushSectionPreviewToCard(targets, options);
    assert.equal(writes.length, 2);
    assert.equal('cancelStream' in writes[0], false, 'held: the card keeps the stream');
    assert.equal(writes[1].cancelStream, true, 'not held: the look shows at once');
  } finally {
    registerLightsHolder(null);
    globalThis.window = previousWindow;
    globalThis.fetch = previousFetch;
  }
});

test('Stop lights lets go of the lights before it sends anything', async () => {
  const order = [];
  await assert.rejects(() => stopCardLights({
    host: 'x.local',
    suspendLightsImpl: async reason => { order.push(`suspend:${reason}`); },
    pushImpl: async () => { order.push('push'); throw new Error('stop here'); },
  }), /stop here/);
  assert.deepEqual(order, ['suspend:stop', 'push']);
});

test('Recover lights lets go of the lights first', async () => {
  const order = [];
  await assert.rejects(() => recoverCardLights({}, {
    host: 'x.local',
    suspendLightsImpl: async reason => { order.push(`suspend:${reason}`); },
    transport: 'bridge',
    reclaimFrameStreams: async () => { order.push('reclaim'); throw new Error('stop here'); },
  }), /stop here|bridge|card/i);
  assert.equal(order[0], 'suspend:recover');
});
