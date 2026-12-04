import test from 'node:test';
import assert from 'node:assert/strict';
import { CARD_HARDWARE_CAPABILITIES } from './cardRuntimeContract.js';
import { compileWiring } from './wiringCompiler.js';
import { deriveDraftDifference, summarizeWiringProblems, LAYOUT_PINS_ROUTE } from './cardDraftDifference.js';

const capabilities = CARD_HARDWARE_CAPABILITIES;
const strips = ['Ring 1', 'Ring 2', 'Ring 3'].map((name, index) => ({
  id: `strip-${index + 1}`, name, pixelCount: 10, pixels: Array.from({ length: 10 }, (_, i) => ({ x: i, y: index })),
}));
const run = id => ({ id, type: 'strip', source: { stripId: id, from: 0, to: 9 }, directionPolicy: 'flexible', physicalDirection: 'source-forward', seamLed: null });
const goodWiring = { version: 1, locked: false, verified: false, outputs: [{ id: 'o1', name: 'One', pin: 18, runIds: ['strip-1', 'strip-2', 'strip-3'] }], runs: strips.map(strip => run(strip.id)) };
const compiled = compileWiring({ wiring: goodWiring, strips, capabilities });
const base = { strips, wiring: goodWiring, compiledWiring: compiled, installedOutputs: [{ pin: 18, pixels: 30 }] };

test('saveable draft with different sections names both sides in plain words', () => {
  const result = deriveDraftDifference({ ...base, zones: [{ id: 'all', label: 'Whole piece' }] });
  assert.equal(result.known, true);
  assert.equal(result.saveable, true);
  assert.equal(result.sections.known, true);
  assert.equal(result.sections.differs, true);
  assert.equal(result.sections.card, '1 (Whole piece)');
  assert.equal(result.sections.draft, '3 (Ring 1, Ring 2, Ring 3)');
  assert.equal(result.lights.text, '30 on GPIO 18, unchanged');
});

test('matching sections do not differ', () => {
  const zones = compiled.zones.map(zone => ({ id: zone.id, label: zone.label, ranges: zone.ranges }));
  const result = deriveDraftDifference({ ...base, zones });
  assert.equal(result.sections.known, true);
  assert.equal(result.sections.differs, false);
});

test('zones not read is "not known", not a difference', () => {
  const result = deriveDraftDifference({ ...base, zones: null });
  assert.equal(result.saveable, true);
  assert.equal(result.sections.known, false);
  assert.equal(result.sections.differs, false);
});

test('changed lights and pins are stated', () => {
  assert.equal(deriveDraftDifference({ ...base, installedOutputs: [{ pin: 18, pixels: 41 }] }).lights.text, '41 → 30 on GPIO 18');
  assert.equal(deriveDraftDifference({ ...base, installedOutputs: [{ pin: 16, pixels: 30 }] }).lights.text, '30 on GPIO 16 → 30 on GPIO 18');
  assert.match(deriveDraftDifference({ ...base, installedOutputs: null }).lights.text, /^Not compared yet\. Your draft has 30 lights on GPIO 18\.$/);
});

test('drifted wiring is not saveable, groups errors once, and never throws', () => {
  const drifted = { ...goodWiring, outputs: [], runs: strips.map(strip => run(strip.id)) };
  const badCompiled = compileWiring({ wiring: drifted, strips: [], capabilities });
  assert.equal(badCompiled.ok, false);
  const result = deriveDraftDifference({ strips: [], wiring: drifted, compiledWiring: badCompiled, installedOutputs: [{ pin: 18, pixels: 41 }], zones: [{ id: 'all', label: 'Whole piece' }] });
  assert.equal(result.known, true);
  assert.equal(result.saveable, false);
  assert.equal(result.sections.known, false);
  assert.equal(result.problems.length, 1);
  assert.match(result.problems[0], /^3 strips have no data pin$/);
  assert.doesNotMatch(result.problemSentence, /missing strip/);
  assert.match(result.problemSentence, /The card has 41 lights on GPIO 18\.$/);
});

test('stripCount makes "N of M"', () => {
  const lines = summarizeWiringProblems([
    { code: 'run-unassigned', runId: 'a' }, { code: 'run-unassigned', runId: 'b' },
    { code: 'source-strip-missing', runId: 'a' }, { code: 'output-count' },
  ], { stripCount: 3 });
  assert.deepEqual(lines, ['2 of 3 strips have no data pin']);
});

test('garbage input returns known:false instead of throwing', () => {
  const result = deriveDraftDifference({ strips: 7, wiring: 'x', compiledWiring: { ok: true, outputs: [{ count: 3, pin: 18 }], get errors() { throw new Error('boom'); } }, zones: 'nope' });
  assert.equal(result.known, false);
  assert.equal(result.saveable, false);
  assert.doesNotThrow(() => deriveDraftDifference());
  assert.doesNotThrow(() => deriveDraftDifference(null));
});

test('layout fix route is the pin-specs panel', () => {
  assert.equal(LAYOUT_PINS_ROUTE, '#screen=layout&mode=draw&panel=specs');
});

test('"unchanged" is never said when the card holds a different order, cuts, direction or per-pin counts', () => {
  const two = compileWiring({
    wiring: { ...goodWiring, outputs: [
      { id: 'o1', name: 'One', pin: 18, runIds: ['strip-1', 'strip-2'] },
      { id: 'o2', name: 'Two', pin: 17, runIds: ['strip-3'] },
    ] },
    strips, capabilities,
  });
  const seg = (id, count, direction = 'forward') => ({ id, count, direction });
  const same = [
    { id: 'o1', pin: 18, pixels: 20, segments: [seg('strip-1', 10), seg('strip-2', 10)] },
    { id: 'o2', pin: 17, pixels: 10, segments: [seg('strip-3', 10)] },
  ];
  const text = installedOutputs => deriveDraftDifference({ strips, wiring: goodWiring, compiledWiring: two, installedOutputs, capabilities: { directionSavesDirectly: 1 } }).lights.text;
  assert.equal(text(same), '30 on GPIO 17, GPIO 18, unchanged');
  // Counts swapped between the two pins: same total, same pins.
  assert.match(text([{ ...same[0], pixels: 10, segments: [seg('strip-1', 10)] }, { ...same[1], pixels: 20, segments: [seg('strip-3', 10), seg('x', 10)] }]), /→/);
  // Same pins and counts, the strips on the first output run in another order.
  assert.match(text([{ ...same[0], segments: [seg('strip-2', 10), seg('strip-1', 10)] }, same[1]]), /cut or ordered differently/);
  // Cut in a different place.
  assert.match(text([{ ...same[0], segments: [seg('strip-1', 20)] }, same[1]]), /cut or ordered differently/);
  // A strip running the other way.
  assert.match(text([{ ...same[0], segments: [seg('strip-1', 10), seg('strip-2', 10, 'reverse')] }, same[1]]), /runs the other way/);
  // Outputs listed in a different order.
  assert.match(text([same[1], same[0]]), /different order/);
});
