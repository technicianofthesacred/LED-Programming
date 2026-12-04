import test from 'node:test';
import assert from 'node:assert/strict';

import { simulateWall, expectedWall, wallMatches } from './cardWallSimulator.js';
import { compileWiring } from './wiringCompiler.js';
import { buildCardRuntimePackageFromProject } from './cardRuntimeProject.js';
import { makeDefaultWiring, moveStripRunsInOutputOrder, reconcileWiringToStrips, updateWiring } from './wiringModel.js';
import { assignWiringRunsToPin } from './gpioAssignments.js';
import { CARD_CONNECTOR_PINS } from './wiringModel.js';

const mk = (id, pixelCount) => ({ id, name: id, pixelCount, pixels: Array.from({ length: pixelCount }, (_, i) => ({ x: i, y: 0 })) });
const run = (stripId, from, to, extra = {}) => ({
  id: `run-${stripId}-${from}`, type: 'strip', source: { stripId, from, to },
  directionPolicy: 'flexible', physicalDirection: 'source-forward', seamLed: null, verified: false, ...extra,
});

function build(strips, wiring) {
  const compiled = compileWiring({ wiring, strips });
  assert.equal(compiled.ok, true, JSON.stringify(compiled.errors));
  const { config } = buildCardRuntimePackageFromProject({ strips, wiring, standaloneController: {} });
  return { compiled, config };
}

// Pin -> "stripId:led" list, first LED on the wire to last, as the card lights it.
function wall(strips, wiring) {
  const { compiled, config } = build(strips, wiring);
  const result = wallMatches(config, compiled, strips);
  assert.deepEqual(result.mismatches, []);
  return Object.fromEntries(simulateWall(config).map(output => [output.pin, output.leds.map(logical => {
    const pixel = compiled.pixels[logical];
    return `${pixel.stripId}:${pixel.sourceLed}`;
  })]));
}

test('simulateWall ports the card copy: reverse segments mirror their own span', () => {
  const config = { led: { outputs: [
    { id: 'o1', pin: 16, pixels: 5, segments: [{ id: 's1', count: 3, direction: 'reverse' }, { id: 's2', count: 2, direction: 'forward' }] },
    { id: 'o2', pin: 17, pixels: 3, direction: 'reverse' },
  ] } };
  assert.deepEqual(simulateWall(config), [
    { pin: 16, leds: [2, 1, 0, 3, 4] },
    { pin: 17, leds: [7, 6, 5] },
  ]);
});

test('two pins, three strips', () => {
  const strips = [mk('a', 3), mk('b', 2), mk('c', 2)];
  const wiring = { ...makeDefaultWiring(strips), outputs: [
    { id: 'out1', pin: 16, runIds: ['run-a', 'run-b'] },
    { id: 'out2', pin: 17, runIds: ['run-c'] },
  ] };
  assert.deepEqual(wall(strips, wiring), { 16: ['a:0', 'a:1', 'a:2', 'b:0', 'b:1'], 17: ['c:0', 'c:1'] });
});

test('reordering strips on a pin changes the wire order', () => {
  const strips = [mk('a', 2), mk('b', 3)];
  const wiring = makeDefaultWiring(strips);
  moveStripRunsInOutputOrder(wiring, { stripIds: ['b'], targetStripId: 'a', placement: 'before' });
  assert.deepEqual(wall(strips, wiring), { 16: ['b:0', 'b:1', 'b:2', 'a:0', 'a:1'] });
});

test('a flipped strip on the second output runs against its source order', () => {
  const strips = [mk('a', 2), mk('b', 4)];
  const wiring = { ...makeDefaultWiring(strips), outputs: [
    { id: 'out1', pin: 16, runIds: ['run-a'] },
    { id: 'out2', pin: 18, runIds: ['run-b'] },
  ] };
  wiring.runs[1].physicalDirection = 'source-reverse';
  assert.deepEqual(wall(strips, wiring), { 16: ['a:0', 'a:1'], 18: ['b:3', 'b:2', 'b:1', 'b:0'] });
});

