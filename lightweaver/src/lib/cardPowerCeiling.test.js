// Save to card keeps the power ceiling the card already holds (Adrian,
// 2026-12-04). The bench card ran at 2000 mA from a Mac's USB port, and one
// Save to card raised it to 20000 because every project carries "no limit".
import assert from 'node:assert/strict';
import test from 'node:test';
import { keepCardPowerCeiling, pushConfigToCard } from './cardPushClient.js';
import { NO_POWER_LIMIT_MILLIAMPS } from './powerRecommendation.js';

function response(body) {
  return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
}

function browser() {
  const values = new Map([['lw_card_identity_v1', JSON.stringify({ version: 1, id: 'lw-aabbccddeeff' })]]);
  return {
    location: { protocol: 'http:' },
    localStorage: { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) },
  };
}

const outputs = [{ id: 'main', pin: 16, pixels: 20, segments: [{ id: 'a', count: 20, direction: 'forward' }] }];
const projectPackage = () => ({
  format: 'lightweaver-card-runtime-package',
  config: {
    version: 1,
    piece: { id: 'bench-piece', name: 'Bench' },
    led: { type: 'WS2812B', pixels: 20, colorOrder: 'GRB', maxMilliamps: NO_POWER_LIMIT_MILLIAMPS, outputs },
    looks: [],
  },
});

function fakeCard({ maxMilliamps, maxMilliampsSource }) {
  const posted = [];
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/firmware-info') {
      return response({
        app: 'Lightweaver', cardId: 'lw-aabbccddeeff', firmwareVersion: '1.4.1', buildId: 'build-1',
        piece: { id: 'bench-piece' }, ledType: 'WS2812B', colorOrder: 'GRB', maxMilliamps, maxMilliampsSource,
        capabilities: { directionSavesDirectly: 1 }, outputs,
      });
    }
    if (path === '/api/config' || path === '/api/wiring/candidate') {
      posted.push({ path, body: JSON.parse(init.body) });
      return response(path === '/api/config'
        ? { ok: true, requiresReboot: false }
        : { ok: true, state: 'staged', activationId: 'act-1', currentOutputs: [] });
    }
    throw new Error(`unexpected request ${path}`);
  };
  return { posted, fetchImpl };
}

async function withBrowser(run) {
  const original = globalThis.window;
  globalThis.window = browser();
  try { return await run(); } finally {
    if (original === undefined) delete globalThis.window; else globalThis.window = original;
  }
}

const options = fetchImpl => ({ host: '192.168.18.70', transport: 'direct', autoDiscover: false, reboot: 'if-needed', fetchImpl });

test('a card that holds its own ceiling keeps it, and the save is not a rewire', { concurrency: false }, async () => {
  await withBrowser(async () => {
    const card = fakeCard({ maxMilliamps: 2000, maxMilliampsSource: 'config' });
    await pushConfigToCard(projectPackage(), options(card.fetchImpl));
    assert.deepEqual(card.posted.map(post => post.path), ['/api/config']);
    assert.equal(card.posted[0].body.led.maxMilliamps, 2000);
  });
});

test('a card on the firmware default takes the project ceiling (no limit)', { concurrency: false }, async () => {
  await withBrowser(async () => {
    const card = fakeCard({ maxMilliamps: 1500, maxMilliampsSource: 'default' });
    // A ceiling change is a rewire on the card, so it goes as a wiring candidate.
    await pushConfigToCard(projectPackage(), { ...options(card.fetchImpl), allowLayoutChange: true });
    const body = card.posted.at(-1).body;
    assert.equal((body.led || body.candidate?.led).maxMilliamps, NO_POWER_LIMIT_MILLIAMPS);
  });
});

test('keepCardPowerCeiling ignores unusable readings and leaves equal values alone', () => {
  const pkg = projectPackage();
  assert.equal(keepCardPowerCeiling(pkg, null), pkg);
  assert.equal(keepCardPowerCeiling(pkg, { maxMilliamps: 50, maxMilliampsSource: 'config' }), pkg);
  assert.equal(keepCardPowerCeiling(pkg, { maxMilliamps: 2000 }), pkg, 'no source: not proof the card holds it');
  assert.equal(keepCardPowerCeiling(pkg, { maxMilliamps: NO_POWER_LIMIT_MILLIAMPS, maxMilliampsSource: 'config' }), pkg);
  const kept = keepCardPowerCeiling(pkg, { maxMilliamps: 3000, maxMilliampsSource: 'config' });
  assert.equal(kept.config.led.maxMilliamps, 3000);
  assert.equal(pkg.config.led.maxMilliamps, NO_POWER_LIMIT_MILLIAMPS, 'the project package is not changed');
});
