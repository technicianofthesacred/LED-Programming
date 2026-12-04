import test from 'node:test';
import assert from 'node:assert/strict';
import { compareStructure, checkMirrorPixels, checkStaticColours, parseCardFrame, runWallCheck, wallWiringLine } from './wallCheck.js';
import { mirrorSource } from './groupings.js';

const TOTAL = 12;
const config = {
  led: { pixels: TOTAL },
  zones: [
    { id: 'left', label: 'Left', ranges: [{ start: 0, count: 6 }] },
    { id: 'right', label: 'Right', ranges: [{ start: 6, count: 4 }], mirrorOf: 'left', mirrorFlip: true },
    { id: 'rest', label: 'Rest', ranges: [{ start: 10, count: 2 }] },
  ],
  zoneSets: [[{ id: 'only', label: 'Only', ranges: [{ start: 0, count: TOTAL }] }]],
};
const cardZones = zones => ({ zones: zones.map(zone => ({ ...zone })) });

// A frame where the mirror copies its source, stretched and flipped as the card does.
function pixelsWithMirror(breakAt = -1) {
  const px = new Uint8Array(TOTAL * 3);
  for (let i = 0; i < 6; i += 1) px.set([10 * (i + 1), 5, 200 - i], i * 3);
  for (let k = 0; k < 4; k += 1) px.set(px.subarray(mirrorSource(3 - k, 4, 6) * 3, mirrorSource(3 - k, 4, 6) * 3 + 3), (6 + k) * 3);
  px.set([1, 2, 3], 10 * 3); px.set([4, 5, 6], 11 * 3);
  if (breakAt >= 0) px[(6 + breakAt) * 3] ^= 0xff;
  return px;
}

function frameBytes({ flags = 0, zoneSet = 0, start = 0, pixels, counter = 1 } = {}) {
  const count = pixels.length / 3;
  const out = new Uint8Array(20 + pixels.length);
  const view = new DataView(out.buffer);
  out.set([76, 87, 70, 49, flags, 2, zoneSet, 255]);
  view.setUint16(8, TOTAL, true); view.setUint16(10, start, true); view.setUint16(12, count, true);
  view.setUint32(14, 1234, true); view.setUint16(18, counter, true);
  out.set(pixels, 20);
  return out;
}

const status = (extra = {}) => ({ bootId: 'b1', stateRevision: 1, currentId: 'ocean', capabilities: { frameReadback: 1 }, led: { pixels: TOTAL }, ...extra });

function readers({ pixels = pixelsWithMirror(), flags = 0, zoneSet = 0, zones = config.zones, statuses = [status()] } = {}) {
  let call = 0;
  return {
    expectedConfig: config,
    readStatus: async () => statuses[Math.min(call++, statuses.length - 1)],
    readZones: async () => cardZones(zones),
    readFrame: async (start, count) => frameBytes({ flags, zoneSet, start, pixels: pixels.subarray(start * 3, (start + count) * 3) }),
  };
}

test('a frame parses: header fields and pixels, with a 20-byte header too', () => {
  const frame = parseCardFrame(frameBytes({ flags: 9, zoneSet: 1, pixels: pixelsWithMirror() }));
  assert.equal(frame.streaming, true);
  assert.equal(frame.midFade, true);
  assert.equal(frame.zoneSet, 1);
  assert.equal(frame.count, TOTAL);
  assert.equal(frame.counter, 1);
  const base = frameBytes({ pixels: pixelsWithMirror(), counter: 7 });
  const wide = new Uint8Array(base.length + 2);
  wide.set(base.subarray(0, 20)); wide.set(base.subarray(20), 22);
  assert.equal(parseCardFrame(wide).pixels.length, TOTAL * 3, 'a 22-byte header with a 32-bit counter reads too');
  assert.equal(parseCardFrame(base).counter, 7);
  assert.throws(() => parseCardFrame(new Uint8Array(30)), /not a frame/);
});

test('structure is exact: ranges, mirrors and flips must match', () => {
  assert.equal(compareStructure(config.zones, config.zones).ok, true);
  const moved = config.zones.map(zone => (zone.id === 'rest' ? { ...zone, ranges: [{ start: 9, count: 3 }] } : zone));
  assert.match(compareStructure(config.zones, moved).problem, /Rest covers different LEDs/);
  const unflipped = config.zones.map(zone => (zone.id === 'right' ? { ...zone, mirrorFlip: false } : zone));
  assert.match(compareStructure(config.zones, unflipped).problem, /other direction/);
  assert.match(compareStructure(config.zones, config.zones.slice(0, 2)).problem, /missing/);
  assert.match(compareStructure(config.zones.slice(0, 2), config.zones).problem, /also plays/);
});

test('mirror pixels are exact under the stretch rule with flip', () => {
  assert.deepEqual(checkMirrorPixels(pixelsWithMirror(), config.zones), { ok: true, checked: 1, problem: '' });
  const broken = checkMirrorPixels(pixelsWithMirror(2), config.zones);
  assert.equal(broken.ok, false);
  assert.match(broken.problem, /Right does not copy Left at LED 3/);
  // The same pixels read as an unflipped mirror do not match.
  const unflipped = config.zones.map(zone => (zone.id === 'right' ? { ...zone, mirrorFlip: false } : zone));
  assert.equal(checkMirrorPixels(pixelsWithMirror(), unflipped).ok, false);
});

