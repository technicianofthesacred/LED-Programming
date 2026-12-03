import test from 'node:test';
import assert from 'node:assert/strict';
import { averageRgb, colourName, parseApproval, parseAvfoundationVideo, renderReport, cardFromStatus, describeCard, CAPABILITIES } from './station-lib.mjs';

test('approval needs a well-formed card id', () => {
  assert.equal(parseApproval('').ok, false);
  assert.equal(parseApproval('{').ok, false);
  assert.equal(parseApproval('{"cards":[{"id":"nope"}]}').ok, false);
  const ok = parseApproval('{"cards":[{"id":"lw-b0fe81f61b44"}]}');
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.cards, ['lw-b0fe81f61b44']);
});

test('avfoundation listing keeps cameras, drops screens and audio', () => {
  const stderr = [
    '[AVFoundation indev @ 0x1] AVFoundation video devices:',
    '[AVFoundation indev @ 0x1] [0] FaceTime HD Camera',
    '[AVFoundation indev @ 0x1] [1] Capture screen 0',
    '[AVFoundation indev @ 0x1] AVFoundation audio devices:',
    '[AVFoundation indev @ 0x1] [0] MacBook Pro Microphone',
  ].join('\n');
  assert.deepEqual(parseAvfoundationVideo(stderr), [{ index: 0, name: 'FaceTime HD Camera' }]);
});

test('average colour and its name', () => {
  const px = Buffer.from([250, 10, 10, 240, 20, 0]);
  const avg = averageRgb(px, 2);
  assert.deepEqual(avg, { r: 245, g: 15, b: 5 });
  assert.equal(colourName(avg), 'red');
  assert.equal(colourName({ r: 5, g: 5, b: 5 }), 'dark');
  assert.equal(colourName({ r: 230, g: 230, b: 225 }), 'white');
  assert.equal(colourName({ r: 10, g: 200, b: 30 }), 'green');
  assert.equal(colourName({ r: 10, g: 30, b: 200 }), 'blue');
});

test('card status is read from either payload shape', () => {
  assert.equal(describeCard(cardFromStatus({ cardId: 'lw-1', firmwareVersion: '1.2.21', buildNumber: 0, projectName: 'Tree' })), 'lw-1, firmware 1.2.21 (build 0), project "Tree"');
  assert.equal(describeCard(cardFromStatus({})), 'answered, but did not name itself');
});

test('report lists every capability and counts the ready ones', () => {
  const report = renderReport({ 'bench-usb': { ok: true, detail: '/dev/cu.usbmodem11101' } });
  assert.match(report, /1 of 8 ready/);
  for (const cap of CAPABILITIES) assert.ok(report.includes(cap.label));
});