test('a split strip lays its pieces where the wiring puts them, one piece on another pin', () => {
  const strips = [mk('a', 6), mk('b', 2)];
  const wiring = {
    ...makeDefaultWiring(strips),
    runs: [run('a', 0, 2), run('b', 0, 1), run('a', 3, 5, { physicalDirection: 'source-reverse' })],
    outputs: [
      { id: 'out1', pin: 16, runIds: ['run-a-0', 'run-b-0'] },
      { id: 'out2', pin: 21, runIds: ['run-a-3'] },
    ],
  };
  assert.deepEqual(wall(strips, wiring), { 16: ['a:0', 'a:1', 'a:2', 'b:0', 'b:1'], 21: ['a:5', 'a:4', 'a:3'] });
});

test('a seam rotates the run, and a reversed seam run reverses the rotation', () => {
  const strips = [mk('a', 5)];
  const wiring = makeDefaultWiring(strips);
  wiring.runs[0].seamLed = 2;
  assert.deepEqual(wall(strips, wiring), { 16: ['a:2', 'a:3', 'a:4', 'a:0', 'a:1'] });
  wiring.runs[0].physicalDirection = 'source-reverse';
  assert.deepEqual(wall(strips, wiring), { 16: ['a:1', 'a:0', 'a:4', 'a:3', 'a:2'] });
});

test('wallMatches names the LED when the card config disagrees with the wiring', () => {
  const strips = [mk('a', 3)];
  const wiring = makeDefaultWiring(strips);
  const { compiled, config } = build(strips, wiring);
  config.led.outputs[0].segments = [{ id: 'x', count: 3, direction: 'reverse' }];
  const result = wallMatches(config, compiled, strips);
  assert.equal(result.ok, false);
  assert.deepEqual(result.mismatches[0], { pin: 16, led: 0, expected: { stripId: 'a', sourceLed: 0 }, actual: { stripId: 'a', sourceLed: 2 } });
});

// ── property test: edits in any order never break the wall ──────────────────
function prng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function applyRandomEdit(random, state) {
  const int = (low, high) => low + Math.floor(random() * (high - low + 1));
  const pick = list => list[Math.floor(random() * list.length)];
  const runsOf = stripId => state.wiring.runs.filter(item => item.type === 'strip' && item.source.stripId === stripId);
  const edit = (mutate, changeKind = 'route') => {
    const result = updateWiring(state.wiring, mutate, { strips: state.strips, changeKind });
    if (result.ok) state.wiring = result.wiring; // a refused edit leaves the wiring as it was
    return result.ok;
  };
  const kind = pick(['add', 'remove', 'count', 'pin', 'pin', 'move', 'flip', 'cut', 'join']);
  if (kind === 'add' && state.strips.length < 8) {
    state.strips = [...state.strips, mk(`s${state.seq++}`, int(1, 40))];
  } else if (kind === 'remove' && state.strips.length > 1) {
    const gone = pick(state.strips).id;
    state.strips = state.strips.filter(strip => strip.id !== gone);
  } else if (kind === 'count') {
    const target = pick(state.strips);
    state.strips = state.strips.map(strip => (strip === target ? mk(strip.id, int(1, 40)) : strip));
  } else if (kind === 'pin') {
    const target = pick(state.strips);
    const pin = pick(CARD_CONNECTOR_PINS);
    // The Draw panel hands a strip's every run to the pin.
    const runIds = runsOf(target.id).map(item => item.id);
    edit(draft => assignWiringRunsToPin(draft, { runIds, pin, supportedOutputPins: [...CARD_CONNECTOR_PINS], maxOutputs: 4 }), 'gpio');
  } else if (kind === 'move' && state.strips.length > 1) {
    const [moved, target] = [pick(state.strips).id, pick(state.strips).id];
    edit(draft => { moveStripRunsInOutputOrder(draft, { stripIds: [moved], targetStripId: target, placement: pick(['before', 'after']) }); });
  } else if (kind === 'flip') {
    const target = pick(state.strips).id;
    edit(draft => {
      for (const item of draft.runs) {
        if (item.type === 'strip' && item.source.stripId === target) {
          item.physicalDirection = item.physicalDirection === 'source-reverse' ? 'source-forward' : 'source-reverse';
        }
      }
    }, 'direction');
  } else if (kind === 'cut') {
    const target = pick(state.strips);
    const runs = runsOf(target.id);
    if (runs.length === 1 && target.pixelCount >= 2) {
      const at = int(1, target.pixelCount - 1);
      edit(draft => {
        const original = draft.runs.find(item => item.id === runs[0].id);
        const tail = { ...JSON.parse(JSON.stringify(original)), id: `${original.id}-b${state.seq++}`, source: { ...original.source, from: at }, seamLed: null };
        original.source.to = at - 1;
        original.seamLed = null;
        draft.runs.push(tail);
        const output = draft.outputs.find(item => item.runIds.includes(original.id));
        output.runIds.splice(output.runIds.indexOf(original.id) + 1, 0, tail.id);
      }, 'route');
    }
  } else if (kind === 'join') {
    const target = pick(state.strips);
    const runs = runsOf(target.id);
    if (runs.length > 1) {
      edit(draft => {
        const ids = new Set(runs.map(item => item.id));
        const first = draft.runs.find(item => ids.has(item.id));
        first.source = { stripId: target.id, from: 0, to: target.pixelCount - 1 };
        first.seamLed = null;
        draft.runs = draft.runs.filter(item => item === first || !ids.has(item.id));
        draft.outputs.forEach(output => { output.runIds = output.runIds.filter(id => id === first.id || !ids.has(id)); });
        draft.outputs = draft.outputs.filter(output => output.runIds.length);
      }, 'route');
    }
  }
  state.wiring = reconcileWiringToStrips(state.wiring, state.strips);
  return kind;
}

