import test from 'node:test';
import assert from 'node:assert/strict';
import { openUsbWifiSession, PREVIOUS_WIFI_RESTORED } from './usbWifiProvisioning.js';
import {
  CHANGE_WIFI_OVER_USB_LABEL, canChangeWifiOverUsb, describeUsbHello, usbHelloNextStep, usbWifiSetupMessage,
} from './usbCardHelloFollowUp.js';

const expected = { cardId: 'lw-123456789abc', firmwareVersion: '1.2.21', buildId: 'a'.repeat(40), buildNumber: 123 };

function fakePort(reply) {
  const decoder = new TextDecoder();
  let controller;
  let input = '';
  return { async open() {
    this.readable = new ReadableStream({ start(c) { controller = c; } });
    this.writable = new WritableStream({ write(bytes) {
      input += decoder.decode(bytes, { stream: true });
      let end;
      while ((end = input.indexOf('\n')) >= 0) {
        const request = JSON.parse(input.slice(0, end));
        input = input.slice(end + 1);
        const result = reply(request);
        if (result) controller.enqueue(new TextEncoder().encode(JSON.stringify(result) + '\n'));
      }
    } });
  }, async close() {} };
}
function response(request, extra = {}) {
  return { ...expected, bootId: 'boot-new', protocol: 'lightweaver-usb-wifi', version: 1, id: request.id,
    command: request.command, ok: true, usbWifiProvisioning: true, wifi: {}, ...extra };
}

test('a card that can change Wi-Fi over USB says so, and an older card does not', async () => {
  const newer = await openUsbWifiSession({
    port: fakePort(r => response(r, { usbWifiChange: true, freshInstallEligible: false })), expected,
  });
  assert.equal(newer.identity.usbWifiChange, true);
  assert.equal(newer.identity.freshInstallEligible, false);
  await newer.close();
  const older = await openUsbWifiSession({ port: fakePort(r => response(r, { freshInstallEligible: false })), expected });
  assert.equal(older.identity.usbWifiChange, false);
  await older.close();
});

test('a failed change tells the owner the card went back to its previous Wi-Fi', async () => {
  let attemptId;
  let statuses = 0;
  const port = fakePort(r => {
    if (r.command === 'provision') attemptId = r.id;
    if (r.command === 'status') statuses += 1;
    // The failure is reported first; the previous network is back a moment later.
    const restored = r.command === 'status' && statuses >= 1;
    return response(r, { usbWifiChange: true, attemptId,
      wifi: { handoffGeneration: 2, joinFailed: true, failureReason: 'authentication_failed', previousRestored: restored } });
  });
  const session = await openUsbWifiSession({ port, expected });
  const result = await session.join({ ssid: 'Home', password: 'secret123' }, { pollMs: 10 });
  assert.equal(result.state, 'failed');
  assert.equal(result.previousRestored, true);
  assert.match(result.message, /authentication/i);
  assert.ok(result.message.endsWith(PREVIOUS_WIFI_RESTORED));
  assert.equal(PREVIOUS_WIFI_RESTORED, 'The card went back to its previous Wi-Fi, and your project is unchanged.');
  assert.doesNotMatch(result.message, /—/);
  await session.close();
});

test('an older card failure is reported at once, without the previous-network sentence', async () => {
  let attemptId;
  const port = fakePort(r => {
    if (r.command === 'provision') attemptId = r.id;
    return response(r, { attemptId, wifi: { handoffGeneration: 2, joinFailed: true, failureReason: 'ssid_not_found' } });
  });
  const session = await openUsbWifiSession({ port, expected });
  const started = Date.now();
  const result = await session.join({ ssid: 'Home', password: 'secret123' });
  assert.equal(result.state, 'failed');
  assert.equal(result.previousRestored, false);
  assert.ok(Date.now() - started < 1000);
  assert.doesNotMatch(result.message, /previous Wi-Fi/);
  await session.close();
});

const ON_WIFI = { cardId: 'lw-b0fe81f61b44', firmwareVersion: '1.2.21', buildNumber: 3300, freshInstallEligible: false,
  usbWifiChange: true, wifi: { stationIp: '192.168.18.70' } };

test('next step: only a card that advertises usbWifiChange is sent to USB Wi-Fi setup when it holds a project', () => {
  const off = { ...ON_WIFI, wifi: { stationIp: '' } };
  assert.equal(usbHelloNextStep(off), 'usb-wifi-setup');
  assert.equal(usbHelloNextStep({ ...off, usbWifiChange: false }), 'join-card-network');
  assert.equal(usbHelloNextStep({ ...off, usbWifiChange: undefined }), 'join-card-network');
  assert.equal(usbHelloNextStep(ON_WIFI), 'connect-wifi');
  // The owner asking to change Wi-Fi on a card that is already on it.
  assert.equal(usbHelloNextStep(ON_WIFI, { changeWifi: true }), 'usb-wifi-setup');
  assert.equal(usbHelloNextStep({ ...ON_WIFI, usbWifiChange: false }, { changeWifi: true }), 'connect-wifi');
});

test('the quiet Wi-Fi entry shows only for a card that is on Wi-Fi and can change it', () => {
  assert.equal(canChangeWifiOverUsb(ON_WIFI), true);
  assert.equal(canChangeWifiOverUsb({ ...ON_WIFI, usbWifiChange: false }), false);
  assert.equal(canChangeWifiOverUsb({ ...ON_WIFI, wifi: { stationIp: '' } }), false);
  assert.equal(canChangeWifiOverUsb(null), false);
  assert.equal(CHANGE_WIFI_OVER_USB_LABEL, 'Change Wi-Fi over USB');
});

test('the setup sentence says the project stays only for a card that holds one', () => {
  assert.equal(usbWifiSetupMessage(ON_WIFI), 'Choose the Wi-Fi for this card. Your project stays on it.');
  assert.equal(usbWifiSetupMessage({ ...ON_WIFI, freshInstallEligible: true }),
    'Exact card and firmware verified. Choose a network or enter its name.');
  assert.equal(usbWifiSetupMessage({ cardId: 'lw-b0fe81f61b44', freshInstallEligible: true }),
    'Exact card and firmware verified. Choose a network or enter its name.');
  assert.doesNotMatch(usbWifiSetupMessage(ON_WIFI), /—/);
});

test('the hello sentence names the card and what it plays', () => {
  assert.equal(describeUsbHello({ ...ON_WIFI, hasProject: true, projectName: 'Hall lotus', cardName: 'Hallway' }),
    'Hallway (lw-b0fe81f61b44). Firmware 1.2.21, build 3300. On Wi-Fi at 192.168.18.70. Plays Hall lotus.');
  assert.equal(describeUsbHello({ ...ON_WIFI, hasProject: false, projectName: 'Lightweaver', cardName: '' }),
    'Lightweaver card lw-b0fe81f61b44. Firmware 1.2.21, build 3300. On Wi-Fi at 192.168.18.70. No project on it yet.');
  // An older card says nothing about a project, which is not "no project".
  assert.equal(describeUsbHello({ ...ON_WIFI, hasProject: null }),
    'Lightweaver card lw-b0fe81f61b44. Firmware 1.2.21, build 3300. On Wi-Fi at 192.168.18.70.');
  assert.equal(describeUsbHello({ ...ON_WIFI, hasProject: true, projectName: '' }),
    'Lightweaver card lw-b0fe81f61b44. Firmware 1.2.21, build 3300. On Wi-Fi at 192.168.18.70. Plays a project.');
});
