import test from 'node:test';
import assert from 'node:assert/strict';

import {
  WIRING_VERSION,
  makeDefaultWiring,
  migrateWiring,
  normalizeWiring,
  validateWiring,
  updateWiring,
  invalidatesVerifiedWiring,
  wiringFingerprint,
  invalidateWiringVerification,
  prepareWiringForPhysicalEdit,
  physicalChangeKindForCompatField,
  standaloneControllerPhysicalChangeKind,
  reconcileWiringToStrips,
  moveStripRunsInOutputOrder,
} from './wiringModel.js';
import { createDefaultProject, migrateProject } from './projectModel.js';
import { compileWiring } from './wiringCompiler.js';
import { buildCardRuntimePackageFromProject } from './cardRuntimeProject.js';

const strips = [
  { id: 'a', name: 'A', pixelCount: 3 },
  { id: 'b', name: 'B', pixelCount: 2 },
];

test('default wiring creates one ascending run per strip on one output', () => {
  const wiring = makeDefaultWiring(strips);
  assert.equal(wiring.version, WIRING_VERSION);
  assert.deepEqual(wiring.outputs[0].runIds, ['run-a', 'run-b']);
  assert.deepEqual(wiring.runs.map(run => run.source), [
    { stripId: 'a', from: 0, to: 2 },
    { stripId: 'b', from: 0, to: 1 },
  ]);
});

test('saved single-run wiring follows the strip LED count when a project reloads', () => {
  const original = makeDefaultWiring([{ id: 'a', pixelCount: 8 }]);
  original.runs[0].seamLed = 7;

  const migrated = migrateWiring(original, [{ id: 'a', pixelCount: 3 }]);

  assert.deepEqual(migrated.runs[0].source, { stripId: 'a', from: 0, to: 2 });
  assert.equal(migrated.runs[0].seamLed, 2);
});

test('legacy descending chains migrate to ascending sources and physical reverse', () => {
  const wiring = migrateWiring(null, strips, {
    chains: [{ rowIds: ['pb', 'off', 'pa'] }],
    patches: [
      { id: 'pa', source: { type: 'strip', stripId: 'a', startLed: 0, endLed: 2 } },
      { id: 'pb', source: { type: 'strip', stripId: 'b', startLed: 1, endLed: 0 } },
      { id: 'off', source: { type: 'off', ledCount: 4 } },
    ],
  });
  assert.deepEqual(wiring.outputs[0].runIds, ['pb', 'off', 'pa']);
  assert.deepEqual(wiring.runs[0].source, { stripId: 'b', from: 0, to: 1 });
  assert.equal(wiring.runs[0].physicalDirection, 'source-reverse');
  assert.equal(wiring.runs[1].type, 'inactive');
  assert.equal(wiring.runs[1].count, 4);
});

test('validation rejects duplicate IDs and pins, missing runs, repeated runs, and invalid ranges', () => {
  const wiring = normalizeWiring({
    outputs: [
      { id: 'same', pin: 16, runIds: ['r', 'missing'] },
      { id: 'same', pin: 16, runIds: ['r'] },
    ],
    runs: [{ id: 'r', type: 'strip', source: { stripId: 'a', from: 2, to: 0 }, directionPolicy: 'nope' }],
  });
  const codes = validateWiring(wiring, strips).errors.map(error => error.code);
  for (const code of ['output-id-duplicate', 'output-pin-duplicate', 'run-missing', 'run-duplicate', 'source-range-descending', 'direction-policy-invalid']) {
    assert.ok(codes.includes(code), `missing ${code}`);
  }
});

test('validation rejects branches/cycles and non-positive inactive counts', () => {
  const wiring = normalizeWiring({
    outputs: [{ id: 'o', pin: 16, runIds: ['jump', 'off'] }],
    runs: [
      { id: 'jump', type: 'cable', nextRunIds: ['off', 'jump'] },
      { id: 'off', type: 'inactive', count: 0 },
    ],
  });
  const codes = validateWiring(wiring, strips).errors.map(error => error.code);
  assert.ok(codes.includes('run-branch'));
  assert.ok(codes.includes('run-cycle'));
  assert.ok(codes.includes('inactive-count-invalid'));
});

test('validation rejects non-boolean verification on every run type', () => {
  const wiring = {
    outputs: [{ id: 'o', pin: 16, runIds: ['off'] }],
    runs: [{ id: 'off', type: 'inactive', count: 1, verified: 'yes' }],
  };
  assert.ok(validateWiring(wiring).errors.some(error => error.code === 'run-verified-invalid'));
});

