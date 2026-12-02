import test from 'node:test';
import assert from 'node:assert/strict';
import { helloUsbCard } from './usbCardHello.js';
import { connectHelloCardOverWifi, describeUsbHello, usbHelloNextStep } from './usbCardHelloFollowUp.js';

const GOOD = {
  cardId: 'lw-b0fe81f61b44', bootId: 'boot-1', firmwareVersion: '1.2.19', buildId: 'a'.repeat(40),
  buildNumber: 3205, freshInstallEligible: false, ok: true,
  wifi: { transition: 'station', stationIp: '192.168.18.70', apActive: false },
};

// reply(request) returns an array of lines (objects or raw strings) to emit.
function fakePort(reply, { openFails = false } = {}) {
  const decoder = new TextDecoder();
  const port = { writes: [], closed: 0, opened: 0 };
  let controller; let input = '';
  port.open = async () => {
    port.opened += 1;
    if (openFails) throw new Error('busy');
    port.readable = new ReadableStream({ start(c) { controller = c; } });
    port.writable = new WritableStream({ write(bytes) {
      input += decoder.decode(bytes, { stream: true });
      let end;
      while ((end = input.indexOf('\n')) >= 0) {
        const request = JSON.parse(input.slice(0, end)); input = input.slice(end + 1);
        port.writes.push(request);
        for (const line of reply(request) || []) {
          controller.enqueue(new TextEncoder().encode((typeof line === 'string' ? line : JSON.stringify(line)) + '\n'));
        }
      }
    } });
  };
  port.close = async () => { port.closed += 1; };
  return port;
}
const ok = (request, extra = {}) => ({ ...GOOD, protocol: 'lightweaver-usb-wifi', version: 1, id: request.id, command: 'hello', ...extra });

test('valid reply resolves a frozen identity and closes the port', async () => {
  const port = fakePort(r => [ok(r)]);
  const hello = await helloUsbCard({ port, timeoutMs: 1500 });
  assert.equal(hello.cardId, GOOD.cardId);
  assert.equal(hello.buildNumber, 3205);
  assert.equal(hello.wifi.stationIp, '192.168.18.70');
  assert.ok(Object.isFrozen(hello) && Object.isFrozen(hello.wifi));
  assert.deepEqual(Object.keys(port.writes[0]).sort(), ['command', 'id', 'protocol', 'version']);
  assert.equal(port.writes[0].command, 'hello');
  assert.equal(port.closed, 1);
});

test('the hello returns the project and card name fields when the card sends them', async () => {
  const extra = { projectId: 'hall-lotus', projectName: ' Hall lotus ', projectRevision: 4, projectFingerprint: 'f'.repeat(16),
    hasProject: true, cardName: ' Hallway ', usbWifiChange: true };
  const hello = await helloUsbCard({ port: fakePort(r => [ok(r, extra)]), timeoutMs: 1500 });
  assert.equal(hello.projectId, 'hall-lotus');
  assert.equal(hello.projectName, 'Hall lotus');
  assert.equal(hello.projectRevision, 4);
  assert.equal(hello.projectFingerprint, 'f'.repeat(16));
  assert.equal(hello.hasProject, true);
  assert.equal(hello.cardName, 'Hallway');
  assert.equal(hello.usbWifiChange, true);
});

test('an older card sends none of them and nothing is guessed', async () => {
  const hello = await helloUsbCard({ port: fakePort(r => [ok(r)]), timeoutMs: 1500 });
  assert.equal(hello.hasProject, null);
  assert.equal(hello.projectRevision, null);
  assert.equal(hello.projectName, '');
  assert.equal(hello.cardName, '');
  assert.equal(hello.usbWifiChange, false);
});

