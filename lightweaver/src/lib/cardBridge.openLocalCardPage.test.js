import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CARD_BRIDGE_UTILITY_WINDOW_FEATURES,
  CARD_BRIDGE_WINDOW_NAME,
  bootstrapCardBridgeFromOpener,
  getCardBridgeState,
  acquireCardBridgeFromGesture,
  openCardBridge,
  openLocalCardPage,
  reserveCardBridgeWindow,
  startCardBridgeSearch,
  releaseCardBridge,
  releaseInheritedBridgeWindowName,
  retargetCardBridge,
  sendCardBridgeRequest,
} from './cardBridge.js';
import { connectCardLink, getSharedCardLink, reportCardStatusEnvelope } from './cardLink.js';
import { pairDiscoveredCard } from './cardPairing.js';
import { factoryCardReadyForNetworkFirmwareUpdate } from './firmwareUpdatePlan.js';

// cardBridge.js keeps module-level bridge state, so each test below uses a
// distinct host and installs a fresh stubbed window (same stubbing style as
// tests/card-bridge-handoff.mjs).
function stubWindow({ openResult } = {}) {
  const opened = [];
  const values = new Map();
  const listeners = new Map();
  const win = {
    location: { search: '' },
    opener: null,
    parent: null,
    localStorage: {
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, String(value)),
      removeItem: key => values.delete(key),
    },
    addEventListener(type, listener) { listeners.set(type, listener); },
    removeEventListener(type, listener) {
      if (listeners.get(type) === listener) listeners.delete(type);
    },
    dispatchEvent(event) { listeners.get(event.type)?.(event); },
    focusCalls: 0,
    focus() { this.focusCalls += 1; },
    open(url, name, features) {
      opened.push({ url, name, features });
      return openResult;
    },
  };
  globalThis.window = win;
  return {
    win,
    opened,
    values,
    emitMessage({ origin, source, data }) {
      listeners.get('message')?.({ origin, source, data });
    },
  };
}

function fakeCardTab() {
  let href = '';
  return {
    closed: false,
    navigationCalls: [],
    get location() {
      return {
        get href() { return href; },
        set href(value) {
          href = String(value);
        },
      };
    },
    set location(value) {
      href = String(value);
      this.navigationCalls.push(href);
    },
    focusCalls: 0,
    focus() { this.focusCalls += 1; },
    postMessageCalls: 0,
    postMessages: [],
    postMessage(message, targetOrigin) {
      this.postMessageCalls += 1;
      this.postMessages.push({ message, targetOrigin });
    },
  };
}