test('locked verified wiring mutations return structured errors without partial mutation', () => {
  const wiring = { ...makeDefaultWiring(strips), locked: true, verified: true };
  const before = wiringFingerprint(wiring);
  const result = updateWiring(wiring, draft => { draft.outputs[0].pin = 17; });
  assert.equal(result.ok, false);
  assert.equal(result.errors[0].code, 'wiring-locked');
  assert.equal(wiringFingerprint(wiring), before);

  const unlocked = updateWiring(wiring, draft => { draft.locked = false; }, { strips });
  assert.equal(unlocked.ok, true);
  assert.equal(unlocked.wiring.locked, false);

  const smuggled = updateWiring(wiring, draft => { draft.locked = false; draft.outputs[0].pin = 17; });
  assert.equal(smuggled.ok, false);
});

test('locked wiring allows output label edits but still rejects pin and routing changes', () => {
  const wiring = { ...makeDefaultWiring(strips), locked: true, verified: true };
  const renamed = updateWiring(wiring, draft => { draft.outputs[0].name = 'Gallery left'; }, { strips });
  assert.equal(renamed.ok, true);
  assert.equal(renamed.wiring.outputs[0].name, 'Gallery left');
  assert.equal(renamed.wiring.locked, true);
  assert.equal(renamed.wiring.verified, true);

  assert.equal(updateWiring(wiring, draft => { draft.outputs[0].pin = 17; }, { strips }).ok, false);
  assert.equal(updateWiring(wiring, draft => { draft.outputs[0].runIds.reverse(); }, { strips }).ok, false);
});

test('mutation validation is mandatory and returns the original model at the context boundary', () => {
  const wiring = makeDefaultWiring(strips);
  const result = updateWiring(wiring, draft => {
    draft.outputs.push({ id: 'duplicate-pin', pin: 16, runIds: [] });
  }, { strips });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(error => error.code === 'output-pin-duplicate'));
  assert.equal(wiringFingerprint(result.wiring), wiringFingerprint(wiring));
});

test('legacy configured outputs split only at complete run boundaries', () => {
  const board = {
    physicalLocked: true,
    chains: [{ rowIds: ['a', 'b'] }],
    patches: [
      { id: 'a', source: { type: 'strip', stripId: 'a', startLed: 0, endLed: 2 } },
      { id: 'b', source: { type: 'strip', stripId: 'b', startLed: 0, endLed: 1 } },
    ],
  };
  const exact = migrateWiring(null, strips, board, { outputs: [
    { id: 'left', name: 'Left', pin: 16, pixels: 3 },
    { id: 'right', name: 'Right', pin: 17, pixels: 2 },
  ] });
  assert.deepEqual(exact.outputs, [
    { id: 'left', name: 'Left', pin: 16, runIds: ['a'] },
    { id: 'right', name: 'Right', pin: 17, runIds: ['b'] },
  ]);
  assert.deepEqual(exact.migrationWarnings, []);
  assert.equal(exact.locked, true);
  assert.equal(exact.verified, true);

  const ambiguous = migrateWiring(null, strips, board, { outputs: [
    { id: 'left', name: 'Left', pin: 16, pixels: 2 },
    { id: 'right', name: 'Right', pin: 17, pixels: 3 },
  ] });
  assert.equal(ambiguous.migrationWarnings[0].code, 'output-boundary-inside-run');
  assert.equal(ambiguous.migrationWarnings[0].runId, 'a');
  assert.equal(ambiguous.locked, false);
  assert.equal(ambiguous.verified, false);
  assert.ok(ambiguous.runs.every(run => run.verified === false));

  const beyond = migrateWiring(null, strips, board, { outputs: [
    { id: 'left', pin: 16, pixels: 3 },
    { id: 'right', pin: 17, pixels: 99 },
  ] });
  assert.ok(beyond.migrationWarnings.some(warning => warning.code === 'output-total-beyond-wiring'));
  assert.equal(beyond.locked, false);
  assert.equal(beyond.verified, false);
});

