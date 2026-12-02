import test from 'node:test';
import assert from 'node:assert/strict';
import { CARD_HARDWARE_CAPABILITIES } from './cardRuntimeContract.js';
import { DEFAULT_NEW_STRIP_PIN, defaultNewStripPin, newStripPinChoices } from './newStripPins.js';

const pins = CARD_HARDWARE_CAPABILITIES.supportedOutputPins;
const card = (extra = {}) => ({ supportedPins: pins, availablePins: pins, maxOutputs: 4, profile: null, ...extra });

test('every supported pin is offered, and an open one is chosen by default', () => {
  const choices = newStripPinChoices({ wiring: { outputs: [] }, wiringCard: card(), controls: {} });
  assert.deepEqual(choices.map(choice => choice.pin), pins);
  assert.ok(choices.every(choice => choice.reason === ''));
  assert.equal(defaultNewStripPin(choices), pins.includes(DEFAULT_NEW_STRIP_PIN) ? DEFAULT_NEW_STRIP_PIN : pins[0]);
});

test('a pin the board does not offer is closed with a reason, and the default moves on', () => {
  const wiringCard = card({ availablePins: pins.filter(pin => pin !== pins[0]) });
  const choices = newStripPinChoices({ wiring: { outputs: [] }, wiringCard, controls: {} });
  assert.equal(choices[0].reason, 'Unavailable on this board');
  assert.equal(defaultNewStripPin(choices, pins[0]), pins[1]);
});

test('a pin the firmware does not support is closed', () => {
  const choices = newStripPinChoices({ wiring: { outputs: [] }, wiringCard: card({ supportedPins: pins.slice(1) }), controls: {} });
  assert.equal(choices[0].reason, 'Unavailable in card firmware');
});

test('at the output limit only pins already in use stay open, and they say they are shared', () => {
  const outputs = pins.slice(0, 2).map((pin, index) => ({ id: `out${index + 1}`, pin }));
  const choices = newStripPinChoices({ wiring: { outputs }, wiringCard: card({ maxOutputs: 2 }), controls: {} });
  assert.equal(choices[0].reason, '');
  assert.equal(choices[0].note, 'Share this output');
  const free = choices.find(choice => !outputs.some(output => output.pin === choice.pin));
  assert.equal(free.reason, 'Limit of 2 outputs');
  assert.equal(defaultNewStripPin(choices, free.pin), pins[0]);
});

test('no open pin gives no default', () => {
  const choices = newStripPinChoices({ wiring: { outputs: [] }, wiringCard: card({ availablePins: [] }), controls: {} });
  assert.equal(defaultNewStripPin(choices), undefined);
});

test('missing inputs fall back to the card contract instead of throwing', () => {
  const choices = newStripPinChoices();
  assert.ok(choices.length > 0);
});
