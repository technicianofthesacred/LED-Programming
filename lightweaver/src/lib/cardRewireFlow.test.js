// The card's own answer decides what a save became. Studio predicts with
// cardRewire (cardRewireRule.js); these tests run the push flow against a fake
// card whose answer disagrees with the prediction, both ways.
import assert from 'node:assert/strict';
import test from 'node:test';
import { CardPushError, pushConfigToCard } from './cardPushClient.js';
import { syncRuntimePackageToCard } from './cardSectionSync.js';
import { cardSaveOutcome } from './cardSaveOutcome.js';

function response(body, ok = true) {
  return { ok, status: ok ? 200 : 500, json: async () => body, text: async () => JSON.stringify(body) };
}

function browser() {
  const values = new Map([['lw_card_identity_v1', JSON.stringify({ version: 1, id: 'lw-aabbccddeeff' })]]);
  return {
    location: { protocol: 'http:' },
    localStorage: {
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
      removeItem: key => values.delete(key),
    },
  };
}

const seg = (id, count, direction) => ({ id, count, direction });
function packageWith(directionOfSecond) {
  return {
    format: 'lightweaver-card-runtime-package',
    config: {
      version: 1,
      piece: { id: 'commissioned-piece', name: 'Commissioned Piece' },
      led: {
        type: 'WS2812B', pixels: 20, colorOrder: 'GRB', maxMilliamps: 2000,
        outputs: [{ id: 'main', pin: 16, pixels: 20, segments: [seg('a', 10, 'forward'), seg('b', 10, directionOfSecond)] }],
      },
      looks: [],
    },
  };
}

function fakeCard({ capabilities, configAnswer }) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(String(url)).pathname;
    calls.push({ path, method: init.method || 'GET' });
    if (path === '/api/firmware-info') {
      return response({
        app: 'Lightweaver', cardId: 'lw-aabbccddeeff', firmwareVersion: '1.3.3', buildId: 'build-1',
        piece: { id: 'commissioned-piece' }, ledType: 'WS2812B', maxMilliamps: 2000, capabilities,
        outputs: [{ id: 'main', pin: 16, pixels: 20, segments: [seg('a', 10, 'forward'), seg('b', 10, 'forward')] }],
      });
    }
    if (path === '/api/config') return response(configAnswer);
    if (path === '/api/wiring/candidate') return response({ ok: true, state: 'staged', activationId: 'act-1', currentOutputs: [] });
    throw new Error(`unexpected request ${path}`);
  };
  return { calls, fetchImpl };
}

async function withBrowser(run) {
  const original = globalThis.window;
  globalThis.window = browser();
  try { return await run(); } finally {
    if (original === undefined) delete globalThis.window; else globalThis.window = original;
  }
}

const options = fetchImpl => ({ host: '192.168.18.70', transport: 'direct', autoDiscover: false, reboot: 'if-needed', fetchImpl });

test('prediction: direct. The card staged it anyway. The staged answer is returned, nothing restarts', { concurrency: false }, async () => {
  await withBrowser(async () => {
    const { calls, fetchImpl } = fakeCard({
      capabilities: { directionSavesDirectly: 1, powerSavesDirectly: 1 },
      configAnswer: { ok: true, state: 'staged', activationId: 'act-9', requiresReboot: false, requiresConfirmation: true },
    });
    const result = await pushConfigToCard(packageWith('reverse'), options(fetchImpl));
    assert.equal(result.state, 'staged');
    assert.equal(result.activationId, 'act-9');
    assert.equal(calls.some(call => call.path === '/api/reboot'), false);
    assert.equal(calls.some(call => call.path === '/api/wiring/candidate'), false);
  });
});

test('prediction: direct. The staged answer reaches a footer save as a light test, never as a failure or an install', { concurrency: false }, async () => {
  await withBrowser(async () => {
    const { fetchImpl } = fakeCard({
      capabilities: { directionSavesDirectly: 1, powerSavesDirectly: 1 },
      configAnswer: { ok: true, state: 'staged', activationId: 'act-9', requiresConfirmation: true },
    });
    let restarts = 0;
    let verified = 0;
    await assert.rejects(
      syncRuntimePackageToCard({
        host: '192.168.18.70', transport: 'direct', runtimePackage: packageWith('reverse'),
        pushConfig: (pkg, opts) => pushConfigToCard(pkg, { ...opts, autoDiscover: false, fetchImpl }),
        awaitRestart: async () => { restarts += 1; },
        verifyPostSave: async () => { verified += 1; },
        readZones: async () => ({ zones: [] }),
      }),
      error => {
        assert.equal(error.reason, 'wiring-test-required');
        assert.equal(error.activationId, 'act-9');
        const outcome = cardSaveOutcome(error);
        assert.equal(outcome.needsLightTest, true);
        assert.match(outcome.notice.body, /needs a light test\. Opening it now\.$/);
        return true;
      },
    );
    assert.equal(restarts, 0);
    assert.equal(verified, 0);
  });
});

test('prediction: staged. An older card is not asked to save directly; the candidate route is used only when allowed', { concurrency: false }, async () => {
  await withBrowser(async () => {
    const older = fakeCard({ capabilities: { powerSavesDirectly: 1 }, configAnswer: { ok: true } });
    await assert.rejects(
      pushConfigToCard(packageWith('reverse'), options(older.fetchImpl)),
      error => {
        assert.ok(error instanceof CardPushError);
        assert.equal(error.reason, 'layout-mismatch');
        assert.equal(error.delivery, 'not-sent');
        assert.deepEqual(error.rewireReasons, ['direction']);
        assert.equal(cardSaveOutcome(error).needsLightTest, true);
        return true;
      },
    );
    assert.equal(older.calls.some(call => call.method === 'POST'), false);

    const allowed = await pushConfigToCard(packageWith('reverse'), { ...options(older.fetchImpl), allowLayoutChange: true });
    assert.equal(allowed.state, 'staged');
    assert.equal(older.calls.some(call => call.path === '/api/wiring/candidate' && call.method === 'POST'), true);
    assert.equal(older.calls.some(call => call.path === '/api/config'), false);
  });
});

test('prediction: staged. A card that reports direction saves directly is sent the save, and its direct answer is taken', { concurrency: false }, async () => {
  await withBrowser(async () => {
    const { calls, fetchImpl } = fakeCard({
      capabilities: { directionSavesDirectly: 1, powerSavesDirectly: 1 },
      configAnswer: { ok: true, requiresReboot: true },
    });
    const result = await pushConfigToCard(packageWith('reverse'), {
      ...options(fetchImpl),
      fetchImpl: async (url, init) => (String(url).endsWith('/api/reboot') ? response({ ok: true }) : fetchImpl(url, init)),
    });
    assert.equal(result.requiresReboot, true);
    assert.equal(calls.some(call => call.path === '/api/config' && call.method === 'POST'), true);
    assert.equal(calls.some(call => call.path === '/api/wiring/candidate'), false);
  });
});

test('any other save failure is classified with its own words, not dropped', () => {
  const outcome = cardSaveOutcome(new CardPushError('offline', 'The card did not answer.'));
  assert.equal(outcome.needsLightTest, false);
  assert.equal(outcome.notice.tone, 'error');
  assert.equal(outcome.notice.body, 'The card did not answer.');
  const unknown = cardSaveOutcome(new Error(''));
  assert.equal(unknown.notice.tone, 'error');
  assert.ok(unknown.notice.body.length > 0);
});