function assertWallWhole(state, trail) {
  const { strips, wiring } = state;
  const compiled = compileWiring({ wiring, strips });
  assert.equal(compiled.ok, true, `${trail}: ${JSON.stringify(compiled.errors)}`);
  const total = strips.reduce((sum, strip) => sum + strip.pixelCount, 0);
  assert.equal(compiled.pixels.length, total, `${trail}: every LED addressed`);
  const seen = new Set(compiled.pixels.map(pixel => `${pixel.stripId}:${pixel.sourceLed}`));
  assert.equal(seen.size, total, `${trail}: no LED addressed twice`);
  for (const strip of strips) for (let led = 0; led < strip.pixelCount; led += 1) assert.ok(seen.has(`${strip.id}:${led}`), `${trail}: ${strip.id}:${led} missing`);
  const { config } = buildCardRuntimePackageFromProject({ strips, wiring, standaloneController: {} });
  const outputs = config.led.outputs;
  assert.ok(outputs.length >= 1 && outputs.length <= 4, `${trail}: ${outputs.length} outputs`);
  assert.equal(outputs.reduce((sum, output) => sum + output.pixels, 0), total, `${trail}: output pixels`);
  for (const output of outputs) {
    assert.ok(output.pixels > 0, `${trail}: empty output`);
    assert.equal(output.segments.reduce((sum, segment) => sum + segment.count, 0), output.pixels, `${trail}: segments`);
  }
  const match = wallMatches(config, compiled, strips);
  assert.deepEqual(match.mismatches.slice(0, 3), [], `${trail}: wall`);
  for (const zone of config.zones || []) {
    for (const range of zone.ranges || []) {
      assert.ok(range.start >= 0 && range.start + range.count <= total, `${trail}: zone range`);
    }
  }
}

test('property: 300 sequences of random edits keep every LED on the wall exactly once', () => {
  for (let seed = 1; seed <= 300; seed += 1) {
    const random = prng(seed * 7919);
    const count = 2 + Math.floor(random() * 5);
    const strips = Array.from({ length: count }, (_, index) => mk(`s${index}`, 1 + Math.floor(random() * 40)));
    const state = { strips, wiring: makeDefaultWiring(strips), seq: 100 };
    const trail = [];
    assertWallWhole(state, `seed ${seed} start`);
    for (let step = 0; step < 12; step += 1) {
      trail.push(applyRandomEdit(random, state));
      assertWallWhole(state, `seed ${seed} after ${trail.join(',')}`);
    }
  }
});
