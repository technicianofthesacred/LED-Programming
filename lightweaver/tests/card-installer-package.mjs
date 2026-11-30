import assert from 'node:assert/strict';
import { makeCardRuntimePackage } from '../src/lib/cardRuntimeContract.js';
import {
  buildCardConfigHandoffUrl,
  cardStorageJson,
  decodeCardConfigHandoffPayload,
  pushConfigToCard,
} from '../src/lib/cardPushClient.js';
import { prepareCardStoragePayload } from '../src/lib/cardStoragePayload.js';
import { productionWiringDigest } from '../src/lib/productionWiringIdentity.js';
import {
  bootstrapCardBridgeFromOpener,
  sendCardBridgeRequest,
  verifyCardBridgeIdentity,
} from '../src/lib/cardBridge.js';

const pkg = makeCardRuntimePackage({
  projectName: 'Customer Piece',
  mode: 'website-flash',
  led: {
    pixels: 44,
    colorOrder: 'GRB',
    brightnessLimit: 0.5,
    outputs: [{ id: 'main', name: 'Main', pin: 16, pixels: 44 }],
  },
  controls: {
    encoder: {
      a: 4,
      b: 5,
      press: 0,
      alternatePress: 6,
      rotateDirection: 'clockwise-brighter',
      brightnessStep: 18,
      patternCycleIds: ['aurora', 'ember', 'scanner'],
    },
  },
});

const body = JSON.stringify(pkg.config);
assert.match(body, /"mode":"website-flash"/);
assert.match(body, /"patternCycleIds":\["aurora","ember","scanner"\]/);
assert.equal(pkg.config.led.outputs[0].pin, 16);
assert.equal(pkg.config.controls.encoder.press, 0);

const prepared = prepareCardStoragePayload(pkg);
assert.equal(cardStorageJson(pkg), prepared.json);
const handoffUrl = buildCardConfigHandoffUrl('lightweaver.local', pkg);
assert.ok(handoffUrl.startsWith('http://lightweaver.local/#lwconfig='));
const handoffParams = new URL(handoffUrl).hash.slice(1);
const handoffPayload = new URLSearchParams(handoffParams).get('lwconfig');
assert.equal(decodeCardConfigHandoffPayload(handoffPayload), prepared.json);
assert.deepEqual(JSON.parse(decodeCardConfigHandoffPayload(handoffPayload)), prepared.config);
assert.equal(new URLSearchParams(handoffParams).get('reboot'), '1');

{
  const calls = [];
  const values = new Map([['lw_card_identity_v1', JSON.stringify({ version: 1, id: 'lw-config-expected' })]]);
  globalThis.window = {
    location: { protocol: 'http:' },
    localStorage: {
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
      removeItem: key => values.delete(key),
    },
  };
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    return { ok: true, json: async () => ({ cardId: 'lw-config-wrong' }) };
  };
  await assert.rejects(
    pushConfigToCard(pkg, { host: '192.168.18.70', autoDiscover: false }),
    error => error?.reason === 'wrong-card',
  );
  assert.deepEqual(calls.map(call => call.url), ['http://192.168.18.70/api/firmware-info']);
  delete globalThis.window;
}

const requests = [];
globalThis.fetch = async (url, options = {}) => {
  requests.push({ url, options });
  if (String(url).startsWith('http://lightweaver.local/')) {
    throw new TypeError('mDNS failed');
  }
  if (String(url).endsWith('/api/status')) {
    return {
      ok: true,
      json: async () => ({ ok: true, led: { pixels: 44 } }),
    };
  }
  if (String(url).endsWith('/api/firmware-info')) {
    return {
      ok: true,
      json: async () => ({
        outputs: [
          { id: 'outer', pin: 16, pixels: 22 },
          { id: 'inner', pin: 17, pixels: 22 },
        ],
      }),
    };
  }
  if (String(url).endsWith('/api/wiring/candidate')) {
    return {
      ok: true,
      json: async () => ({ ok: true, state: 'staged', activationId: 'installer-layout-candidate' }),
    };
  }
  throw new Error(`unexpected request ${url}`);
};

await assert.rejects(
  pushConfigToCard(pkg, { host: 'lightweaver.local', timeoutMs: 1000, reboot: 'if-needed' }),
  error => error?.reason === 'layout-mismatch',
);