test('malformed or oversize project and name fields are dropped or bounded', async () => {
  const hello = await helloUsbCard({ port: fakePort(r => [ok(r, {
    projectName: 'n'.repeat(500), cardName: 'c'.repeat(500), projectId: 42, projectRevision: -1, hasProject: 'yes', usbWifiChange: 'true',
  })]), timeoutMs: 1500 });
  assert.equal(hello.projectName.length, 48);
  assert.equal(hello.cardName.length, 32);
  assert.equal(hello.projectId, '');
  assert.equal(hello.projectRevision, null);
  assert.equal(hello.hasProject, null);
  assert.equal(hello.usbWifiChange, false);
});

test('garbage before the reply line is ignored', async () => {
  const port = fakePort(r => ['boot noise {{', '{"protocol":"other"}', ok(r)]);
  const hello = await helloUsbCard({ port, timeoutMs: 1500 });
  assert.equal(hello?.cardId, GOOD.cardId);
  assert.equal(port.closed, 1);
});

test('a reply with a different id is not accepted', async () => {
  const port = fakePort(r => [ok(r, { id: 'someone-else' })]);
  assert.equal(await helloUsbCard({ port, timeoutMs: 300 }), null);
  assert.equal(port.closed, 1);
});

test('a malformed card id, version or build number resolves null', async () => {
  for (const extra of [{ cardId: 'lw-xyz' }, { firmwareVersion: 'one' }, { buildNumber: 1.5 }, { bootId: '' }, { ok: false }]) {
    const port = fakePort(r => [ok(r, extra)]);
    assert.equal(await helloUsbCard({ port, timeoutMs: 200 }), null, JSON.stringify(extra));
    assert.equal(port.closed, 1);
  }
});

test('silence resolves null and the port is closed', async () => {
  const port = fakePort(() => []);
  const started = Date.now();
  assert.equal(await helloUsbCard({ port, timeoutMs: 250 }), null);
  assert.ok(Date.now() - started < 1500);
  assert.equal(port.closed, 1);
});

test('a port that fails to open resolves null', async () => {
  const port = fakePort(() => [], { openFails: true });
  assert.equal(await helloUsbCard({ port, timeoutMs: 250 }), null);
  assert.equal(port.opened, 1);
});

test('describeUsbHello words the result and the update', () => {
  assert.equal(describeUsbHello(GOOD, 3300),
    'Lightweaver card lw-b0fe81f61b44. Firmware 1.2.19, build 3205. On Wi-Fi at 192.168.18.70. Update ready: build 3300.');
  const off = { ...GOOD, wifi: { stationIp: '', transition: 'ap', apActive: true } };
  assert.match(describeUsbHello(off, 3205), /Not on Wi-Fi yet\.$/);
  assert.doesNotMatch(describeUsbHello(GOOD, 3300), /—/);
});

test('next step follows the station address then eligibility', () => {
  assert.equal(usbHelloNextStep(GOOD), 'connect-wifi');
  const off = { ...GOOD, wifi: { stationIp: '192.168.4.1' } };
  assert.equal(usbHelloNextStep({ ...off, freshInstallEligible: true }), 'usb-wifi-setup');
  assert.equal(usbHelloNextStep(off), 'join-card-network');
});

test('Wi-Fi connect passes the USB card id as the expected id and reports a different card', async () => {
  const calls = [];
  const connected = await connectHelloCardOverWifi(GOOD, { select: async (record, options) => {
    calls.push([record, options.connect]); return { ok: true, connected: true, card: { id: record.id } };
  } });
  assert.deepEqual(calls, [[{ id: GOOD.cardId, host: '192.168.18.70' }, true]]);
  assert.equal(connected.ok, true);
  const wrong = await connectHelloCardOverWifi(GOOD, { select: async () => ({ ok: false, reason: 'wrong-card' }) });
  assert.equal(wrong.message, 'A different card answered at that address.');
  const none = await connectHelloCardOverWifi({ ...GOOD, wifi: { stationIp: '' } }, { select: async () => { throw new Error('no'); } });
  assert.equal(none.reason, 'no-address');
});
