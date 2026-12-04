import assert from 'node:assert/strict';
import test from 'node:test';
import { cardRewire, cardRewireReasonText } from './cardRewireRule.js';

const seg = (id, count, direction = 'forward') => ({ id, count, direction });
const output = (id, pin, segments) => ({ id, pin, pixels: segments.reduce((sum, s) => sum + s.count, 0), segments });
const card = (outputs, extra = {}) => ({ ledType: 'WS2812B', maxMilliamps: 2000, outputs, ...extra });
const config = (outputs, led = {}) => ({ led: { type: 'WS2812B', maxMilliamps: 2000, outputs, ...led } });

const base = card([output('o1', 16, [seg('a', 10), seg('b', 10)]), output('o2', 17, [seg('c', 5)])]);
const same = config([output('o1', 16, [seg('a', 10), seg('b', 10)]), output('o2', 17, [seg('c', 5)])]);
const NEW = { powerSavesDirectly: 1, directionSavesDirectly: 1 };
const OLDER_THAN_POWER = {};
const FUTURE = { segmentsSaveDirectly: 1 };

test('an unchanged project is never a rewire, on any card', () => {
  for (const caps of [null, OLDER_THAN_POWER, NEW, FUTURE]) {
    assert.deepEqual(cardRewire(base, same, caps).reasons, []);
    assert.equal(cardRewire(base, same, caps).staged, false);
  }
});

test('a pin move stages on every card', () => {
  const moved = config([output('o1', 18, [seg('a', 10), seg('b', 10)]), output('o2', 17, [seg('c', 5)])]);
  for (const caps of [null, NEW, FUTURE]) assert.deepEqual(cardRewire(base, moved, caps).reasons, ['pin']);
});

test('output count and chipset stage on every card', () => {
  const fewer = config([output('o1', 16, [seg('a', 10), seg('b', 10)])]);
  const chip = config(same.led.outputs, { type: 'WS2811' });
  for (const caps of [null, NEW, FUTURE]) {
    assert.deepEqual(cardRewire(base, fewer, caps).reasons, ['outputs']);
    assert.deepEqual(cardRewire(base, chip, caps).reasons, ['chipset']);
  }
});

test('lengths on a multi-run output save directly: counts never stage', () => {
  const longer = config([output('o1', 16, [seg('a', 14), seg('b', 20)]), output('o2', 17, [seg('c', 9)])]);
  for (const caps of [null, NEW, FUTURE]) assert.equal(cardRewire(base, longer, caps).staged, false);
});

test('cutting or joining runs stages until the card saves segments directly', () => {
  const cut = config([output('o1', 16, [seg('a', 10), seg('b', 5), seg('b2', 5)]), output('o2', 17, [seg('c', 5)])]);
  const joined = config([output('o1', 16, [seg('a', 20)]), output('o2', 17, [seg('c', 5)])]);
  for (const caps of [null, NEW]) {
    assert.deepEqual(cardRewire(base, cut, caps).reasons, ['cuts']);
    assert.deepEqual(cardRewire(base, joined, caps).reasons, ['cuts']);
  }
  assert.equal(cardRewire(base, cut, FUTURE).staged, false);
  assert.equal(cardRewire(base, joined, FUTURE).staged, false);
});

test('reordering runs stages until the card saves segments directly', () => {
  const reordered = config([output('o1', 16, [seg('b', 10), seg('a', 10)]), output('o2', 17, [seg('c', 5)])]);
  assert.deepEqual(cardRewire(base, reordered, NEW).reasons, ['order']);
  assert.equal(cardRewire(base, reordered, FUTURE).staged, false);
});

test('an output renamed stages, and saves directly once segments do', () => {
  const renamed = config([output('first', 16, [seg('a', 10), seg('b', 10)]), output('o2', 17, [seg('c', 5)])]);
  assert.deepEqual(cardRewire(base, renamed, NEW).reasons, ['outputs']);
  assert.equal(cardRewire(base, renamed, FUTURE).staged, false);
});