requests.length = 0;
const pushed = await pushConfigToCard(pkg, {
  host: 'lightweaver.local',
  timeoutMs: 1000,
  reboot: 'if-needed',
  allowLayoutChange: true,
});
assert.equal(pushed.state, 'staged');
assert.equal(pushed.activationId, 'installer-layout-candidate');
assert.equal(pushed.saved, undefined);
assert.equal(pushed.rebooting, undefined);
// A .local name that does not resolve is asked once, not three times: the
// fallback to the card's own address must not wait ~6 s behind retries.
assert.deepEqual(requests.map(request => request.url), [
  'http://lightweaver.local/api/firmware-info',
  'http://lightweaver.local/api/config',
  'http://lightweaver.local/api/status',
  'http://192.168.4.1/api/status',
  'http://192.168.4.1/api/firmware-info',
  'http://192.168.4.1/api/wiring/candidate',
]);
const stagedRequest = requests.find(request => request.url === 'http://192.168.4.1/api/wiring/candidate');
assert.equal(stagedRequest.options.method, 'POST');
const stagedPayload = JSON.parse(stagedRequest.options.body);
const expectedWiringDigest = await productionWiringDigest(prepared.config.led);
assert.ok(Number.isSafeInteger(stagedPayload.candidate.wiringRevision) && stagedPayload.candidate.wiringRevision > 0);
assert.match(stagedPayload.candidate.wiringDigest, /^[a-f0-9]{64}$/);
assert.deepEqual(stagedPayload, {
  candidate: { ...prepared.config, wiringRevision: 1, wiringDigest: expectedWiringDigest },
});

// Once the card is reachable, a layout change stages only: no active config
// write, activation, or reboot is authorized by allowLayoutChange alone.
requests.length = 0;
const stagedDirect = await pushConfigToCard(pkg, {
  host: '192.168.4.1',
  timeoutMs: 1000,
  reboot: 'if-needed',
  allowLayoutChange: true,
  autoDiscover: false,
});
assert.equal(stagedDirect.state, 'staged');
assert.equal(stagedDirect.activationId, 'installer-layout-candidate');
assert.equal(stagedDirect.saved, undefined);
assert.equal(stagedDirect.rebooting, undefined);
// The look list is read before the candidate goes out (L1): a light count
// change is exactly this staged write, and on live Studio 2738 it carried one
// look and wiped five off the real card. The read changes nothing on the card;
// a look list that cannot be read does not block the save.
assert.deepEqual(requests.map(request => request.url), [
  'http://192.168.4.1/api/firmware-info',
  'http://192.168.4.1/api/patterns',
  'http://192.168.4.1/api/wiring/candidate',
]);
assert.deepEqual(JSON.parse(requests[2].options.body), stagedPayload);

requests.length = 0;
globalThis.fetch = async (url, options = {}) => {
  requests.push({ url, options });
  if (String(url).endsWith('/api/firmware-info')) {
    return {
      ok: true,
      json: async () => ({ outputs: [{ id: 'main', pin: 16, pixels: 44 }] }),
    };
  }
  if (String(url).endsWith('/api/config')) {
    return {
      ok: true,
      json: async () => ({ ok: true, saved: true, requiresReboot: true }),
    };
  }
  if (String(url).endsWith('/api/reboot')) {
    return {
      ok: true,
      json: async () => ({ ok: true, message: 'rebooting' }),
    };
  }
  throw new Error(`unexpected request ${url}`);
};

const pushedAfterFirmwareRequestedReboot = await pushConfigToCard(pkg, {
  host: 'lightweaver.local',
  timeoutMs: 1000,
  reboot: 'if-needed',
  autoDiscover: false,
});
assert.equal(pushedAfterFirmwareRequestedReboot.saved, true);
assert.equal(pushedAfterFirmwareRequestedReboot.rebooting, true);
assert.deepEqual(requests.map(request => request.url), [
  'http://lightweaver.local/api/firmware-info',
  'http://lightweaver.local/api/patterns',
  'http://lightweaver.local/api/config',
  'http://lightweaver.local/api/reboot',
]);

requests.length = 0;
globalThis.fetch = async (url, options = {}) => {
  requests.push({ url, options });
  if (String(url).endsWith('/api/firmware-info')) {
    return {
      ok: true,
      json: async () => ({
        piece: { id: 'other-project', name: 'Other Project' },
        outputs: [{ id: 'main', pin: 16, pixels: 44 }],
      }),
    };
  }
  throw new Error(`unexpected request ${url}`);
};

await assert.rejects(
  pushConfigToCard(pkg, {
    host: 'lightweaver.local',
    timeoutMs: 1000,
    reboot: 'if-needed',
    autoDiscover: false,
  }),
  error => error?.reason === 'project-mismatch' &&
    /Other Project/.test(error.message) &&
    /Customer Piece/.test(error.message),
);
assert.deepEqual(requests.map(request => request.url), [
  'http://lightweaver.local/api/firmware-info',
]);