test('physical reducer boundary maps all compat fields and invalidates precise verification', () => {
  assert.equal(physicalChangeKindForCompatField('strips'), 'geometry');
  assert.equal(physicalChangeKindForCompatField('editCounts'), 'led-count');
  assert.equal(physicalChangeKindForCompatField('stripCountOverrides'), 'led-count');
  assert.equal(physicalChangeKindForCompatField('palette'), null);

  const verified = {
    ...makeDefaultWiring(strips),
    verified: true,
    runs: makeDefaultWiring(strips).runs.map(run => ({ ...run, verified: true })),
  };
  for (const kind of ['geometry', 'led-count', 'direction', 'route', 'output', 'seam', 'controller-anchor', 'gpio']) {
    const result = invalidateWiringVerification(verified, { kind, runIds: ['run-a'] });
    assert.equal(result.ok, true, kind);
    assert.equal(result.wiring.verified, false, kind);
    assert.equal(result.wiring.runs.find(run => run.id === 'run-a').verified, false, kind);
    assert.equal(result.wiring.runs.find(run => run.id === 'run-b').verified, true, kind);
  }
  assert.equal(invalidateWiringVerification(verified, { kind: 'color' }).wiring.verified, true);
  const locked = invalidateWiringVerification({ ...verified, locked: true }, { kind: 'geometry' });
  assert.equal(locked.ok, false);
  assert.equal(locked.errors[0].code, 'wiring-locked');

  // Draw LED/size/move edits reopen the plan the same way GPIO already does.
  // The Wire specialist tools still use invalidateWiringVerification and refuse.
  const reopened = prepareWiringForPhysicalEdit({ ...verified, locked: true }, { kind: 'led-count' });
  assert.equal(reopened.ok, true);
  assert.equal(reopened.wiring.locked, false);
  assert.equal(reopened.wiring.verified, false);
  assert.ok(reopened.wiring.runs.every(run => run.verified === false));

  const leftLocked = prepareWiringForPhysicalEdit({ ...verified, locked: true }, { kind: null });
  assert.equal(leftLocked.ok, true);
  assert.equal(leftLocked.wiring.locked, true);
  assert.equal(leftLocked.wiring.verified, true);
});

test('controller boundary compares only output and GPIO pin fields', () => {
  const previous = {
    outputs: [{ id: 'out1', pin: 16, pixels: 10 }],
    controls: {
      encoder: { a: 4, b: 5, press: 0, alternatePress: 6, rotateDirection: 'clockwise-brighter', brightnessStep: 18, patternCycleIds: ['aurora'] },
      previous: 7, next: 8, blackout: 9, brightness: -1, statusLed: 2,
    },
    playlist: [], looks: [],
  };
  const creative = JSON.parse(JSON.stringify(previous));
  creative.controls.encoder.rotateDirection = 'clockwise-dimmer';
  creative.controls.encoder.brightnessStep = 32;
  creative.controls.encoder.patternCycleIds = ['ember'];
  creative.playlist = [{ id: 'ember' }];
  creative.looks = [{ id: 'warm' }];
  const creativeKind = standaloneControllerPhysicalChangeKind(previous, creative);
  assert.equal(creativeKind, null);
  assert.equal(invalidateWiringVerification({ ...makeDefaultWiring(strips), locked: true }, { kind: creativeKind }).ok, true);

  const gpio = JSON.parse(JSON.stringify(previous));
  gpio.controls.encoder.a = 12;
  const gpioKind = standaloneControllerPhysicalChangeKind(previous, gpio);
  assert.equal(gpioKind, 'gpio');
  assert.equal(invalidateWiringVerification({ ...makeDefaultWiring(strips), locked: true }, { kind: gpioKind }).ok, false);
  const output = JSON.parse(JSON.stringify(previous));
  output.outputs[0].pin = 17;
  assert.equal(standaloneControllerPhysicalChangeKind(previous, output), 'output');
  const renamed = JSON.parse(JSON.stringify(previous));
  renamed.outputs[0].name = 'Gallery left';
  assert.equal(standaloneControllerPhysicalChangeKind(previous, renamed), null);
});