test('direction stages on cards older than directionSavesDirectly only', () => {
  const flipped = config([output('o1', 16, [seg('a', 10), seg('b', 10, 'reverse')]), output('o2', 17, [seg('c', 5)])]);
  assert.deepEqual(cardRewire(base, flipped, { powerSavesDirectly: 1 }).reasons, ['direction']);
  assert.deepEqual(cardRewire(base, flipped, null).reasons, ['direction']);
  for (const caps of [NEW, FUTURE]) {
    const result = cardRewire(base, flipped, caps);
    assert.equal(result.staged, false);
    assert.equal(result.directionChanged, true);
  }
});

test('the power ceiling stages on cards older than powerSavesDirectly only', () => {
  const stronger = config(same.led.outputs, { maxMilliamps: 4000 });
  assert.deepEqual(cardRewire(base, stronger, null).reasons, ['power']);
  assert.deepEqual(cardRewire(base, stronger, {}).reasons, ['power']);
  for (const caps of [{ powerSavesDirectly: 1 }, NEW, FUTURE]) {
    const result = cardRewire(base, stronger, caps);
    assert.equal(result.staged, false);
    assert.equal(result.powerChanged, true);
  }
});

test('reasons come back together and in one order', () => {
  const moved = config([output('o1', 18, [seg('b', 10, 'reverse'), seg('a', 10)])], { type: 'WS2811', maxMilliamps: 500 });
  assert.deepEqual(cardRewire(base, moved, null).reasons, ['outputs', 'pin', 'chipset', 'order', 'direction', 'power']);
});

test('a card with no segments reported is read as one whole run, like the push client', () => {
  const plain = card([{ id: 'main', pin: 16, pixels: 8 }]);
  assert.equal(cardRewire(plain, config([{ id: 'main', pin: 16, pixels: 12 }]), NEW).staged, false);
  assert.equal(cardRewire(plain, config([{ id: 'main', pin: 16, pixels: 8, segments: [seg('main-full', 8)] }]), NEW).staged, false);
  assert.deepEqual(cardRewire(plain, config([{ id: 'main', pin: 16, pixels: 8, segments: [seg('x', 4), seg('y', 4)] }]), NEW).reasons, ['cuts']);
});

test('segmentsKnown false skips run checks instead of guessing them', () => {
  const unknown = { ...base, segmentsKnown: false, outputs: base.outputs.map(({ segments, ...rest }) => rest) };
  assert.equal(cardRewire(unknown, same, NEW).staged, false);
  const moved = config([output('o1', 18, [seg('a', 10), seg('b', 10)]), output('o2', 17, [seg('c', 5)])]);
  assert.deepEqual(cardRewire(unknown, moved, NEW).reasons, ['pin']);
});

test('shapes of both callers are read: status envelope, previous config, runtime package', () => {
  assert.equal(cardRewire({ outputs: [{ gpio: 16, count: 8 }] }, { config: { led: { outputs: [{ id: 'm', pin: 16, pixels: 8 }] } } }, NEW).staged, false);
  assert.deepEqual(cardRewire({ led: { outputs: [{ pin: 16, pixels: 8 }] } }, { led: { outputs: [{ pin: 17, pixels: 8 }] } }, NEW).reasons, ['pin']);
});

test('a card holding no outputs takes its first wiring directly, as the firmware does', () => {
  assert.equal(cardRewire({ outputs: [] }, same, null).staged, false);
  // Nothing read at all is not "no outputs": it stays on the careful side.
  assert.equal(cardRewire({}, same, null).staged, true);
});

test('reasons have plain words for the owner', () => {
  assert.equal(cardRewireReasonText(['pin']), 'moves wiring between pins');
  assert.equal(cardRewireReasonText(['cuts']), 'changes how the strips are wired in order');
  assert.equal(cardRewireReasonText(['direction']), 'flips a strip');
  assert.equal(cardRewireReasonText([]), 'changes the wiring');
});
