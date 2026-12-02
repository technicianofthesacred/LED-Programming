import test from 'node:test';
import assert from 'node:assert/strict';
import {
  USB_NEEDS_CHROME_NOTE, holdUsbWifiChange, offersWifiChangeOverUsb, takeUsbWifiChange, usbUnavailableNote, usbWifiChangeHint,
} from './usbWifiChangeEntry.js';

const hello = extra => ({ cardId: 'lw-441bf681feb0', wifi: { stationIp: '' }, ...extra });

test('the entry is offered only when the card says it can change Wi-Fi over USB', () => {
  assert.equal(offersWifiChangeOverUsb(hello({ usbWifiChange: true })), true);
  assert.equal(offersWifiChangeOverUsb(hello({ usbWifiChange: true, wifi: { stationIp: '192.168.1.20' } })), true);
  assert.equal(offersWifiChangeOverUsb(hello({ usbWifiChange: false })), false);
  assert.equal(offersWifiChangeOverUsb(hello({})), false);
  assert.equal(offersWifiChangeOverUsb(null), false);
});

test('the no-cable line shows only without Web Serial and with a known card', () => {
  assert.equal(usbUnavailableNote({ hasSerial: false, hasKnownCard: true }), USB_NEEDS_CHROME_NOTE);
  assert.equal(usbUnavailableNote({ hasSerial: true, hasKnownCard: true }), '');
  assert.equal(usbUnavailableNote({ hasSerial: false, hasKnownCard: false }), '');
  assert.ok(!USB_NEEDS_CHROME_NOTE.includes(String.fromCharCode(0x2014)));
});

test('the hint reuses the existing sentence', () => {
  assert.equal(usbWifiChangeHint(hello({ usbWifiChange: true })), 'Choose the Wi-Fi for this card. Your project stays on it.');
});

test('the hand-off is held once, expires, and refuses a card without the capability', () => {
  const port = {};
  assert.equal(holdUsbWifiChange({ hello: hello({ usbWifiChange: false }), port }), false);
  assert.equal(takeUsbWifiChange(), null);
  assert.equal(holdUsbWifiChange({ hello: hello({ usbWifiChange: true }), port }, 1000), true);
  assert.equal(takeUsbWifiChange(1000 + 61_000), null);
  holdUsbWifiChange({ hello: hello({ usbWifiChange: true }), port }, 1000);
  assert.equal(takeUsbWifiChange(2000).port, port);
  assert.equal(takeUsbWifiChange(2000), null);
});
