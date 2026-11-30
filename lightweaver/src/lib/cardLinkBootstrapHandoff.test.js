import assert from 'node:assert/strict';
import test from 'node:test';
import { getCardBridgeState, openLocalCardPage, retargetCardBridge } from './cardBridge.js';
import { bootstrapCardLink, getSharedCardLink } from './cardLink.js';

test('late Studio startup preserves a verified replacement handoff and its config-only authority', { timeout: 4000 }, async () => {
  const stationHost = '192.168.18.91';
  const previousCard = { version: 1, id: 'lw-aaaaaaaaaaaa', firmwareVersion: '1.0.0', buildId: 'a'.repeat(40) };
  const flowId = 'flow-browser-wifi-123456789';
  const status = {
    app: 'Lightweaver', provisioningContractVersion: 1,
    cardId: 'lw-bbbbbbbbbbbb', firmwareVersion: '2.0.0', buildId: 'b'.repeat(40),
    bootId: 'boot-replacement-b', runtimePhase: 'factory', mode: 'factory-flash', source: 'defaults',
    knownGoodProject: false, commandReady: false, outputReady: false,
    wifi: {
      transport: 'station', transition: 'handoff-ready', transitionPending: true, apActive: true,
      stationIp: stationHost, ip: stationHost, handoffGeneration: 12,
    },
  };
  const messages = [];
  const values = new Map([['lw_card_identity_v1', JSON.stringify(previousCard)]]);
  const window = new EventTarget();
  const emit = data => {
    const event = new Event('message');
    Object.defineProperties(event, {
      data: { value: { app: 'LightweaverCardBridge', version: 2, ...data } },
      origin: { value: `http://${stationHost}` },
      source: { value: cardPage },
    });
    window.dispatchEvent(event);
  };
  const cardPage = {
    closed: false,
    focus() {},
    location: { href: '' },
    postMessage({ type, id }) {
      messages.push(type);
      if (type === 'wifi-handoff-ack') {
        status.wifi = { ...status.wifi, transition: 'station', transitionPending: false, apActive: false };
      }
      const response = type === 'status' || type === 'firmware-info' ? structuredClone(status) : { ok: true };
      queueMicrotask(() => emit({ id, ok: true, response }));
    },
  };
  window.open = () => cardPage;
  window.location = new URL('https://led.mandalacodes.com/#screen=card&section=overview');
  window.localStorage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  };
  globalThis.window = window;
  const link = getSharedCardLink();
  try {
    assert.equal(openLocalCardPage('192.168.4.1').ok, true);
    assert.equal(retargetCardBridge(stationHost, {
      host: stationHost,
      expectedCardId: status.cardId,
      expectedFirmwareVersion: status.firmwareVersion,
      expectedBuildId: status.buildId,
      expectedBootId: status.bootId,
      handoffGeneration: status.wifi.handoffGeneration,
    }, { flowId }).ok, true);
    const verified = new Promise(resolve => {
      const unsubscribe = link.subscribe(() => {
        if (!link.getState().handoffStationVerified) return;
        unsubscribe();
        resolve(link.getState());
      });
    });
    emit({ type: 'ready', host: stationHost });
    const readyLink = await verified;
    assert.equal(readyLink.cardBlank, true);
    assert.equal(getCardBridgeState().initialConfigAuthority, true);
    assert.equal(getCardBridgeState().runtimeCommandReady, false);

    const priorMessages = [...messages];
    const restored = await bootstrapCardLink();
    assert.equal(restored.state, 'connected-bridge');
    assert.equal(restored.handoffFlowId, flowId);
    assert.equal(restored.cardBlank, true);
    assert.equal(getCardBridgeState().initialConfigAuthority, true);
    assert.deepEqual(messages, priorMessages, 'startup leaves correlated bridge traffic to its owner');
    assert.equal(messages.filter(type => type === 'wifi-handoff-ack').length, 1);
    assert.deepEqual(JSON.parse(values.get('lw_card_identity_v1')), previousCard);
  } finally {
    link.destroy();
    delete globalThis.window;
  }
});