const bridgeMessages = [];
let bridgeCurrentOutputs = [{ id: 'main', pin: 16, pixels: 44 }];
const listeners = new Map();
const bridgeWindow = {
  postMessage(message, targetOrigin) {
    bridgeMessages.push({ message, targetOrigin });
    setTimeout(() => {
      listeners.get('message')?.({
        origin: 'http://lightweaver.local',
        source: bridgeWindow,
        data: {
          app: 'LightweaverCardBridge',
          id: message.id,
          ok: true,
          response: message.type === 'firmware-info'
            ? {
              ok: true, cardId: 'lw-installer-test', firmwareVersion: '1.0.0',
              buildId: 'installer-test-build', outputs: bridgeCurrentOutputs,
            }
            : message.type === 'status'
              ? {
                app: 'Lightweaver', provisioningContractVersion: 1,
                cardId: 'lw-installer-test', firmwareVersion: '1.0.0', buildId: 'installer-test-build',
                bootId: 'installer-test-boot', runtimePhase: 'ready', knownGoodProject: true,
                commandReady: true, outputReady: true,
              }
              : { ok: true, saved: true },
        },
      });
    }, 0);
  },
};
globalThis.window = {
  location: {
    protocol: 'https:',
    search: '?cardBridge=1&cardHost=lightweaver.local',
  },
  opener: bridgeWindow,
  localStorage: {
    getItem: key => ({
      lw_card_identity_v1: JSON.stringify({ version: 1, id: 'lw-installer-test' }),
      lw_chip_card_host: 'lightweaver.local',
    })[key] ?? null,
    setItem: () => {},
  },
  addEventListener(type, listener) {
    listeners.set(type, listener);
  },
  removeEventListener(type, listener) {
    if (listeners.get(type) === listener) listeners.delete(type);
  },
  dispatchEvent: () => {},
};
globalThis.CustomEvent = class CustomEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.detail = init.detail;
  }
};

bootstrapCardBridgeFromOpener();
await verifyCardBridgeIdentity('lightweaver.local');
await sendCardBridgeRequest('status', {}, { host: 'lightweaver.local' });
bridgeMessages.length = 0;

const bridgePushed = await pushConfigToCard(pkg, {
  host: 'lightweaver.local',
  timeoutMs: 1000,
  reboot: 'if-needed',
});
assert.equal(bridgePushed.saved, true);
assert.equal(bridgeMessages[0].message.type, 'firmware-info');
// The look list is read before a same-project save (L1).
assert.equal(bridgeMessages[1].message.type, 'patterns');
assert.equal(bridgeMessages[2].message.type, 'config');
assert.equal(bridgeMessages[2].message.reboot, false);
assert.deepEqual(bridgeMessages[2].message.payload, prepared.config);

bridgeMessages.length = 0;
bridgeCurrentOutputs = [{ id: 'outer', pin: 16, pixels: 22 }, { id: 'inner', pin: 17, pixels: 22 }];
await assert.rejects(
  pushConfigToCard(pkg, {
    host: 'lightweaver.local',
    timeoutMs: 1000,
    reboot: 'if-needed',
  }),
  error => error?.reason === 'layout-mismatch',
);
assert.equal(bridgeMessages.length, 1);
assert.equal(bridgeMessages[0].message.type, 'firmware-info');

const oversizedPackage = {
  format: 'lightweaver-card-runtime-package',
  config: {
    version: 1,
    mode: 'website-flash',
    led: { pixels: 4, outputs: [{ id: 'main', pin: 16, pixels: 4 }] },
    looks: [{ id: 'huge', label: 'Huge', unknownFutureField: 'x'.repeat(5000) }],
  },
};
const callsBeforeOverflow = { fetch: 0, bridge: bridgeMessages.length };
globalThis.fetch = async () => {
  callsBeforeOverflow.fetch += 1;
  throw new Error('overflow must fail before fetch');
};
await assert.rejects(
  pushConfigToCard(oversizedPackage, {
    host: 'lightweaver.local',
    timeoutMs: 50,
    autoDiscover: false,
  }),
  error => error?.reason === 'config-too-large' && error.bytes > error.maxBytes,
);
assert.equal(callsBeforeOverflow.fetch, 0);
assert.equal(bridgeMessages.length, callsBeforeOverflow.bridge);
assert.throws(
  () => buildCardConfigHandoffUrl('lightweaver.local', oversizedPackage),
  error => error?.reason === 'config-too-large' && error.bytes > error.maxBytes,
);

console.log('card-installer-package tests passed');