test('per-run verification survives normalize, JSON save/load, and history-style cloning', () => {
  const wiring = makeDefaultWiring(strips);
  wiring.verified = true;
  wiring.runs[0].verified = true;
  wiring.runs[1].verified = false;
  const normalized = normalizeWiring(wiring);
  const loaded = normalizeWiring(JSON.parse(JSON.stringify(normalized)));
  const undoSnapshot = JSON.parse(JSON.stringify(loaded));
  assert.deepEqual(undoSnapshot.runs.map(run => run.verified), [true, false]);
  assert.equal(undoSnapshot.verified, true);

  const project = createDefaultProject();
  project.layout.wiring.runs[0].verified = true;
  const loadedProject = migrateProject(JSON.parse(JSON.stringify(project)));
  assert.equal(loadedProject.layout.wiring.runs[0].verified, true);

  const verifiedMutation = updateWiring(makeDefaultWiring(strips), draft => {
    draft.runs[0].verified = true;
  }, { strips, changeKind: 'verification' });
  assert.equal(verifiedMutation.ok, true);
  assert.equal(verifiedMutation.wiring.runs[0].verified, true);

  const lockedMetadata = updateWiring({ ...verifiedMutation.wiring, locked: true }, draft => {
    draft.runs[1].verified = true;
  }, { strips, changeKind: 'verification' });
  assert.equal(lockedMetadata.ok, true);
});

test('single invalidation guard distinguishes physical edits from creative edits', () => {
  for (const kind of ['geometry', 'led-count', 'direction', 'route', 'output', 'seam', 'controller-anchor', 'gpio']) {
    assert.equal(invalidatesVerifiedWiring(kind), true, kind);
  }
  for (const kind of ['color', 'name', 'look']) assert.equal(invalidatesVerifiedWiring(kind), false, kind);
});

test('normalization preserves independent direction policy, direction, seam, and verification state', () => {
  const wiring = normalizeWiring({
    locked: true,
    verified: true,
    outputs: [{ id: 'o', pin: 16, runIds: ['r'] }],
    runs: [{ id: 'r', type: 'strip', source: { stripId: 'a', from: 0, to: 2 }, directionPolicy: 'fixed', physicalDirection: 'source-reverse', seamLed: 1 }],
  });
  assert.deepEqual(wiring.runs[0], {
    id: 'r', type: 'strip', source: { stripId: 'a', from: 0, to: 2 }, directionPolicy: 'fixed', physicalDirection: 'source-reverse', seamLed: 1, verified: false,
  });
  assert.equal(wiring.locked, true);
  assert.equal(wiring.verified, true);
});

// ── reconcileWiringToStrips: the wiring always covers the strips exactly ──
const mk = (id, pixelCount) => ({ id, name: id, pixelCount, pixels: Array.from({ length: pixelCount }, (_, i) => ({ x: i, y: 0 })) });
const stripRun = (stripId, from, to, extra = {}) => ({
  id: `run-${stripId}-${from}`, type: 'strip', source: { stripId, from, to },
  directionPolicy: 'flexible', physicalDirection: 'source-forward', seamLed: null, verified: false, ...extra,
});
const compiles = (wiring, strs) => {
  const compiled = compileWiring({ wiring, strips: strs });
  assert.equal(compiled.ok, true, JSON.stringify(compiled.errors));
  return compiled;
};
const covers = compiled => compiled.pixels.map(p => `${p.stripId}:${p.sourceLed}`).sort();

test('reconcile returns the very same object when nothing needs to change', () => {
  const wiring = normalizeWiring(makeDefaultWiring(strips));
  assert.equal(reconcileWiringToStrips(wiring, strips), wiring);
  // An unnormalized input comes back normalized, and that result is then stable.
  const once = reconcileWiringToStrips(makeDefaultWiring(strips), strips);
  assert.equal(reconcileWiringToStrips(once, strips), once);
});

test('reconcile is idempotent across repaired inputs', () => {
  const cases = [
    [makeDefaultWiring([mk('a', 4)]), [mk('a', 4), mk('b', 3)]],
    [makeDefaultWiring([mk('a', 4), mk('b', 3)]), [mk('a', 4)]],
    [{ ...makeDefaultWiring([mk('a', 10)]), runs: [stripRun('a', 0, 4), stripRun('a', 5, 9)], outputs: [{ id: 'out1', pin: 16, runIds: ['run-a-0', 'run-a-5'] }] }, [mk('a', 7)]],
  ];
  for (const [wiring, strs] of cases) {
    const once = reconcileWiringToStrips(wiring, strs);
    assert.deepEqual(reconcileWiringToStrips(once, strs), once);
  }
});

test('a strip added without a run gets a whole-strip run on the first output', () => {
  const wiring = makeDefaultWiring([mk('a', 4)]);
  const next = [mk('a', 4), mk('b', 3)];
  const fixed = reconcileWiringToStrips(wiring, next);
  assert.deepEqual(fixed.outputs[0].runIds, ['run-a', 'run-b']);
  assert.equal(compiles(fixed, next).totalPixels, 7);
});

