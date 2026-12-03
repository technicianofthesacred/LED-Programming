import test from 'node:test';
import assert from 'node:assert/strict';
import { compareCardWiring, differencesFor, wiringGuardFor, wiringSentence } from './cardWiringMatch.js';

const seg = (id, count, direction = 'forward') => ({ id, count, direction });
const out = (id, pin, segments) => ({ id, pin, pixels: segments.reduce((s, x) => s + x.count, 0), segments });
const base = () => [
  out('out1', 16, [seg('a', 30), seg('b', 20)]),
  out('out2', 17, [seg('c', 60)]),
  out('out3', 18, [seg('d', 38)]),
];

test('identical wiring matches and says what it matched', () => {
  const result = compareCardWiring(base(), base());
  assert.equal(result.matches, true);
  assert.deepEqual(result.differences, []);
  assert.equal(result.sentence, 'The card matches this wiring: 3 pins, 4 strips, 148 LEDs.');
});

test('ids are compared in their sanitised form', () => {
  const project = [out('out1', 16, [seg('Strip A', 30)])];
  const card = [out('out1', 16, [seg('strip-a', 30)])];
  assert.equal(compareCardWiring(card, project).matches, true);
});

test('a pin moved to another GPIO', () => {
  const project = base();
  project[2] = out('out3', 21, [seg('d', 38)]);
  const result = compareCardWiring(base(), project);
  assert.equal(result.matches, false);
  assert.deepEqual(result.differences.map(d => [d.kind, d.pin]).sort(), [['pin', 18], ['pin', 21]]);
  assert.match(result.sentence, /GPIO 21 is not set up on the card yet/);
});

test('a different count on a pin names both numbers', () => {
  const project = base();
  project[1] = out('out2', 17, [seg('c', 72)]);
  const result = compareCardWiring(base(), project);
  assert.deepEqual(result.differences.map(d => d.kind), ['pin-count']);
  assert.equal(result.sentence, 'The card still has the earlier wiring: GPIO 17 has 60 LEDs on the card and 72 here.');
});

test('strips reordered on a pin', () => {
  const project = base();
  project[0] = out('out1', 16, [seg('b', 20), seg('a', 30)]);
  const result = compareCardWiring(base(), project);
  assert.deepEqual(result.differences.map(d => d.kind), ['order']);
  assert.match(result.sentence, /the strips on GPIO 16 are in a different order on the card/);
});

test('reorder is found by counts when ids are the same shape but absent', () => {
  const card = [{ pin: 16, pixels: 50, segments: [{ count: 30, direction: 'forward' }, { count: 20, direction: 'forward' }] }];
  const project = [{ pin: 16, pixels: 50, segments: [{ count: 20, direction: 'forward' }, { count: 30, direction: 'forward' }] }];
  assert.deepEqual(compareCardWiring(card, project).differences.map(d => d.kind), ['order']);
});

test('cut and join change the number of strips', () => {
  const cut = base();
  cut[0] = out('out1', 16, [seg('a', 30), seg('b', 10), seg('b2', 10)]);
  assert.deepEqual(compareCardWiring(base(), cut).differences.map(d => d.kind), ['cuts']);
  const joined = base();
  joined[0] = out('out1', 16, [seg('a', 50)]);
  assert.deepEqual(compareCardWiring(base(), joined).differences.map(d => d.kind), ['cuts']);
});

test('a cut moved to other LEDs', () => {
  const project = base();
  project[0] = out('out1', 16, [seg('a', 25), seg('b', 25)]);
  assert.deepEqual(compareCardWiring(base(), project).differences.map(d => d.kind), ['count']);
});

test('a flipped strip', () => {
  const project = base();
  project[0] = out('out1', 16, [seg('a', 30, 'reverse'), seg('b', 20)]);
  const result = compareCardWiring(base(), project);
  assert.deepEqual(result.differences.map(d => d.kind), ['direction']);
  assert.match(result.sentence, /a strip on GPIO 16 runs the other way on the card/);
});

test('an extra or missing output', () => {
  const missing = base().slice(0, 2);
  const result = compareCardWiring(missing, base());
  assert.deepEqual(result.differences.map(d => [d.kind, d.pin]), [['pin', 18]]);
  assert.match(result.sentence, /GPIO 18 is not set up on the card yet/);
  const extra = compareCardWiring(base(), missing);
  assert.match(extra.sentence, /GPIO 18 is on the card but not in this project/);
});