test('Find owns only the blank page it reserved and ignores replies after closing it', () => {
  const target = fakeCardTab();
  target.location.href = 'about:blank';
  target.close = () => { target.closed = true; };
  const { opened, emitMessage } = stubWindow({ openResult: target });
  const search = startCardBridgeSearch();
  assert.ok(search.current());
  assert.equal(opened[0].url, '');
  assert.equal(search.navigate('192.168.39.94'), true);
  assert.match(target.location.href, /^http:\/\/192\.168\.39\.94\//);
  search.finish(false);
  assert.equal(target.closed, true);
  emitMessage({ origin: 'http://192.168.39.94', source: target,
    data: { app: 'LightweaverCardBridge', type: 'ready', host: '192.168.39.94', version: 9 } });
  assert.equal(getCardBridgeState().open, false);
});

test('Find preserves an established card-page target and cannot retarget it', () => {
  const target = fakeCardTab();
  const { opened } = stubWindow({ openResult: target });
  openCardBridge('192.168.39.95');
  const borrowed = startCardBridgeSearch();
  assert.equal(borrowed.navigate('192.168.39.96'), false);
  assert.equal(borrowed.navigate('192.168.39.95'), true);
  borrowed.finish(false);
  assert.equal(opened.length, 1);
  assert.equal(target.closed, false);
});

test('a verified unpaired factory status after a bridge timeout offers pairing, never a firmware update', async () => {
  const host = '192.168.50.94';
  const tab = fakeCardTab();
  const { values, emitMessage } = stubWindow({ openResult: tab });
  const link = getSharedCardLink();
  assert.equal(openCardBridge(host), tab);
  emitMessage({
    origin: `http://${host}`, source: tab,
    data: { app: 'LightweaverCardBridge', type: 'ready', host, version: 2 },
  });
  const identityRequest = tab.postMessages.at(-1).message;
  emitMessage({
    origin: `http://${host}`, source: tab,
    data: { app: 'LightweaverCardBridge', id: identityRequest.id, ok: false, reason: 'bridge-timeout' },
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  // A page reload revokes any old discovery. The first identity request may
  // time out, while the ordinary status retry still receives a full envelope.
  link.dispatch({ type: 'connecting', via: 'bridge', host });
  link.dispatch({ type: 'bridge-lost', reason: 'no-answer', host });
  const statusPromise = sendCardBridgeRequest('status', {}, { host, timeoutMs: 100 });
  const request = tab.postMessages.at(-1).message;
  const factoryStatus = {
    app: 'Lightweaver', provisioningContractVersion: 1,
    cardId: 'lw-factory-94', firmwareVersion: '1.1.42', buildId: 'build-2070',
    bootId: 'boot-factory-94', runtimePhase: 'factory', mode: 'factory-flash', source: 'defaults',
    knownGoodProject: false, commandReady: false, outputReady: false,
    firmwareUpdateReady: true,
    capabilities: { firmwareUpdate: { version: 1, network: true, softwareGrant: true } },
  };
  emitMessage({
    origin: `http://${host}`, source: tab,
    data: {
      app: 'LightweaverCardBridge', id: request.id, ok: true, version: 2,
      response: factoryStatus,
    },
  });
  await statusPromise;
  assert.equal(values.has('lw_card_identity_v1'), false, 'a status read never pairs the card');
  assert.equal(getCardBridgeState().discoveredCard?.id, 'lw-factory-94');
  assert.equal(getCardBridgeState().card, null, 'no command identity is granted');
  assert.equal(getCardBridgeState().identityVerified, false);
  assert.equal(link.getState().reason, 'found-unpaired');
  assert.equal(link.getState().card, null);
  const pair = pairDiscoveredCard(link.getState());
  const pairRequest = tab.postMessages.at(-1).message;
  assert.equal(pairRequest.type, 'status', 'explicit Pair rechecks live status');
  emitMessage({
    origin: `http://${host}`, source: tab,
    data: { app: 'LightweaverCardBridge', id: pairRequest.id, ok: true, version: 2, response: factoryStatus },
  });
  assert.deepEqual(await pair, { ok: true });
  assert.equal(JSON.parse(values.get('lw_card_identity_v1')).id, 'lw-factory-94');
  await new Promise(resolve => setTimeout(resolve, 0));
  const readinessRequest = tab.postMessages.at(-1).message;
  assert.equal(readinessRequest.type, 'status', 'pairing refreshes current blank-card evidence');
  emitMessage({
    origin: `http://${host}`, source: tab,
    data: { app: 'LightweaverCardBridge', id: readinessRequest.id, ok: true, version: 2, response: factoryStatus },
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(link.getState().state, 'revalidating', 'the timed-out link still needs stable revalidation');
  reportCardStatusEnvelope({ host, status: factoryStatus, transport: 'bridge' });
  assert.equal(factoryCardReadyForNetworkFirmwareUpdate(link.getState(), {
    bridge: getCardBridgeState(), bridgePageOpen: true,
  }), true, 'explicit Pair makes the exact factory card eligible for preserving update');
  link.destroy();
});

test('USB-targeted pairing refuses changed firmware in fresh status before saving identity', async () => {
  const host = '192.168.50.95';
  const tab = fakeCardTab();
  const { values, emitMessage } = stubWindow({ openResult: tab });
  assert.equal(openCardBridge(host), tab);
  emitMessage({ origin: `http://${host}`, source: tab,
    data: { app: 'LightweaverCardBridge', type: 'ready', host, version: 6 } });
  const firstRequest = tab.postMessages.at(-1).message;
  const expectedCard = { id: 'lw-target-95', firmwareVersion: '1.2.0', buildId: 'target-build', buildNumber: 1300, host };
  emitMessage({ origin: `http://${host}`, source: tab,
    data: { app: 'LightweaverCardBridge', id: firstRequest.id, ok: true, version: 6,
      response: { cardId: expectedCard.id, firmwareVersion: expectedCard.firmwareVersion,
        buildId: expectedCard.buildId, buildNumber: expectedCard.buildNumber } } });
  await new Promise(resolve => setTimeout(resolve, 0));
  const pair = pairDiscoveredCard({ transport: 'bridge', host }, { expectedCard });
  const pairRequest = tab.postMessages.at(-1).message;
  assert.equal(pairRequest.type, 'status');
  emitMessage({ origin: `http://${host}`, source: tab,
    data: { app: 'LightweaverCardBridge', id: pairRequest.id, ok: true, version: 6,
      response: { app: 'Lightweaver', provisioningContractVersion: 1,
        cardId: expectedCard.id, firmwareVersion: expectedCard.firmwareVersion,
        buildId: 'different-build', buildNumber: 1301, bootId: 'boot-changed',
        runtimePhase: 'factory', mode: 'factory-flash', source: 'defaults',
        knownGoodProject: false, commandReady: false, outputReady: false } } });
  const result = await pair;
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'wrong-card');
  assert.equal(values.has('lw_card_identity_v1'), false);
});

async function openPairedBenchForConfig(host, overrides = {}) {
  const tab = fakeCardTab();
  const { values, emitMessage } = stubWindow({ openResult: tab });
  const cardId = `lw-bench-${host.split('.').at(-1)}`;
  values.set('lw_card_identity_v1', JSON.stringify({ version: 1, id: cardId,
    firmwareVersion: '1.2.0', buildId: 'target-build', buildNumber: 1300 }));
  assert.equal(openCardBridge(host), tab);
  const respond = (request, response) => emitMessage({ origin: `http://${host}`, source: tab,
    data: { app: 'LightweaverCardBridge', id: request.id, ok: true, version: 6, response } });
  emitMessage({ origin: `http://${host}`, source: tab,
    data: { app: 'LightweaverCardBridge', type: 'ready', host, version: 6 } });
  const status = {
    app: 'Lightweaver', provisioningContractVersion: 1, cardId, bootId: `boot-${host}`,
    firmwareVersion: '1.2.0', buildId: 'target-build', buildNumber: 1300,
    runtimePhase: 'ready', mode: 'website-flash', source: 'internal-flash',
    projectId: 'lightweaver-bench-discovery-v1', projectRevision: 1,
    projectFingerprint: 'a'.repeat(16), provisionalSetup: true,
    knownGoodProject: false, commandReady: true, outputReady: true,
    configValid: true, safeMode: false, ...overrides,
  };
  respond(tab.postMessages.at(-1).message, status);
  await new Promise(resolve => setTimeout(resolve, 0));
  const read = sendCardBridgeRequest('status', {}, { host });
  respond(tab.postMessages.at(-1).message, status);
  await read;
  return { tab, values, respond, host };
}

test('paired provisional bench permits one real config replacement, including the same project ID', async () => {
  const { tab, respond, host } = await openPairedBenchForConfig('192.168.50.96');
  const payload = { piece: { id: 'lightweaver-bench-discovery-v1' },
    projectFingerprint: 'b'.repeat(16), provisional: false };
  const first = sendCardBridgeRequest('config', payload, { host });
  const sent = tab.postMessages.at(-1).message;
  assert.equal(sent.type, 'config');
  respond(sent, { ok: true });
  await first;
  const sendCount = tab.postMessages.length;
  await assert.rejects(sendCardBridgeRequest('config', payload, { host }),
    error => error.reason === 'runtime-not-ready');
  assert.equal(tab.postMessages.length, sendCount, 'unchanged bench status cannot send a second config');
});

test('provisional, configured, recovering, safe-mode, wrong-card and unready bench evidence cannot replace config', async () => {
  const variants = [
    { status: {}, payload: { provisional: true } },
    { status: { knownGoodProject: true, provisionalSetup: false, commandReady: false } },
    { status: { runtimePhase: 'recovering' } },
    { status: { safeMode: true } },
    { status: { cardId: 'lw-other-card' } },
    { status: { commandReady: false } },
  ];
  for (const [index, variant] of variants.entries()) {
    const { tab, host } = await openPairedBenchForConfig(`192.168.50.${97 + index}`, variant.status);
    const count = tab.postMessages.length;
    await assert.rejects(sendCardBridgeRequest('config', {
      piece: { id: 'lw-real-project' }, projectFingerprint: 'b'.repeat(16),
      ...variant.payload,
    }, { host }), error => ['runtime-not-ready', 'identity-missing', 'wrong-card'].includes(error.reason));
    assert.equal(tab.postMessages.length, count, `variant ${index} must not send config`);
  }
});

test('malformed or unsupported unpaired status never becomes a discovered card', async () => {
  const cases = [
    {
      host: '192.168.50.95',
      status: {
        app: 'Lightweaver', provisioningContractVersion: 1,
        cardId: 'lw-factory-95', firmwareVersion: '1.1.42',
        bootId: 'boot-factory-95', knownGoodProject: false,
        commandReady: false, outputReady: false,
      },
    },
    {
      host: '192.168.50.96',
      status: {
        app: 'Lightweaver', provisioningContractVersion: 999,
        cardId: 'lw-factory-96', firmwareVersion: '1.1.42', buildId: 'build-2070',
        bootId: 'boot-factory-96', knownGoodProject: false,
        commandReady: false, outputReady: false,
      },
    },
  ];
  for (const { host, status } of cases) {
    const tab = fakeCardTab();
    const { values, emitMessage } = stubWindow({ openResult: tab });
    assert.equal(openCardBridge(host), tab);
    emitMessage({
      origin: `http://${host}`, source: tab,
      data: { app: 'LightweaverCardBridge', type: 'ready', host, version: 2 },
    });
    const identityRequest = tab.postMessages.at(-1).message;
    emitMessage({
      origin: `http://${host}`, source: tab,
      data: { app: 'LightweaverCardBridge', id: identityRequest.id, ok: false, reason: 'bridge-timeout' },
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    const statusPromise = sendCardBridgeRequest('status', {}, { host, timeoutMs: 100 });
    const statusRequest = tab.postMessages.at(-1).message;
    emitMessage({
      origin: `http://${host}`, source: tab,
      data: { app: 'LightweaverCardBridge', id: statusRequest.id, ok: true, version: 2, response: status },
    });
    await statusPromise;
    assert.equal(values.has('lw_card_identity_v1'), false);
    assert.equal(getCardBridgeState().discoveredCard, null);
    assert.equal(getCardBridgeState().identityVerified, false);
    assert.equal(getCardBridgeState().identityError, 'identity-missing');
  }
});

test('a non-local host is rejected before window.open runs', () => {
  const { opened } = stubWindow({ openResult: fakeCardTab() });
  assert.deepEqual(openLocalCardPage('evil.example.com'), { ok: false, reason: 'invalid-host' });
  assert.deepEqual(
    openLocalCardPage('lightweaver.local', { path: 'https://evil.example/' }),
    { ok: false, reason: 'invalid-host' },
    'an absolute path cannot steer the card tab off the card origin',
  );
  assert.deepEqual(
    openLocalCardPage('192.168.50.2', { path: '//evil.example/' }),
    { ok: false, reason: 'invalid-host' },
    'a protocol-relative path cannot steer the card tab off the card origin',
  );
  assert.equal(opened.length, 0);
});

test('a blocked popup reports popup-blocked so callers can show the visible copy', () => {
  const { opened } = stubWindow({ openResult: null });
  assert.deepEqual(openLocalCardPage('192.168.50.3'), { ok: false, reason: 'popup-blocked' });
  assert.equal(opened.length, 1);
  assert.equal(opened[0].name, CARD_BRIDGE_WINDOW_NAME);
  assert.equal(opened[0].features, CARD_BRIDGE_UTILITY_WINDOW_FEATURES);
});

test('card windows open tall enough for the visible card page and fit smaller screens', () => {
  for (const launch of [
    () => openCardBridge('lightweaver.local'),
    () => reserveCardBridgeWindow(),
    () => openLocalCardPage('lightweaver.local'),
  ]) {
    for (const [screen, expectedSize] of [
      [{ availWidth: 1920, availHeight: 1040 }, { width: 520, height: 760 }],
      [{ availWidth: 390, availHeight: 600 }, { width: 358, height: 500 }],
      [undefined, { width: 520, height: 760 }],
    ]) {
      const { win, opened } = stubWindow({ openResult: fakeCardTab() });
      win.screen = screen;
      launch();
      const features = new URLSearchParams(opened[0].features?.replaceAll(',', '&'));
      assert.equal(features.get('popup'), 'yes');
      assert.equal(Number(features.get('height')), expectedSize.height,
        'the complete card controls need a usable viewport, not a 180px utility strip');
      assert.equal(Number(features.get('width')), expectedSize.width);
      assert.equal(opened[0].name, CARD_BRIDGE_WINDOW_NAME, 'keep the one shared card window');
    }
  }
});

test('bridge-only acquisition requests a readable card window', () => {
  const tab = fakeCardTab();
  const { opened } = stubWindow({ openResult: tab });

  assert.equal(openCardBridge('192.168.50.28'), tab);
  assert.equal(opened[0].name, CARD_BRIDGE_WINDOW_NAME);
  assert.equal(opened[0].features, CARD_BRIDGE_UTILITY_WINDOW_FEATURES);
  const url = new URL(opened[0].url);
  assert.equal(url.origin, 'http://192.168.50.28');
  assert.equal(url.pathname, '/');
  assert.equal(url.hash, '#studioBridge=1&bridgeUtility=1');
  // F17-B: every launch carries a fresh query-string attempt token so a
  // same-named popup already open at a byte-identical URL is forced to
  // re-navigate instead of only being focused. See
  // cardBridge.js#buildCardBridgeLaunchUrl.
  assert.ok(url.searchParams.get('lwBridgeAttempt'), 'a per-attempt token is present');
});

test('cardBridge reload re-adopts the named card tab when window.opener is absent', async () => {
  const tab = fakeCardTab();
  const messages = [];
  const { win, opened, emitMessage } = stubWindow({ openResult: tab });
  tab.postMessage = (message, targetOrigin) => {
    messages.push({ message, targetOrigin });
    if (message.type === 'ping') {
      setTimeout(() => {
        emitMessage({
          origin: 'http://192.168.50.51',
          source: tab,
          data: { app: 'LightweaverCardBridge', id: message.id, ok: true, response: { ok: true } },
        });
      }, 0);
    }
  };
  win.location.search = '?cardBridge=1&cardHost=192.168.50.51';
  win.opener = null;
  win.parent = win;

  assert.equal(bootstrapCardBridgeFromOpener(), true);
  assert.deepEqual(opened, [{ url: '', name: CARD_BRIDGE_WINDOW_NAME, features: undefined }]);
  const state = getCardBridgeState();
  assert.equal(state.open, true);
  assert.equal(state.connected, true);
  assert.equal(state.host, '192.168.50.51');

  const ping = await sendCardBridgeRequest('ping', {}, { host: '192.168.50.51', timeoutMs: 100 });
  assert.equal(ping.ok, true);
  assert.equal(messages[0].targetOrigin, 'http://192.168.50.51');
});

test('a gesture-reserved card window navigates to a discovered host without a second popup and waits for verification', async () => {
  const host = '192.168.50.83';
  const tab = fakeCardTab();
  const { opened, emitMessage } = stubWindow({ openResult: tab });
  tab.postMessage = message => {
    if (message.type !== 'firmware-info') return;
    setTimeout(() => emitMessage({
      origin: `http://${host}`,
      source: tab,
      data: {
        app: 'LightweaverCardBridge', id: message.id, ok: true, version: 2,
        response: { cardId: 'lw-discovered-83', firmwareVersion: '1.0.0', buildId: 'build-83' },
      },
    }), 0);
  };

  const reserved = reserveCardBridgeWindow();
  assert.equal(reserved, tab, 'the user gesture reserves the stable named tab');
  assert.deepEqual(opened, [{
    url: '',
    name: CARD_BRIDGE_WINDOW_NAME,
    features: CARD_BRIDGE_UTILITY_WINDOW_FEATURES,
  }]);

  const attempt = acquireCardBridgeFromGesture(host, {
    reservedWindow: reserved,
    acceptDiscovered: true,
    timeoutMs: 100,
  });
  assert.equal(attempt.window, tab);
  assert.equal(opened.length, 1, 'the verified target reuses the gesture-reserved WindowProxy');
  assert.equal(new URL(tab.location.href).origin, `http://${host}`);

  emitMessage({
    origin: `http://${host}`,
    source: tab,
    data: { app: 'LightweaverCardBridge', type: 'ready', host, version: 2 },
  });
  const state = await attempt.ready;
  assert.equal(state.verified, true);
  assert.equal(state.discoveredCard?.id, 'lw-discovered-83');
});

test('discovery acquisition rejects a valid wrong-card identity before accepting discovered evidence', async () => {
  const host = '192.168.50.86';
  const tab = fakeCardTab();
  const { values, emitMessage } = stubWindow({ openResult: tab });
  values.set('lw_card_identity_v1', JSON.stringify({ version: 1, id: 'lw-expected-86' }));
  tab.postMessage = message => {
    if (message.type !== 'firmware-info') return;
    setTimeout(() => emitMessage({
      origin: `http://${host}`,
      source: tab,
      data: {
        app: 'LightweaverCardBridge', id: message.id, ok: true, version: 2,
        response: { cardId: 'lw-wrong-86', firmwareVersion: '1.0.0', buildId: 'build-wrong-86' },
      },
    }), 0);
  };

  const reserved = reserveCardBridgeWindow();
  const attempt = acquireCardBridgeFromGesture(host, {
    reservedWindow: reserved,
    acceptDiscovered: true,
    timeoutMs: 100,
  });
  emitMessage({
    origin: `http://${host}`,
    source: tab,
    data: { app: 'LightweaverCardBridge', type: 'ready', host, version: 2 },
  });

  await assert.rejects(attempt.ready, error => error?.reason === 'wrong-card');
  assert.equal(getCardBridgeState().discoveredCard?.id, 'lw-wrong-86');
  assert.equal(getCardBridgeState().identityVerified, false);
});

test('discovery acquisition re-reads identity paired after reservation before accepting the ready card', async () => {
  const host = '192.168.50.87';
  const tab = fakeCardTab();
  const { values, emitMessage } = stubWindow({ openResult: tab });
  tab.postMessage = message => {
    if (message.type !== 'firmware-info') return;
    setTimeout(() => emitMessage({
      origin: `http://${host}`,
      source: tab,
      data: {
        app: 'LightweaverCardBridge', id: message.id, ok: true, version: 2,
        response: { cardId: 'lw-found-87', firmwareVersion: '1.0.0', buildId: 'build-found-87' },
      },
    }), 0);
  };

  const reserved = reserveCardBridgeWindow();
  const attempt = acquireCardBridgeFromGesture(host, {
    reservedWindow: reserved,
    acceptDiscovered: true,
    timeoutMs: 100,
  });
  values.set('lw_card_identity_v1', JSON.stringify({ version: 1, id: 'lw-newly-paired-elsewhere' }));
  emitMessage({
    origin: `http://${host}`,
    source: tab,
    data: { app: 'LightweaverCardBridge', type: 'ready', host, version: 2 },
  });

  await assert.rejects(attempt.ready, error => error?.reason === 'wrong-card');
  assert.equal(getCardBridgeState().discoveredCard?.id, 'lw-found-87');
});

test('reserving the named card window revokes prior bridge command authority', async () => {
  const host = '192.168.50.84';
  const tab = fakeCardTab();
  const { values, emitMessage } = stubWindow({ openResult: tab });
  values.set('lw_card_identity_v1', JSON.stringify({ version: 1, id: 'lw-reserved-84' }));
  tab.postMessage = message => {
    if (message.type !== 'firmware-info') return;
    setTimeout(() => emitMessage({
      origin: `http://${host}`,
      source: tab,
      data: {
        app: 'LightweaverCardBridge', id: message.id, ok: true, version: 2,
        response: { cardId: 'lw-reserved-84', firmwareVersion: '1.0.0', buildId: 'build-84' },
      },
    }), 0);
  };
  openLocalCardPage(host);
  emitMessage({
    origin: `http://${host}`,
    source: tab,
    data: { app: 'LightweaverCardBridge', type: 'ready', host, version: 2 },
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(getCardBridgeState().identityVerified, true);

  reserveCardBridgeWindow();
  assert.equal(getCardBridgeState().identityVerified, false);
  assert.equal(getCardBridgeState().verified, false);

  emitMessage({
    origin: `http://${host}`,
    source: tab,
    data: { app: 'LightweaverCardBridge', type: 'ready', host, version: 2 },
  });
  assert.equal(getCardBridgeState().verified, false,
    'a late ready from the outgoing page cannot reauthorize the blank reservation');
});

test('a reserved window closed during discovery reports bridge-closed instead of popup-blocked', async () => {
  const tab = fakeCardTab();
  stubWindow({ openResult: tab });
  const reserved = reserveCardBridgeWindow();
  tab.closed = true;
  const attempt = acquireCardBridgeFromGesture('192.168.50.85', {
    reservedWindow: reserved,
    acceptDiscovered: true,
    timeoutMs: 25,
  });
  await assert.rejects(attempt.ready, error => error?.reason === 'bridge-closed');
});

test('an ordinary card-page click opens the visible page in bridge mode for the current Studio origin', () => {
  const tab = fakeCardTab();
  const { win, opened } = stubWindow({ openResult: tab });
  win.location.href = 'https://led.mandalacodes.com/#screen=patterns';
  win.location.origin = 'https://led.mandalacodes.com';

  assert.equal(openLocalCardPage('192.168.50.30').ok, true);
  const url = new URL(opened[0].url);
  assert.equal(url.origin, 'http://192.168.50.30');
  assert.equal(url.pathname, '/');
  const fragment = new URLSearchParams(url.hash.slice(1));
  assert.equal(fragment.get('studioBridge'), '1');
  assert.equal(fragment.get('studioOrigin'), 'https://led.mandalacodes.com');
  assert.equal(fragment.has('bridgeUtility'), false);
  assert.equal(opened[0].features, CARD_BRIDGE_UTILITY_WINDOW_FEATURES);
});

test('ordinary card-page navigation strips a supplied bridge utility intent', () => {
  const tab = fakeCardTab();
  const { opened } = stubWindow({ openResult: tab });

  assert.equal(openLocalCardPage('192.168.50.30', {
    path: '/settings#bridgeUtility=1&section=network',
  }).ok, true);
  const fragment = new URLSearchParams(new URL(opened[0].url).hash.slice(1));
  assert.equal(fragment.has('bridgeUtility'), false);
  assert.equal(fragment.get('section'), 'network');
});

test('explicit disconnect keeps the bridge live until the exact card acknowledges release', async () => {
  const tab = fakeCardTab();
  const otherTab = fakeCardTab();
  const { emitMessage } = stubWindow({ openResult: tab });

  openCardBridge('192.168.50.37');
  const ping = sendCardBridgeRequest('ping', {}, { host: '192.168.50.37', timeoutMs: 100 });
  const pingRequest = tab.postMessages.at(-1).message;
  emitMessage({
    origin: 'http://192.168.50.37', source: tab,
    data: { app: 'LightweaverCardBridge', id: pingRequest.id, ok: true, version: 6 },
  });
  await ping;

  await assert.rejects(() => releaseCardBridge('setup-complete'), /release reason/i);
  const release = releaseCardBridge('disconnected', { timeoutMs: 100 });
  const releaseRequest = tab.postMessages.at(-1).message;
  assert.equal(releaseRequest.type, 'release-bridge');
  assert.deepEqual(releaseRequest.payload, { reason: 'disconnected' });
  assert.equal(getCardBridgeState().open, true);

  emitMessage({
    origin: 'http://192.168.50.37', source: otherTab,
    data: { app: 'LightweaverCardBridge', version: 6, id: releaseRequest.id, ok: true, response: { released: true } },
  });
  assert.equal(getCardBridgeState().open, true);

  emitMessage({
    origin: 'http://192.168.50.37', source: tab,
    data: { app: 'LightweaverCardBridge', version: 6, id: releaseRequest.id, ok: true, response: { released: true } },
  });
  assert.deepEqual(await release, { released: true, reason: 'disconnected' });
  assert.equal(getCardBridgeState().open, false);

  emitMessage({
    origin: 'http://192.168.50.37', source: tab,
    data: { app: 'LightweaverCardBridge', type: 'ready', version: 6, host: '192.168.50.37' },
  });
  assert.equal(getCardBridgeState().open, false, 'a late ready cannot revive the released page');
  assert.equal(openCardBridge('192.168.50.37'), tab, 'an explicit connect can navigate the same window again');
});

test('an unanswered explicit disconnect detaches only the current bridge', async () => {
  const tab = fakeCardTab();
  tab.close = () => { tab.closed = true; };
  const { emitMessage } = stubWindow({ openResult: tab });

  openCardBridge('192.168.50.38');
  const ping = sendCardBridgeRequest('ping', {}, { host: '192.168.50.38', timeoutMs: 100 });
  const pingRequest = tab.postMessages.at(-1).message;
  emitMessage({
    origin: 'http://192.168.50.38', source: tab,
    data: { app: 'LightweaverCardBridge', id: pingRequest.id, ok: true, version: 6 },
  });
  await ping;

  assert.deepEqual(await releaseCardBridge('disconnected', { timeoutMs: 5 }), {
    released: true, reason: 'disconnected', fallback: true,
  });
  assert.equal(tab.closed, true);
  assert.equal(getCardBridgeState().open, false);
});

test('an unanswered release cannot close a replacement document in the same bridge window', async () => {
  const tab = fakeCardTab();
  tab.close = () => { tab.closed = true; };
  const host = '192.168.50.39';
  const origin = `http://${host}`;
  const { emitMessage } = stubWindow({ openResult: tab });
  openCardBridge(host);
  const ping = sendCardBridgeRequest('ping', {}, { host, timeoutMs: 100 });
  emitMessage({ origin, source: tab,
    data: { app: 'LightweaverCardBridge', version: 6, id: tab.postMessages.at(-1).message.id, ok: true } });
  await ping;

  const oldLifecycle = getCardBridgeState().lifecycle;
  const release = releaseCardBridge('disconnected', { timeoutMs: 10 });
  emitMessage({ origin, source: tab,
    data: { app: 'LightweaverCardBridge', version: 6, type: 'ready', host } });
  emitMessage({ origin, source: tab, data: {
    app: 'LightweaverCardBridge', version: 6, id: tab.postMessages.at(-1).message.id,
    ok: true, response: { cardId: 'lw-replacement-39', firmwareVersion: '1.2.0', buildId: 'a'.repeat(40) },
  } });
  const replacement = getCardBridgeState();
  assert.ok(replacement.lifecycle > oldLifecycle);

  await assert.rejects(release, error => error?.reason === 'bridge-release-superseded');
  assert.equal(getCardBridgeState().open, true);
  assert.equal(getCardBridgeState().verified, true);
  assert.equal(getCardBridgeState().lifecycle, replacement.lifecycle);
  assert.equal(tab.closed, false);
});

test('an operation that starts during an unanswered release can still block detachment', async () => {
  const tab = fakeCardTab();
  tab.close = () => { tab.closed = true; };
  const host = '192.168.50.36';
  const { emitMessage } = stubWindow({ openResult: tab });
  openCardBridge(host);
  const ping = sendCardBridgeRequest('ping', {}, { host, timeoutMs: 100 });
  emitMessage({ origin: `http://${host}`, source: tab,
    data: { app: 'LightweaverCardBridge', version: 6, id: tab.postMessages.at(-1).message.id, ok: true } });
  await ping;

  let operationStarted = false;
  const activeOperation = new Error('The card operation is active.');
  const release = releaseCardBridge('disconnected', {
    timeoutMs: 5,
    beforeDetach() { if (operationStarted) throw activeOperation; },
  });
  operationStarted = true;
  await assert.rejects(release, error => error === activeOperation);
  assert.equal(getCardBridgeState().verified, true);
  assert.equal(tab.closed, false);
});

test('ordinary navigation persists only after paired identity and readiness are accepted', async () => {
  const tab = fakeCardTab();
  const { values, emitMessage } = stubWindow({ openResult: tab });
  values.set('lw_chip_card_host', '192.168.50.29');
  values.set('lw_card_identity_v1', JSON.stringify({ version: 1, id: 'lw-paired-card' }));

  assert.equal(openCardBridge('192.168.50.30'), tab);
  assert.equal(values.get('lw_chip_card_host'), '192.168.50.29');
  assert.equal(getCardBridgeState().host, '192.168.50.30', 'the in-flight target is still tracked');
  assert.equal(getCardBridgeState().verified, false);

  emitMessage({
    origin: 'http://192.168.50.30',
    source: tab,
    data: { app: 'LightweaverCardBridge', type: 'ready', host: '192.168.50.30', version: 2 },
  });
  assert.equal(values.get('lw_chip_card_host'), '192.168.50.29', 'ready alone is not accepted identity/readiness');
  const identityRequest = tab.postMessages.at(-1).message;
  emitMessage({
    origin: 'http://192.168.50.30',
    source: tab,
    data: {
      app: 'LightweaverCardBridge', id: identityRequest.id, ok: true, version: 2,
      response: { cardId: 'lw-paired-card', firmwareVersion: '1.0.0', buildId: 'build-paired' },
    },
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(values.get('lw_chip_card_host'), '192.168.50.29', 'matching identity still waits for readiness');

  const statusPromise = sendCardBridgeRequest('status', {}, { host: '192.168.50.30', timeoutMs: 100 });
  const statusRequest = tab.postMessages.at(-1).message;
  emitMessage({
    origin: 'http://192.168.50.30',
    source: tab,
    data: {
      app: 'LightweaverCardBridge', id: statusRequest.id, ok: true, version: 2,
      response: {
        app: 'Lightweaver', provisioningContractVersion: 1,
        cardId: 'lw-paired-card', firmwareVersion: '1.0.0', buildId: 'build-paired',
        bootId: 'boot-paired', runtimePhase: 'ready', knownGoodProject: true,
        commandReady: true, outputReady: true,
      },
    },
  });
  await statusPromise;
  assert.equal(values.get('lw_chip_card_host'), '192.168.50.30');
  assert.equal(JSON.parse(values.get('lw_card_identity_v1')).address, '192.168.50.30');
});

test('a wrong-card identity response never persists the speculative candidate', async () => {
  const tab = fakeCardTab();
  const { values, emitMessage } = stubWindow({ openResult: tab });
  values.set('lw_chip_card_host', '192.168.50.33');
  values.set('lw_card_identity_v1', JSON.stringify({ version: 1, id: 'lw-expected-card' }));

  openCardBridge('192.168.50.34');
  emitMessage({
    origin: 'http://192.168.50.34', source: tab,
    data: { app: 'LightweaverCardBridge', type: 'ready', host: '192.168.50.34', version: 2 },
  });
  const identityRequest = tab.postMessages.at(-1).message;
  emitMessage({
    origin: 'http://192.168.50.34', source: tab,
    data: {
      app: 'LightweaverCardBridge', id: identityRequest.id, ok: true, version: 2,
      response: { cardId: 'lw-wrong-card', firmwareVersion: '1.0.0', buildId: 'build-wrong' },
    },
  });
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.equal(values.get('lw_chip_card_host'), '192.168.50.33');
  assert.equal(JSON.parse(values.get('lw_card_identity_v1')).address, undefined);
  assert.equal(getCardBridgeState().identityError, 'wrong-card');
});

test('bridge launch parameters preserve an existing card-installer payload', () => {
  const tab = fakeCardTab();
  const { win, opened } = stubWindow({ openResult: tab });
  win.location.href = 'https://led.mandalacodes.com/#screen=patterns';
  win.location.origin = 'https://led.mandalacodes.com';

  assert.equal(openLocalCardPage('192.168.50.32', {
    path: '/#lwconfig=YWJj&reboot=1',
    reason: 'card-installer',
  }).ok, true);
  const fragment = new URLSearchParams(new URL(opened[0].url).hash.slice(1));
  assert.equal(fragment.get('lwconfig'), 'YWJj');
  assert.equal(fragment.get('reboot'), '1');
  assert.equal(fragment.get('studioBridge'), '1');
  assert.equal(fragment.get('studioOrigin'), 'https://led.mandalacodes.com');
});

test('a blocked reconnect navigates the existing card window to the home-network host', () => {
  const tab = fakeCardTab();
  const { win, opened } = stubWindow({ openResult: tab });
  assert.equal(openCardBridge('192.168.4.1'), tab);
  assert.equal(opened.length, 1);

  win.open = (url, name, features) => {
    opened.push({ url, name, features });
    return null;
  };
  const moved = openCardBridge('192.168.18.70');
  assert.equal(moved, tab);
  assert.equal(getCardBridgeState().host, '192.168.18.70');
  assert.ok(
    tab.navigationCalls.some(url => String(url).includes('192.168.18.70'))
    || String(tab.location?.href || '').includes('192.168.18.70'),
    'the already-open card window must move to the station address without a new popup',
  );
});

test('a replaced Studio window cannot navigate a leftover card tab from the prior document', () => {
  const firstTab = fakeCardTab();
  stubWindow({ openResult: firstTab });
  assert.equal(openCardBridge('192.168.4.1'), firstTab);

  stubWindow({ openResult: null });
  assert.equal(openCardBridge('192.168.18.70'), null);
  assert.equal(firstTab.navigationCalls.length, 0);
});

test('a blocked repeat click reuses the tracked card window without revoking its lifecycle', () => {
  const tab = fakeCardTab();
  const { win } = stubWindow({ openResult: null });
  win.location.search = '?cardBridge=1&cardHost=192.168.50.31';
  win.parent = tab;
  assert.equal(bootstrapCardBridgeFromOpener(), true);
  const lifecycle = getCardBridgeState().lifecycle;

  const repeated = openLocalCardPage('192.168.50.31');
  assert.equal(repeated.ok, true);
  assert.equal(repeated.window, tab);
  assert.equal(getCardBridgeState().lifecycle, lifecycle);
  assert.equal(tab.focusCalls, 1);

  assert.equal(openCardBridge('192.168.50.31'), tab,
    'pattern-click acquisition reuses the same surviving bridge target');
  assert.equal(getCardBridgeState().lifecycle, lifecycle);
  assert.equal(tab.focusCalls, 2);
});

test('repeat visits reuse the one named card tab, same handle, and focus it', () => {
  const tab = fakeCardTab();
  const { opened } = stubWindow({ openResult: tab });

  const first = openLocalCardPage('192.168.50.4');
  assert.equal(first.ok, true);
  assert.equal(first.window, tab);
  assert.equal(opened.length, 1);
  assert.deepEqual(opened[0], { url: 'http://192.168.50.4/#studioBridge=1', name: CARD_BRIDGE_WINDOW_NAME, features: CARD_BRIDGE_UTILITY_WINDOW_FEATURES });
  const firstLifecycle = getCardBridgeState().lifecycle;

  const second = openLocalCardPage('192.168.50.4', { path: '/settings', reason: 'open-card-page' });
  assert.equal(second.ok, true);
  assert.equal(second.window, first.window, 'the same named window handle is reused');
  assert.equal(opened.length, 2);
  assert.deepEqual(opened[1], { url: 'http://192.168.50.4/settings#studioBridge=1', name: CARD_BRIDGE_WINDOW_NAME, features: CARD_BRIDGE_UTILITY_WINDOW_FEATURES });
  assert.equal(tab.focusCalls, 2, 'an already-open tab is focused');
  assert.ok(getCardBridgeState().lifecycle > firstLifecycle,
    'same-window same-host navigation starts a new revoked lifecycle');
});

test('a newly opened card page never grants command authority before its handshake', async () => {
  const tab = fakeCardTab();
  stubWindow({ openResult: tab });

  assert.equal(openLocalCardPage('192.168.50.5').ok, true);
  const state = getCardBridgeState();
  assert.equal(state.open, true, 'the named tab is tracked');
  assert.equal(state.host, '192.168.50.5');
  assert.equal(state.verified, false, 'the launch fragment alone is not transport readiness');
  assert.equal(state.identityVerified, false);

  await assert.rejects(
    sendCardBridgeRequest('control', { patternId: 'fire' }, { host: '192.168.50.5', timeoutMs: 25 }),
    error => error?.reason === 'identity-missing',
    'privileged sends stay locked until the new page performs its verified handshake',
  );
  assert.equal(tab.postMessageCalls, 0, 'no privileged message reaches the plain card page');
});

test('an empty host falls back to the stored local card host', () => {
  const tab = fakeCardTab();
  const { opened, values } = stubWindow({ openResult: tab });
  values.set('lw_chip_card_host', '192.168.50.6');
  assert.equal(openLocalCardPage().ok, true);
  assert.deepEqual(opened[0], { url: 'http://192.168.50.6/#studioBridge=1', name: CARD_BRIDGE_WINDOW_NAME, features: CARD_BRIDGE_UTILITY_WINDOW_FEATURES });
});

const handoffCorrelation = Object.freeze({
  host: '192.168.50.40',
  expectedCardId: 'lw-b0fe81f61b44',
  expectedFirmwareVersion: '1.0.0',
  expectedBuildId: 'build-exact-123',
  expectedBootId: 'boot-current',
  handoffGeneration: 4,
});
const handoffFlowId = 'flow-open-local-card-1234';

test('retarget reuses the tracked WindowProxy, revokes AP state, and rejects pending AP requests', async () => {
  const tab = fakeCardTab();
  const snapshots = [];
  let href = '';
  Object.defineProperty(tab, 'location', {
    configurable: true,
    value: {
      get href() { return href; },
      set href(value) {
        snapshots.push(getCardBridgeState());
        href = String(value);
      },
    },
  });
  const { opened, values } = stubWindow({ openResult: tab });
  window.location.href = 'https://led.mandalacodes.com/#screen=production';
  window.location.origin = 'https://led.mandalacodes.com';

  assert.equal(openLocalCardPage('192.168.4.1').ok, true);
  const pendingAp = sendCardBridgeRequest('status', {}, {
    host: '192.168.4.1',
    timeoutMs: 1000,
    retryOnTimeout: false,
  });
  const pendingResult = pendingAp.catch(error => error);

  const result = retargetCardBridge(handoffCorrelation.host, handoffCorrelation, { flowId: handoffFlowId });
  assert.equal(result.ok, true);
  assert.equal(result.state, 'retargeted');
  assert.equal(result.window, tab, 'the same tracked WindowProxy is navigated');
  assert.equal(opened.length, 1, 'retarget never calls window.open again');
  assert.equal((await pendingResult).reason, 'bridge-retargeted', 'pending AP work is rejected');
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].verified, false, 'readiness is revoked before navigation assignment');
  assert.equal(snapshots[0].card, null, 'identity is revoked before navigation assignment');
  assert.equal(snapshots[0].host, handoffCorrelation.host);
  assert.notEqual(values.get('lw_chip_card_host'), handoffCorrelation.host,
    'retarget alone cannot persist a station host before final verification');

  const target = new URL(href);
  assert.equal(target.origin, `http://${handoffCorrelation.host}`);
  assert.equal(target.pathname, '/');
  assert.equal(target.search, '');
  const fragment = new URLSearchParams(target.hash.slice(1));
  assert.deepEqual([...fragment.keys()].sort(), [
    'expectedBootId',
    'expectedCardId',
    'studioBridge',
    'studioOrigin',
    'wifiHandoff',
  ]);
  assert.equal(fragment.get('studioBridge'), '1');
  assert.equal(fragment.get('wifiHandoff'), '4');
  assert.equal(fragment.get('expectedCardId'), handoffCorrelation.expectedCardId);
  assert.equal(fragment.get('expectedBootId'), handoffCorrelation.expectedBootId);
  assert.equal(fragment.get('studioOrigin'), 'https://led.mandalacodes.com');
  assert.equal(href.includes('password'), false);
  assert.equal(href.includes('screen=production'), false);
});

test('retarget reports retryable missing and closed WindowProxy states', () => {
  stubWindow({ openResult: null });
  assert.deepEqual(
    retargetCardBridge(handoffCorrelation.host, handoffCorrelation, { flowId: handoffFlowId }),
    { ok: false, state: 'missing-window', reason: 'bridge-missing', retryable: true },
  );

  const closedTab = fakeCardTab();
  closedTab.closed = true;
  stubWindow({ openResult: closedTab });
  openLocalCardPage('192.168.4.1');
  assert.deepEqual(
    retargetCardBridge(handoffCorrelation.host, handoffCorrelation, { flowId: handoffFlowId }),
    { ok: false, state: 'closed-window', reason: 'bridge-closed', retryable: true },
  );
});

test('same correlation can retry through one WindowProxy while stale or changed duplicates gain no authority', () => {
  const tab = fakeCardTab();
  let assignments = 0;
  Object.defineProperty(tab, 'location', {
    configurable: true,
    value: {
      set href(_) { assignments += 1; },
    },
  });
  const { opened } = stubWindow({ openResult: tab });
  window.location.href = 'https://led.mandalacodes.com/';
  window.location.origin = 'https://led.mandalacodes.com';
  openLocalCardPage('192.168.4.1');

  assert.equal(retargetCardBridge(handoffCorrelation.host, handoffCorrelation, { flowId: handoffFlowId }).ok, true);
  const lifecycle = getCardBridgeState().lifecycle;
  const retry = retargetCardBridge(handoffCorrelation.host, handoffCorrelation, { flowId: handoffFlowId });
  assert.equal(retry.ok, true);
  assert.equal(retry.repeated, true);
  assert.ok(getCardBridgeState().lifecycle > lifecycle,
    'retry navigation revokes the prior page lifecycle without changing correlation authority');
  assert.equal(assignments, 2, 'the same proxy can retry navigation after the network switch');
  assert.equal(opened.length, 1);

  const stale = retargetCardBridge(handoffCorrelation.host, {
    ...handoffCorrelation,
    handoffGeneration: 3,
  }, { flowId: handoffFlowId });
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, 'stale-correlation');
  const changedDuplicate = retargetCardBridge(handoffCorrelation.host, {
    ...handoffCorrelation,
    expectedBootId: 'boot-other',
  }, { flowId: handoffFlowId });
  assert.equal(changedDuplicate.ok, false);
  assert.equal(changedDuplicate.reason, 'stale-correlation');
  assert.equal(assignments, 2, 'rejected correlations cannot navigate the bridge');
});

// F17-B: a named popup already open at a byte-identical URL is only focused by
// the browser (a same-document fragment navigation), so a card page that
// missed its 'ready' handshake -- an earlier tap left the tab open, or Studio
// reloaded -- could never be reached again. buildCardBridgeLaunchUrl now mints
// a fresh query-string attempt token on every call so a repeat open forces a
// real navigation; the launch fragment the card page actually parses stays
// byte-identical.
test('openCardBridge issues a distinct navigation URL on a repeat attempt', () => {
  const tab = fakeCardTab();
  const { opened } = stubWindow({ openResult: tab });

  openCardBridge('192.168.50.90');
  openCardBridge('192.168.50.90');

  assert.equal(opened.length, 2);
  const [first, second] = opened;
  assert.notEqual(
    first.url.split('#')[0],
    second.url.split('#')[0],
    'a repeat open must mint a distinct pre-fragment URL so a same-named popup re-executes instead of only refocusing',
  );
  assert.equal(
    new URL(first.url).hash,
    new URL(second.url).hash,
    'the launch fragment the card page parses must stay byte-identical across attempts',
  );
});

// The halfway "nudge" in acquireCardBridgeFromGesture exists to re-navigate a
// tab that opened but never posted 'ready' (a tab reused by name from an
// earlier session, with no live window.opener). It called
// navigateReservedCardBridgeWindow, which refuses to act unless
// bridgeReservedWindow still equals the target -- but nothing in this
// (unreserved) acquisition path ever sets bridgeReservedWindow, so the guard
// always failed and the nudge silently did nothing. This drives the real
// gesture flow (no reservedWindow) all the way to its timeout and asserts the
// tracked tab was actually re-navigated partway through.
test('the unverified-bridge nudge re-navigates the tracked window without requiring a reservation', async () => {
  const host = '192.168.50.91';
  const tab = fakeCardTab();
  const { opened } = stubWindow({ openResult: tab });

  const attempt = acquireCardBridgeFromGesture(host, { timeoutMs: 20 });
  assert.equal(opened.length, 1, 'the gesture opens the one named tab directly; nothing reserves it');
  const firstUrl = opened[0].url;

  await assert.rejects(attempt.ready, error => error?.reason === 'bridge-timeout');

  const renavigatedUrl = tab.location.href;
  assert.notEqual(renavigatedUrl, '', 'the halfway nudge must re-navigate the tab it already opened');
  assert.notEqual(
    renavigatedUrl.split('#')[0],
    firstUrl.split('#')[0],
    'a dead reservation guard left the nudge unable to touch a window nothing had reserved',
  );
});

// F24 — the card's own "Edit in Studio" button used to reload the opener tab
// (opener.location.href = <studio url>), which lost every bit of Studio's
// in-memory state. Firmware from bridgeVersion 7 on instead posts an
// 'open-studio' message to window.opener and Studio must apply the intent IN
// THIS TAB, without a reload. These tests drive that handler directly against
// the stubbed window+history used nowhere else in this file, since every
// other test here has no reason to track location.href assignments or
// history.replaceState calls.
//
// `stubWindow`'s `win.location` starts as a bare `{ search: '' }` object with
// no `href`/`hash`/`pathname`/`origin` and no `win.history` at all -- this
// helper adds exactly what applyOpenStudioBridgeMessage touches, and tracks
// every `location.href` assignment so a test can assert there were none (a
// reload is precisely the defect this handler exists to prevent).
function installOpenStudioLocationTracking(win, {
  origin = 'https://led.mandalacodes.com',
  pathname = '/',
  search = '',
  hash = '#screen=card&section=overview',
} = {}) {
  win.location.origin = origin;
  win.location.pathname = pathname;
  win.location.search = search;
  win.location.hash = hash;
  let hrefAssignments = 0;
  Object.defineProperty(win.location, 'href', {
    configurable: true,
    get() {
      return `${win.location.origin}${win.location.pathname}${win.location.search}${win.location.hash}`;
    },
    set() {
      hrefAssignments += 1;
    },
  });
  const replaceStateCalls = [];
  win.history = { replaceState: (state, title, url) => replaceStateCalls.push(url) };
  return { replaceStateCalls, hrefAssignments: () => hrefAssignments };
}

test('open-studio from the tracked bridge window at the resolved card origin applies the intent in place, without a reload', () => {
  const host = '192.168.50.100';
  const tab = fakeCardTab();
  const { win, emitMessage } = stubWindow({ openResult: tab });
  const location = installOpenStudioLocationTracking(win);

  assert.equal(openLocalCardPage(host).ok, true);
  emitMessage({
    origin: `http://${host}`, source: tab,
    data: { app: 'LightweaverCardBridge', type: 'ready', host, version: 7 },
  });
  assert.equal(win.focusCalls, 0);

  emitMessage({
    origin: `http://${host}`, source: tab,
    data: {
      app: 'LightweaverCardBridge', type: 'open-studio', version: 7,
      editLook: 'combo-aurora', editPattern: '',
      href: `http://${host}/#studioBridge=1`,
    },
  });

  assert.equal(win.location.hash, '#screen=pattern');
  assert.equal(location.hrefAssignments(), 0, 'location.href must never be assigned — that is a reload');
  assert.equal(location.replaceStateCalls.length, 1);
  assert.ok(location.replaceStateCalls[0].includes('editLook=combo-aurora'));
  assert.equal(win.focusCalls, 1, 'this Studio tab (window), not the card tab, is focused');
});

test('open-studio from a window other than the tracked bridge is ignored', () => {
  const host = '192.168.50.101';
  const tab = fakeCardTab();
  const impostor = fakeCardTab();
  const { win, emitMessage } = stubWindow({ openResult: tab });
  const location = installOpenStudioLocationTracking(win);

  assert.equal(openLocalCardPage(host).ok, true);
  emitMessage({
    origin: `http://${host}`, source: tab,
    data: { app: 'LightweaverCardBridge', type: 'ready', host, version: 7 },
  });

  emitMessage({
    origin: `http://${host}`, source: impostor,
    data: { app: 'LightweaverCardBridge', type: 'open-studio', version: 7, editLook: 'combo-x', editPattern: '' },
  });

  assert.equal(win.location.hash, '#screen=card&section=overview', 'an untracked source must not move the screen');
  assert.equal(location.replaceStateCalls.length, 0);
  assert.equal(location.hrefAssignments(), 0);
  assert.equal(win.focusCalls, 0);
});

test('open-studio from the tracked window but a mismatched origin is ignored', () => {
  const host = '192.168.50.102';
  const tab = fakeCardTab();
  const { win, emitMessage } = stubWindow({ openResult: tab });
  const location = installOpenStudioLocationTracking(win);

  assert.equal(openLocalCardPage(host).ok, true);
  emitMessage({
    origin: `http://${host}`, source: tab,
    data: { app: 'LightweaverCardBridge', type: 'ready', host, version: 7 },
  });

  emitMessage({
    origin: 'http://192.168.50.199', source: tab,
    data: { app: 'LightweaverCardBridge', type: 'open-studio', version: 7, editLook: 'combo-x', editPattern: '' },
  });

  assert.equal(win.location.hash, '#screen=card&section=overview', 'a mismatched origin must not move the screen');
  assert.equal(location.replaceStateCalls.length, 0);
  assert.equal(location.hrefAssignments(), 0);
});

test('open-studio prefers the message\'s own editLook/editPattern fields over a foreign-origin href', () => {
  const host = '192.168.50.103';
  const tab = fakeCardTab();
  const { win, emitMessage } = stubWindow({ openResult: tab });
  const location = installOpenStudioLocationTracking(win);

  assert.equal(openLocalCardPage(host).ok, true);
  emitMessage({
    origin: `http://${host}`, source: tab,
    data: { app: 'LightweaverCardBridge', type: 'ready', host, version: 7 },
  });

  emitMessage({
    origin: `http://${host}`, source: tab,
    data: {
      app: 'LightweaverCardBridge', type: 'open-studio', version: 7,
      editLook: 'combo-aurora', editPattern: '',
      href: 'https://evil.example/?editLook=zzz&editPattern=zzz',
    },
  });

  assert.equal(win.location.hash, '#screen=pattern');
  assert.equal(location.replaceStateCalls.length, 1);
  assert.ok(location.replaceStateCalls[0].includes('editLook=combo-aurora'));
  assert.ok(!location.replaceStateCalls[0].includes('zzz'), 'the foreign href must never be consulted when the message carries its own field');
});

test('open-studio falls back to the href\'s own query params only when the message carries neither field directly, and only for a same-origin href', () => {
  const host = '192.168.50.104';
  const tab = fakeCardTab();
  const { win, emitMessage } = stubWindow({ openResult: tab });
  const location = installOpenStudioLocationTracking(win, { origin: 'https://led.mandalacodes.com' });

  assert.equal(openLocalCardPage(host).ok, true);
  emitMessage({
    origin: `http://${host}`, source: tab,
    data: { app: 'LightweaverCardBridge', type: 'ready', host, version: 7 },
  });

  emitMessage({
    origin: `http://${host}`, source: tab,
    data: {
      app: 'LightweaverCardBridge', type: 'open-studio', version: 7,
      editLook: '', editPattern: '',
      href: 'https://led.mandalacodes.com/?cardBridge=1&editPattern=fire#screen=card&section=overview',
    },
  });

  assert.equal(win.location.hash, '#screen=pattern');
  assert.equal(location.replaceStateCalls.length, 1);
  assert.ok(location.replaceStateCalls[0].includes('editPattern=fire'));
});

test('open-studio with neither a direct field nor a same-origin href carries no intent, but still moves the hash', () => {
  const host = '192.168.50.105';
  const tab = fakeCardTab();
  const { win, emitMessage } = stubWindow({ openResult: tab });
  const location = installOpenStudioLocationTracking(win, { origin: 'https://led.mandalacodes.com' });

  assert.equal(openLocalCardPage(host).ok, true);
  emitMessage({
    origin: `http://${host}`, source: tab,
    data: { app: 'LightweaverCardBridge', type: 'ready', host, version: 7 },
  });

  emitMessage({
    origin: `http://${host}`, source: tab,
    data: {
      app: 'LightweaverCardBridge', type: 'open-studio', version: 7,
      editLook: '', editPattern: '',
      href: 'https://evil.example/?editLook=zzz',
    },
  });

  assert.equal(win.location.hash, '#screen=pattern');
  assert.equal(location.replaceStateCalls.length, 0, 'no intent to record, so no replaceState call');
});

// F28 — "Recover and verify card" then "Find my card" navigated the SAME
// Studio tab to the card's own address and stranded it (history.length is 1
// for a window reached this way, so history.back() is a no-op). Root cause:
// this Studio tab itself can carry window.name === CARD_BRIDGE_WINDOW_NAME
// (the card page's "Edit in Studio" handoff can leave it behind -- see
// bootstrapCardBridgeFromOpener's opener-less fallback in cardBridge.js).
// window.open(url, CARD_BRIDGE_WINDOW_NAME) then resolves to THIS browsing
// context per the HTML "choose a browsing context" algorithm and, with a
// real (non-empty) url, navigates it synchronously in place -- returning a
// truthy handle so nothing downstream notices.
//
// This stub models that self-match faithfully: window.open(url, name) that
// matches win.name resolves to `win` itself, and (matching real browser
// behavior) only actually mutates win.location.href when url is non-empty.
function stubWindowWithInheritedBridgeName({ openResult } = {}) {
  const stub = stubWindow({ openResult });
  const { win, opened } = stub;
  win.name = CARD_BRIDGE_WINDOW_NAME;
  win.location.href = 'https://led.mandalacodes.com/#screen=card&section=overview';
  win.open = (url, name, features) => {
    opened.push({ url, name, features });
    if (name === win.name) {
      if (url) win.location.href = url;
      return win;
    }
    return openResult;
  };
  return stub;
}

test('a Studio tab that inherited the bridge window name is never navigated in place by openCardBridge', () => {
  const tab = fakeCardTab();
  const { win, opened } = stubWindowWithInheritedBridgeName({ openResult: tab });
  const originalHref = win.location.href;

  const result = openCardBridge('192.168.50.60');

  assert.equal(win.location.href, originalHref,
    'this Studio tab must never be navigated by its own inherited bridge name');
  assert.equal(win.name, '', 'the inherited bridge name must be released');
  assert.equal(result, tab, 'a real, distinct card window is opened once the inherited name is released');
  assert.ok(opened.length >= 1, 'a real open was attempted');
  assert.notEqual(opened.at(-1).url, '', 'the attempt that succeeds opens a real navigable URL, not a blank probe');
  assert.equal(opened.at(-1).name, CARD_BRIDGE_WINDOW_NAME);
});

test('a Studio tab that inherited the bridge window name is never adopted as a bridge target either', () => {
  const { win, opened } = stubWindowWithInheritedBridgeName({ openResult: null });
  win.location.search = '?cardBridge=1&cardHost=192.168.50.61';
  win.opener = null;
  win.parent = win;

  // With no separate named card tab left to find (window.open('', name)
  // resolves to this same, self-named window), bootstrap must report no
  // opener bridge rather than adopting this window as its own target.
  // (cardBridge.js keeps module-level bridge state across tests in this
  // file, so this only asserts the return value and the name release, not
  // getCardBridgeState().open -- see the file-level comment above.)
  assert.equal(bootstrapCardBridgeFromOpener(), false);
  assert.equal(win.name, '', 'the inherited name is released even on the empty-url adoption probe');
  assert.ok(opened.some(call => call.url === '' && call.name === CARD_BRIDGE_WINDOW_NAME));
});

test('an ordinary Studio tab (no inherited bridge name) is unaffected: openCardBridge still opens a distinct handle', () => {
  const tab = fakeCardTab();
  const { win, opened } = stubWindow({ openResult: tab });
  assert.equal(win.name, undefined, 'a normal Studio tab carries no bridge name to begin with');

  const result = openCardBridge('192.168.50.62');

  assert.equal(result, tab);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].name, CARD_BRIDGE_WINDOW_NAME);
  assert.equal(win.name, undefined, 'a window that never carried the bridge name is left untouched');
});

test('releaseInheritedBridgeWindowName only clears a window that actually carries the bridge name', () => {
  const { win } = stubWindow({ openResult: null });
  win.name = 'some-other-window-name';
  assert.equal(releaseInheritedBridgeWindowName(win), false);
  assert.equal(win.name, 'some-other-window-name');

  win.name = CARD_BRIDGE_WINDOW_NAME;
  assert.equal(releaseInheritedBridgeWindowName(win), true);
  assert.equal(win.name, '');
});

test('background recovery reuses a live card popup without navigating or reopening one after close', () => {
  const host = '192.168.50.119';
  const tab = fakeCardTab();
  const { opened } = stubWindow({ openResult: tab });

  assert.equal(connectCardLink(host, { background: true }), null,
    'background recovery must not create a popup when none is already owned');
  assert.equal(opened.length, 0);

  assert.equal(openCardBridge(host), tab);
  assert.equal(opened.length, 1);

  assert.equal(connectCardLink('192.168.50.120', { background: true }), null,
    'a popup for another host must not be treated as this recovery target');
  assert.equal(opened.length, 1);

  assert.equal(connectCardLink(host, { background: true }), tab);
  assert.equal(opened.length, 1, 'background recovery must not navigate or focus the card popup');
  assert.equal(tab.focusCalls, 0);

  tab.closed = true;
  assert.equal(connectCardLink(host, { background: true }), null);
  assert.equal(opened.length, 1, 'closing the popup cancels background reopening');

  tab.closed = false;
  assert.equal(connectCardLink(host), tab, 'an explicit connect still opens the card page');
  assert.equal(opened.length, 2);
});
