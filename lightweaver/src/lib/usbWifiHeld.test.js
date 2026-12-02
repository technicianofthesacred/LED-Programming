import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  heldUsbWifiChange, peekUsbWifiChange, stashUsbWifiChange, takeUsbWifiChange, useUsbWifiChange,
} from './usbWifiHeld.js';

const onWifiWithProject = { cardId: 'lw-b0fe81f61b44', usbWifiChange: true, wifi: { stationIp: '192.168.18.70' } };
const port = { open() {} };

test('only a card on Wi-Fi that says it can change Wi-Fi over USB is held', () => {
  assert.deepEqual(heldUsbWifiChange(onWifiWithProject, port), { hello: onWifiWithProject, port });
  assert.equal(heldUsbWifiChange({ ...onWifiWithProject, usbWifiChange: false }, port), null);
  assert.equal(heldUsbWifiChange({ ...onWifiWithProject, wifi: {} }, port), null);
  assert.equal(heldUsbWifiChange(null, port), null);
});

test('a card handed over from the Connection Center is taken exactly once', () => {
  stashUsbWifiChange({ hello: onWifiWithProject, port });
  assert.equal(peekUsbWifiChange().port, port);
  assert.equal(takeUsbWifiChange().hello, onWifiWithProject);
  assert.equal(takeUsbWifiChange(), null);
  stashUsbWifiChange({ hello: onWifiWithProject });
  assert.equal(peekUsbWifiChange(), null);
});

test('the hook starts empty, or with the card it is given', () => {
  let seen;
  const Probe = ({ initial }) => { seen = useUsbWifiChange(initial); return null; };
  renderToStaticMarkup(React.createElement(Probe, {}));
  assert.equal(seen.held, null);
  const initial = { hello: onWifiWithProject, port };
  renderToStaticMarkup(React.createElement(Probe, { initial }));
  assert.equal(seen.held, initial);
  assert.equal(typeof seen.hold, 'function');
  assert.equal(typeof seen.clear, 'function');
});