test('a new strip whose run id is taken still gets a unique run', () => {
  const wiring = makeDefaultWiring([mk('a', 4)]);
  wiring.runs.push({ id: 'cable', type: 'cable', verified: false });
  wiring.runs.push({ id: 'run-b', type: 'inactive', count: 2, verified: false });
  wiring.outputs[0].runIds.push('cable', 'run-b');
  const fixed = reconcileWiringToStrips(wiring, [mk('a', 4), mk('b', 3)]);
  const ids = fixed.runs.map(run => run.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(fixed.runs.some(run => run.type === 'inactive'), true);
  assert.equal(fixed.runs.some(run => run.type === 'cable'), true);
  compiles(fixed, [mk('a', 4), mk('b', 3)]);
});

test('with strips but no outputs an output is created; a run on no output is attached; a chosen pin with nothing on it stays', () => {
  const bare = { ...makeDefaultWiring([mk('a', 4)]), outputs: [] };
  const fixed = reconcileWiringToStrips(bare, [mk('a', 4)]);
  assert.deepEqual(fixed.outputs, [{ id: 'out1', name: 'Output 1', pin: 16, runIds: ['run-a'] }]);
  const orphan = makeDefaultWiring([mk('a', 4), mk('b', 3)]);
  orphan.outputs = [{ id: 'out1', pin: 16, runIds: ['run-a'] }, { id: 'out2', pin: 17, runIds: [] }];
  const fixed2 = reconcileWiringToStrips(orphan, [mk('a', 4), mk('b', 3)]);
  assert.deepEqual(fixed2.outputs.map(o => [o.pin, o.runIds]), [[16, ['run-a', 'run-b']], [17, []]]);
});

test('a strip removed takes its run, and its id, off every output', () => {
  const both = [mk('a', 4), mk('b', 3)];
  const wiring = makeDefaultWiring(both);
  wiring.outputs = [{ id: 'out1', pin: 16, runIds: ['run-a'] }, { id: 'out2', pin: 17, runIds: ['run-b'] }];
  const fixed = reconcileWiringToStrips(wiring, [mk('a', 4)]);
  assert.deepEqual(fixed.runs.map(run => run.id), ['run-a']);
  assert.deepEqual(fixed.outputs.map(o => o.runIds), [['run-a'], []]);
  compiles(fixed, [mk('a', 4)]);
});

test('references to runs that do not exist are dropped', () => {
  const wiring = makeDefaultWiring([mk('a', 4)]);
  wiring.outputs[0].runIds.push('ghost');
  assert.deepEqual(reconcileWiringToStrips(wiring, [mk('a', 4)]).outputs[0].runIds, ['run-a']);
});

test('removing every strip leaves one valid empty output; a 0-LED strip compiles and packages', () => {
  const wiring = makeDefaultWiring([mk('a', 4)]);
  const none = reconcileWiringToStrips(wiring, []);
  assert.equal(none.outputs.length, 1);
  assert.equal(compiles(none, []).totalPixels, 0);
  const zero = [mk('a', 4), mk('z', 0)];
  const fixed = reconcileWiringToStrips(wiring, zero);
  assert.equal(fixed.runs.some(run => run.source?.stripId === 'z'), false);
  assert.equal(compiles(fixed, zero).totalPixels, 4);
  const config = buildCardRuntimePackageFromProject({ strips: zero, wiring: fixed, standaloneController: {} }).config;
  assert.equal(config.led.outputs.reduce((sum, o) => sum + o.pixels, 0), 4);
});

test('the last strip going to 0 LEDs still compiles', () => {
  const fixed = reconcileWiringToStrips(makeDefaultWiring([mk('a', 4)]), [mk('a', 0)]);
  assert.equal(compiles(fixed, [mk('a', 0)]).totalPixels, 0);
});

test('single-run strips follow the count and clamp the seam', () => {
  const wiring = makeDefaultWiring([mk('a', 8)]);
  wiring.runs[0].seamLed = 7;
  const fixed = reconcileWiringToStrips(wiring, [mk('a', 3)]);
  assert.deepEqual(fixed.runs[0].source, { stripId: 'a', from: 0, to: 2 });
  assert.equal(fixed.runs[0].seamLed, 2);
});

test('a split strip shrinking drops runs past the end and clamps the one holding the last LED', () => {
  const wiring = {
    ...makeDefaultWiring([mk('a', 12)]),
    runs: [stripRun('a', 0, 3, { seamLed: 1 }), stripRun('a', 4, 7, { seamLed: 6 }), stripRun('a', 8, 11, { seamLed: 10 })],
    outputs: [{ id: 'out1', pin: 16, runIds: ['run-a-0', 'run-a-4', 'run-a-8'] }],
  };
  const smaller = [mk('a', 6)];
  const fixed = reconcileWiringToStrips(wiring, smaller);
  assert.deepEqual(fixed.runs.map(run => [run.id, run.source.from, run.source.to, run.seamLed]), [['run-a-0', 0, 3, 1], ['run-a-4', 4, 5, null]]);
  assert.deepEqual(fixed.outputs[0].runIds, ['run-a-0', 'run-a-4']);
  assert.equal(compiles(fixed, smaller).totalPixels, 6);
  // Shrinking to one run's worth leaves one run that is the whole strip.
  const tiny = reconcileWiringToStrips(wiring, [mk('a', 2)]);
  assert.deepEqual(tiny.runs.map(run => [run.source.from, run.source.to]), [[0, 1]]);
});

test('a split strip growing extends the run with the highest end', () => {
  const wiring = {
    ...makeDefaultWiring([mk('a', 8)]),
    runs: [stripRun('a', 4, 7), stripRun('a', 0, 3)],
    outputs: [{ id: 'out1', pin: 16, runIds: ['run-a-4', 'run-a-0'] }],
  };
  const bigger = [mk('a', 11)];
  const fixed = reconcileWiringToStrips(wiring, bigger);
  assert.deepEqual(fixed.runs.map(run => [run.id, run.source.from, run.source.to]), [['run-a-4', 4, 10], ['run-a-0', 0, 3]]);
  assert.deepEqual(covers(compiles(fixed, bigger)), Array.from({ length: 11 }, (_, i) => `a:${i}`).sort());
});

test('a split strip with an interior gap keeps the gap and stays valid', () => {
  const wiring = normalizeWiring({
    ...makeDefaultWiring([mk('a', 10)]),
    runs: [stripRun('a', 0, 2), stripRun('a', 6, 9)],
    outputs: [{ id: 'out1', pin: 16, runIds: ['run-a-0', 'run-a-6'] }],
  });
  const same = [mk('a', 10)];
  assert.equal(reconcileWiringToStrips(wiring, same), wiring);
  assert.equal(compiles(wiring, same).totalPixels, 7);
});

test('a repair reopens a locked, verified plan; no repair leaves it locked', () => {
  const locked = { ...makeDefaultWiring([mk('a', 4)]), locked: true, verified: true };
  locked.runs[0].verified = true;
  assert.equal(reconcileWiringToStrips(locked, [mk('a', 4)]).locked, true);
  const reopened = reconcileWiringToStrips(locked, [mk('a', 5)]);
  assert.equal(reopened.locked, false);
  assert.equal(reopened.verified, false);
  assert.equal(reopened.runs[0].verified, false);
});

test('moving a split strip moves every one of its runs, in order, beside the target', () => {
  const draft = {
    ...makeDefaultWiring([mk('a', 6), mk('b', 4), mk('c', 3)]),
    runs: [stripRun('a', 0, 2), stripRun('a', 3, 5), stripRun('b', 0, 3), stripRun('c', 0, 2)],
    outputs: [{ id: 'out1', pin: 16, runIds: ['run-a-0', 'run-b-0', 'run-a-3', 'run-c-0'] }],
  };
  assert.equal(moveStripRunsInOutputOrder(draft, { stripIds: ['a'], targetStripId: 'c', placement: 'after' }), true);
  assert.deepEqual(draft.outputs[0].runIds, ['run-b-0', 'run-c-0', 'run-a-0', 'run-a-3']);
  moveStripRunsInOutputOrder(draft, { stripIds: ['b'], targetStripId: 'a', placement: 'after' });
  assert.deepEqual(draft.outputs[0].runIds, ['run-c-0', 'run-a-0', 'run-a-3', 'run-b-0']);
  moveStripRunsInOutputOrder(draft, { stripIds: ['b'], targetStripId: 'a', placement: 'before' });
  assert.deepEqual(draft.outputs[0].runIds, ['run-c-0', 'run-b-0', 'run-a-0', 'run-a-3']);
});