test('pins in another order on the card', () => {
  const card = [base()[1], base()[0], base()[2]];
  assert.deepEqual(compareCardWiring(card, base()).differences.map(d => d.kind), ['outputs']);
});

test('a blank card has nothing', () => {
  for (const blank of [[], null, undefined]) {
    const result = compareCardWiring(blank, base());
    assert.equal(result.matches, false);
    assert.equal(result.differences[0].kind, 'outputs');
    assert.equal(result.sentence, 'The card has no wiring saved yet.');
  }
});

test('a card without segments is one full forward segment per pin', () => {
  const card = [{ id: 'out1', pin: 16, pixels: 50 }, { id: 'out2', gpio: 17, count: 60 }, { id: 'out3', pin: 18, pixels: 38 }];
  const result = compareCardWiring(card, base());
  assert.deepEqual(result.differences.map(d => [d.kind, d.pin]), [['cuts', 16]]);
  const oneStrip = base();
  oneStrip[0] = out('out1', 16, [seg('a', 50)]);
  assert.equal(compareCardWiring(card, oneStrip).matches, true);
});

test('names at most two differences, then how many more', () => {
  const card = [out('o1', 1, [seg('a', 10)]), out('o2', 2, [seg('b', 10)]), out('o3', 3, [seg('c', 10)])];
  const project = [out('o1', 1, [seg('a', 11)]), out('o2', 2, [seg('b', 12)]), out('o3', 3, [seg('c', 13)])];
  const result = compareCardWiring(card, project);
  assert.equal(result.differences.length, 3);
  assert.equal(result.sentence,
    'The card still has the earlier wiring: GPIO 1 has 10 LEDs on the card and 11 here; GPIO 2 has 10 LEDs on the card and 12 here; and 1 more.');
  assert.equal(wiringSentence([]), '');
});

test('physical streams only care about pins, counts and pin order', () => {
  const project = base();
  project[0] = out('out1', 16, [seg('a', 30, 'reverse'), seg('b', 20)]);
  const { differences } = compareCardWiring(base(), project);
  assert.deepEqual(differencesFor('physical', differences), []);
  assert.equal(differencesFor('logical', differences).length, 1);
  const guard = wiringGuardFor('physical', base(), project);
  assert.equal(guard.state, 'differs');
  assert.equal(guard.blocks, false);
  assert.equal(wiringGuardFor('logical', base(), project).blocks, true);
});

test('the guard is unknown until the card outputs are read', () => {
  assert.equal(wiringGuardFor('physical', null, base()).state, 'unknown');
  assert.equal(wiringGuardFor('physical', undefined, base()).blocks, false);
  assert.equal(wiringGuardFor('physical', base(), []).state, 'unknown');
  assert.equal(wiringGuardFor('physical', base(), base()).state, 'match');
  const count = base();
  count[1] = out('out2', 17, [seg('c', 72)]);
  const guard = wiringGuardFor('physical', base(), count);
  assert.equal(guard.blocks, true);
  assert.match(guard.sentence, /GPIO 17 has 60 LEDs on the card and 72 here/);
});

test('a different count on the last pin does not hold a physical-order stream back', () => {
  const card = [{ id: 'out1', pin: 16, pixels: 10 }, { id: 'out2', pin: 17, pixels: 20 }];
  const lastPin = [{ id: 'out1', pin: 16, pixels: 10 }, { id: 'out2', pin: 17, pixels: 25 }];
  const firstPin = [{ id: 'out1', pin: 16, pixels: 12 }, { id: 'out2', pin: 17, pixels: 20 }];
  assert.equal(wiringGuardFor('physical', card, lastPin).blocks, false);
  assert.equal(wiringGuardFor('physical', card, firstPin).blocks, true);
  assert.equal(wiringGuardFor('logical', card, lastPin).blocks, true);
});

test('one data wire on each side never holds a physical-order stream back, whatever the pin', () => {
  const card = [{ id: 'out1', pin: 18, pixels: 41 }];
  const project = [{ id: 'out1', pin: 16, pixels: 60 }];
  assert.equal(wiringGuardFor('physical', card, project).blocks, false);
  assert.equal(wiringGuardFor('physical', card, project).state, 'differs');
  assert.equal(wiringGuardFor('logical', card, project).blocks, true);
});