test('static colour within a tolerance', () => {
  const px = new Uint8Array(TOTAL * 3);
  for (let i = 10; i < 12; i += 1) px.set([100, 100, 100], i * 3);
  assert.equal(checkStaticColours(px, config.zones, { rest: [110, 95, 100] }).ok, true);
  assert.match(checkStaticColours(px, config.zones, { rest: [200, 100, 100] }).problem, /Rest shows the wrong colour/);
});

test('the wall check says one sentence, and what is wrong when it is', async () => {
  const good = await runWallCheck(readers());
  assert.equal(good.ok, true);
  assert.equal(good.sentence, 'The wall matches Studio: 3 parts in the right place, 1 mirror copying pixel for pixel.');

  const bad = await runWallCheck(readers({ pixels: pixelsWithMirror(1) }));
  assert.equal(bad.ok, false);
  assert.match(bad.sentence, /^The wall does not match: Right does not copy Left/);

  const wrongZones = await runWallCheck(readers({ zones: config.zones.slice(0, 2) }));
  assert.match(wrongZones.sentence, /not playing this layout yet \(Rest is missing from the card\). Save to card/);

  const onSet = await runWallCheck(readers({ zoneSet: 1, zones: config.zoneSets[0] }));
  assert.equal(onSet.ok, true, 'the playing set is the frame header\'s');

  const old = await runWallCheck({ ...readers(), readStatus: async () => status({ capabilities: {} }) });
  assert.match(old.sentence, /cannot show what its lights hold/);
});

test('a frame read mid-fade, streaming or after a look change is read again, then given up on', async () => {
  const fading = await runWallCheck(readers({ flags: 8 }));
  assert.equal(fading.ok, false);
  assert.equal(fading.tries, 3);
  assert.match(fading.sentence, /changing look/);
  assert.match((await runWallCheck(readers({ flags: 1 }))).sentence, /streaming/);

  // The look changes under the first read, then holds: the second try passes.
  const statuses = [status(), status({ currentId: 'fire' }), status({ currentId: 'fire' }), status({ currentId: 'fire' })];
  const settled = await runWallCheck(readers({ statuses }));
  assert.equal(settled.ok, true);
  assert.equal(settled.tries, 2);
});

const wiredConfig = { ...config, led: { pixels: TOTAL, outputs: [{ id: 'out1', pin: 16, pixels: 8, segments: [{ id: 'a', count: 8, direction: 'forward' }] }, { id: 'out2', pin: 17, pixels: 4, segments: [{ id: 'b', count: 4, direction: 'forward' }] }] } };
const heldOutputs = [{ id: 'out1', pin: 16, pixels: 8, segments: [{ id: 'a', count: 8, direction: 'forward' }] }, { id: 'out2', pin: 17, pixels: 4, segments: [{ id: 'b', count: 4, direction: 'forward' }] }];

test('the wiring line says what matches, and says nothing when the card did not report outputs', () => {
  assert.deepEqual(wallWiringLine(undefined, wiredConfig.led.outputs), { known: false, ok: true, sentence: '' });
  assert.deepEqual(wallWiringLine(heldOutputs, undefined), { known: false, ok: true, sentence: '' });
  const same = wallWiringLine(heldOutputs, wiredConfig.led.outputs);
  assert.equal(same.ok, true);
  assert.equal(same.sentence, 'The card matches this wiring: 2 pins, 2 strips, 12 LEDs.');
  const flipped = wallWiringLine(heldOutputs, [{ ...wiredConfig.led.outputs[0], segments: [{ id: 'a', count: 8, direction: 'reverse' }] }, wiredConfig.led.outputs[1]]);
  assert.equal(flipped.ok, false);
  assert.match(flipped.sentence, /runs the other way on the card. Save to card to send this wiring.$/);
});

test('the wall check leads with the wiring, and a wiring difference wins over the zones', async () => {
  const good = await runWallCheck({ ...readers({ statuses: [status({ outputs: heldOutputs })] }), expectedConfig: wiredConfig });
  assert.equal(good.ok, true);
  assert.equal(good.sentence, 'The card matches this wiring: 2 pins, 2 strips, 12 LEDs. The wall matches Studio: 3 parts in the right place, 1 mirror copying pixel for pixel.');

  const earlier = [{ ...heldOutputs[0], pixels: 6, segments: [{ id: 'a', count: 6, direction: 'forward' }] }, heldOutputs[1]];
  // Even with zones that would fail, and a card too old to read frames, the wiring sentence is the answer.
  const bad = await runWallCheck({ ...readers({ statuses: [status({ outputs: earlier, capabilities: {} })], zones: config.zones.slice(0, 2) }), expectedConfig: wiredConfig });
  assert.equal(bad.ok, false);
  assert.equal(bad.sentence, 'The card still has the earlier wiring: GPIO 16 has 6 LEDs on the card and 8 here. Save to card to send this wiring.');
});
