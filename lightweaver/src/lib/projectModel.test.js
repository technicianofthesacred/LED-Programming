import test from 'node:test';
import assert from 'node:assert/strict';

import { createDefaultProject, migrateProject, resolveStartupProject, toLegacyProject } from './projectModel.js';
import { createDefaultPatchBoard } from './patchBoard.js';
import { createDefaultCircleLayout } from './defaultCircleLayout.js';
import { makeDefaultWiring } from './wiringModel.js';
import { deriveSectionTargets, saveCurrentLookToController } from './sectionLookModel.js';
import { addProjectStacksToPlaylist, getProjectStackReview } from './projectStacks.js';
import { buildCardRuntimePackageFromProject } from './cardRuntimeProject.js';

const jsonRoundTrip = value => JSON.parse(JSON.stringify(value));

test('new projects start with one explicit physical data wire', () => {
  const project = createDefaultProject();

  assert.deepEqual(project.expressionScenes, { version: 1, activeSceneId: null, scenes: [] });
  assert.equal(project.layout.patchBoard.dataWireCount, 1);
  assert.equal(project.layout.patchBoard.dataWireCountNeedsReview, false);
  assert.equal(project.layout.wiring.outputs.length, 1);
});

test('migration preserves explicit saved output count and GPIO assignments', () => {
  const saved = createDefaultProject();
  delete saved.layout.patchBoard.dataWireCount;
  delete saved.layout.patchBoard.dataWireCountNeedsReview;
  saved.layout.wiring.outputs = [
    { id: 'outer-wire', name: 'Outer wire', pin: 18, runIds: saved.layout.wiring.outputs[0].runIds.slice(0, 1) },
    { id: 'inner-wire', name: 'Inner wire', pin: 21, runIds: saved.layout.wiring.outputs[0].runIds.slice(1) },
  ];

  const migrated = migrateProject(saved);

  assert.equal(migrated.layout.patchBoard.dataWireCount, 2);
  assert.equal(migrated.layout.patchBoard.dataWireCountNeedsReview, false);
  assert.deepEqual(
    migrated.layout.wiring.outputs.map(({ id, pin }) => ({ id, pin })),
    [{ id: 'outer-wire', pin: 18 }, { id: 'inner-wire', pin: 21 }],
  );
});

test('a saved project keeps its explicit output assignments and physical count; an output holding nothing is dropped on load', () => {
  const saved = createDefaultProject();
  const [first, second] = saved.layout.wiring.outputs[0].runIds;
  const pins = [15, 18];
  saved.layout.wiring.outputs = [
    { id: 'wire-1', name: 'Wire 1', pin: pins[0], runIds: [first] },
    { id: 'wire-2', name: 'Wire 2', pin: pins[1], runIds: [second] },
  ];
  saved.layout.patchBoard.dataWireCount = pins.length;

  const migrated = migrateProject(jsonRoundTrip(saved));

  assert.equal(migrated.layout.patchBoard.dataWireCount, pins.length);
  assert.equal(migrated.layout.patchBoard.dataWireCountNeedsReview, false);
  assert.deepEqual(migrated.layout.wiring.outputs, saved.layout.wiring.outputs);

  // A pin with no runs holds no pixels, which the card rejects, so the load
  // keeps the wiring whole by dropping it rather than saving it.
  const withEmpty = jsonRoundTrip(saved);
  withEmpty.layout.wiring.outputs.push({ id: 'wire-3', name: 'Wire 3', pin: 17, runIds: [] });
  assert.deepEqual(migrateProject(withEmpty).layout.wiring.outputs.map(output => output.pin), pins);
});

test('saved physical outputs repair stale duplicate count metadata without requiring review', () => {
  const saved = createDefaultProject();
  const runIds = saved.layout.wiring.outputs[0].runIds;
  saved.layout.wiring.outputs = [
    { id: 'wire-a', pin: 16, runIds: runIds.slice(0, 1) },
    { id: 'wire-b', pin: 17, runIds: runIds.slice(1) },
  ];

  const migrated = migrateProject(saved);

  assert.equal(migrated.layout.patchBoard.dataWireCount, 2);
  assert.equal(migrated.layout.patchBoard.dataWireCountNeedsReview, false);
  assert.deepEqual(migrated.layout.wiring.outputs.map(output => output.pin), [16, 17]);
});

test('ambiguous saved projects default to one data wire and require review', () => {
  const saved = createDefaultProject();
  delete saved.layout.patchBoard.dataWireCount;
  delete saved.layout.patchBoard.dataWireCountNeedsReview;
  saved.layout.wiring = null;
  saved.devices.standaloneController.outputs = saved.devices.standaloneController.outputs.map(output => ({
    ...output,
    pixels: 0,
  }));

  const migrated = migrateProject(saved);

  assert.equal(migrated.layout.patchBoard.dataWireCount, 1);
  assert.equal(migrated.layout.patchBoard.dataWireCountNeedsReview, true);
  assert.equal(migrated.layout.wiring.outputs.length, 1);
});

test('empty legacy layouts still receive safe physical wiring metadata', () => {
  const migrated = migrateProject({
    version: 2,
    projectId: 'empty-layout',
    strips: [],
    patchBoard: null,
  });

  assert.equal(migrated.layout.patchBoard.dataWireCount, 1);
  assert.equal(migrated.layout.patchBoard.dataWireCountNeedsReview, true);
  assert.equal(migrated.layout.wiring.outputs.length, 1);
});

test('generic Studio migration rejects mapper project payloads instead of inventing a default layout', () => {
  const foreign = {
    format: 'lightweaver.mapper-project',
    version: 3,
    id: 'mapper-export',
    name: 'Mapper export',
    paths: [{ id: 'path-1', d: 'M0 0L10 10' }],
  };

  assert.equal(migrateProject(foreign), null);
});

test('generic Studio migration rejects canonical library backup envelopes', () => {
  const masterBackup = {
    format: 'lightweaver.library-backup',
    version: 1,
    exportedAt: '2026-08-01T00:00:00.000Z',
    projects: [],
    workspaceAssets: [],
  };

  assert.equal(migrateProject(masterBackup), null);
});

test('current-format imports reject duplicate strip ids before reference maps can collapse them', () => {
  const saved = createDefaultProject();
  const first = { ...saved.layout.strips[0], id: 'strip-7', name: 'First' };
  const second = { ...saved.layout.strips[0], id: 'strip-7', name: 'Second' };
  saved.layout.strips = [first, second];
  saved.layout.patchBoard = {
    ...saved.layout.patchBoard,
    patches: [
      { id: 'patch-first', source: { type: 'strip', stripId: 'strip-7' }, count: 10 },
      { id: 'patch-second', source: { type: 'strip', stripId: 'strip-7' }, count: 20 },
    ],
  };

  assert.equal(migrateProject(saved), null);
});

test('migration keeps valid Kaleidoscope metadata and warns while disabling malformed mappings', () => {
  const saved = createDefaultProject();
  saved.layout.strips[0].kaleidoscope = {
    enabled: true, pointCount: 4, startLed: 1, offsets: [0, 0, 0, 0],
  };
  saved.layout.strips[1].kaleidoscope = {
    enabled: true, pointCount: 4.5, startLed: 0, offsets: [0, 0, 0, 0],
  };

  const migrated = migrateProject(saved);

  assert.deepEqual(migrated.layout.strips[0].kaleidoscope, saved.layout.strips[0].kaleidoscope);
  assert.equal(migrated.layout.strips[1].kaleidoscope, undefined);
  assert.deepEqual(migrated.layout.projectWarnings.map(({ scope, stripId, code }) => ({ scope, stripId, code })), [{
    scope: 'kaleidoscope',
    stripId: saved.layout.strips[1].id,
    code: 'point-count',
  }]);
  assert.deepEqual(
    migrateProject(migrated).layout.projectWarnings,
    migrated.layout.projectWarnings,
    'startup validation and application may migrate the same project twice',
  );
});

test('generated default-circle legacy autosaves never re-merge over a current project', () => {
  // Saved current-version project: starter-configured single 37-LED section.
  // Still a generated default-circle layout, so `projectHasLayout` is false —
  // exactly the shape the reported "Older project" banner appeared on.
  const saved = createDefaultProject();
  saved.layout.strips = createDefaultCircleLayout({ totalPixels: 37, sectionCount: 1 });
  saved.layout.starterPending = false;
  saved.layout.patchBoard = createDefaultPatchBoard(saved.layout.strips);
  saved.layout.wiring = makeDefaultWiring(saved.layout.strips);

  // Stale legacy layout autosave whose strips are ALSO generated placeholder
  // sections. Before the fix this merged over the saved layout on EVERY boot,
  // and its migrated patch board re-derived dataWireCountNeedsReview = true.
  const legacyLayoutProject = {
    version: 2,
    strips: jsonRoundTrip(createDefaultCircleLayout()),
    viewBox: '0 0 640 400',
    patchBoard: null,
  };

  const booted = resolveStartupProject({
    savedProject: jsonRoundTrip(saved),
    legacyLayoutProject: jsonRoundTrip(legacyLayoutProject),
  });

  assert.deepEqual(
    booted.layout.strips.map(strip => `${strip.id}:${strip.pixelCount}`),
    ['default-outer-circle:37'],
    'the saved starter-configured layout must win over the generated legacy placeholder',
  );
  assert.equal(booted.layout.patchBoard.dataWireCountNeedsReview, false);

  // The legacy key is never cleared, so a second reload must stay stable too.
  const rebooted = resolveStartupProject({
    savedProject: jsonRoundTrip(booted),
    legacyLayoutProject: jsonRoundTrip(legacyLayoutProject),
  });
  assert.equal(rebooted.layout.patchBoard.dataWireCountNeedsReview, false);
  assert.deepEqual(
    rebooted.layout.strips.map(strip => `${strip.id}:${strip.pixelCount}`),
    ['default-outer-circle:37'],
  );
});

test('real drawn legacy layouts still rescue into a fresh default project', () => {
  const rescued = resolveStartupProject({
    savedProject: createDefaultProject(),
    legacyLayoutProject: {
      version: 2,
      strips: [{ id: 'legacy-strip', pathData: 'M0 0 L20 0', pixelCount: 20 }],
      viewBox: '0 0 640 400',
    },
  });

  assert.equal(rescued.layout.strips.length, 1);
  assert.equal(rescued.layout.strips[0].sourceLayerId, 'legacy-strip');
});

function projectWithLegacySectionLook() {
  const project = createDefaultProject();
  const strips = [
    { id: 'legacy_svg_path', pathData: 'M0 0 L5 0', pixelCount: 5 },
    { id: 'strip-1', pathData: 'M0 0 L8 0', pixelCount: 8 },
  ];
  const patchBoard = createDefaultPatchBoard(strips);
  Object.assign(project.layout, { strips, patchBoard, wiring: makeDefaultWiring(strips), starterPending: false });
  const targets = deriveSectionTargets(project.layout).map(target => target.stripId === 'legacy_svg_path'
    ? { ...target, look: { patternId: 'fire', speed: 1.4, brightness: 0, customHue: 110 } }
    : target);
  const controller = saveCurrentLookToController({}, { label: 'A', targets });
  project.devices.standaloneController = addProjectStacksToPlaylist(controller, ['a']);
  return project;
}

test('a legacy SVG path and its saved assignment migrate together on reopen', () => {
  const saved = projectWithLegacySectionLook();
  const expected = saved.devices.standaloneController.looks[0].sectionLooks['patch-legacy-svg-path'];
  saved.devices.standaloneController.looks.push({
    id: 'b', label: 'B', zones: { legacy_svg_path: { patternId: 'ocean', brightness: 0.4 } },
  });
  const reopened = migrateProject(jsonRoundTrip(saved));
  const { looks, activeLookId, playlist } = reopened.devices.standaloneController;
  assert.equal(reopened.layout.strips[0].id, 'strip-2');
  assert.equal(reopened.layout.strips[0].sourceLayerId, 'legacy_svg_path');
  assert.equal(reopened.layout.patchBoard.patches[0].id, 'patch-strip-2');
  assert.deepEqual(looks[0].sectionLooks['patch-strip-2'], expected);
  assert.equal(Object.hasOwn(looks[0].sectionLooks, 'patch-legacy-svg-path'), false);
  assert.equal(looks[1].sectionLooks['strip-2'].patternId, 'ocean');
  assert.equal(activeLookId, 'a');
  assert.equal(playlist[0].lookId, 'a');
  assert.equal(getProjectStackReview(looks[0], deriveSectionTargets(reopened.layout)).needsReview, false);
  const { config } = buildCardRuntimePackageFromProject({
    ...reopened.layout, standaloneController: reopened.devices.standaloneController,
  });
  const zone = config.looks.find(look => look.id === 'combo-a').zones.find(zone => zone.id === 'strip-2');
  assert.equal(zone.patternId, 'fire');
  assert.equal(zone.speed, 1.4);
  assert.equal(zone.brightness, 0);
  assert.equal(zone.customHue, 110);
  assert.deepEqual(migrateProject(jsonRoundTrip(reopened)).devices.standaloneController.looks, looks);
});

test('legacy strip migration rejects colliding saved assignment destinations', () => {
  const saved = projectWithLegacySectionLook();
  const assignments = saved.devices.standaloneController.looks[0].sectionLooks;
  assignments['patch-strip-2'] = { patternId: 'ocean' };
  assert.equal(migrateProject(jsonRoundTrip(saved)), null);
});

test('legacy strip migration rejects ambiguous canonical section IDs', () => {
  const saved = projectWithLegacySectionLook();
  const { patchBoard } = saved.layout;
  patchBoard.patches[1].id = 'patch-legacy-svg-path';
  patchBoard.chains[0].rowIds[1] = 'patch-legacy-svg-path';
  assert.equal(migrateProject(jsonRoundTrip(saved)), null);
});

test('old projects load without Kaleidoscope fields and legacy export strips new metadata', () => {
  const saved = createDefaultProject();
  assert.equal(migrateProject(saved).layout.strips.some(strip => 'kaleidoscope' in strip), false);
  saved.layout.strips[0].kaleidoscope = {
    enabled: true, pointCount: 4, startLed: 0, offsets: [0, 0, 0, 0],
  };
  saved.layout.projectWarnings = [{ scope: 'kaleidoscope', stripId: saved.layout.strips[0].id, code: 'x', message: 'x' }];
  const legacy = toLegacyProject(saved);
  assert.equal(legacy.strips.some(strip => 'kaleidoscope' in strip), false);
  assert.equal('projectWarnings' in legacy, false);
});

// ── origin provenance marker (defect C1b) ──────────────────────────────────
// projectCopyLabel.js's `projectCopyKind` reads `project.origin` to decide
// whether a card reconstruction may be described as a complete backup. That
// only works if the field actually survives a save/reload round trip.

test('a fresh default project has no origin marker', () => {
  const project = createDefaultProject();
  assert.equal(project.origin, null);
  assert.equal(migrateProject(project).origin, null);
});

test('migrateProject preserves a card-reconstruction origin marker across a save/reload round trip', () => {
  const saved = createDefaultProject();
  saved.origin = { kind: 'card-partial', cardId: 'lw-abc123', at: 1700000000000 };

  const migrated = migrateProject(jsonRoundTrip(saved));

  assert.deepEqual(migrated.origin, { kind: 'card-partial', cardId: 'lw-abc123', at: 1700000000000 });
});

test('migrateProject normalizes a malformed or hand-edited origin instead of trusting it verbatim', () => {
  const missingKind = createDefaultProject();
  missingKind.origin = { cardId: 'lw-abc123' };
  assert.equal(migrateProject(missingKind).origin, null);

  const wrongType = createDefaultProject();
  wrongType.origin = 'card-partial';
  assert.equal(migrateProject(wrongType).origin, null);

  const extraJunk = createDefaultProject();
  extraJunk.origin = { kind: 'card-partial', cardId: 42, at: 'not-a-number', evil: () => {} };
  assert.deepEqual(migrateProject(extraJunk).origin, { kind: 'card-partial', cardId: '42', at: 0 });
});

test('a v1/v2 legacy save never fabricates an origin marker it never had', () => {
  const migrated = migrateProject({
    version: 2,
    projectId: 'legacy-no-origin',
    strips: [],
  });
  assert.equal(migrated.origin, null);
});

// ── retired show-timeline model (clips/transitions/cues/autoLanes) ────────
// The timeline UI never shipped a reader for these; only makeDefaultRotaryCycleIds
// read showClips, and it now reads the card playlist instead. A saved envelope
// from before the removal may still carry all four keys — migrateProject must
// load it without throwing, drop the keys, and never write them back out.

test('a current-format envelope carrying the retired show-timeline keys loads without them and never resaves them', () => {
  const legacyEnvelope = {
    ...createDefaultProject(),
    show: {
      duration: 600,
      clips: [{ id: 'c1', track: 0, patternId: 'calm', start: 0, end: 10, label: 'Calm' }],
      transitions: [{ id: 't1', clipA: 'c1', clipB: 'c1', start: 0, end: 1, type: 'crossfade', curve: 'linear' }],
      cues: [{ t: 0, name: 'Start', kbd: 'Q1' }],
      autoLanes: [{ id: 'a1', label: 'Hue shift', color: '#c84a8a', param: 'hueShift', keys: [[0, 0.1]] }],
    },
  };

  const migrated = migrateProject(jsonRoundTrip(legacyEnvelope));

  assert.ok(migrated);
  assert.equal(migrated.show.duration, 600);
  assert.equal('clips' in migrated.show, false);
  assert.equal('transitions' in migrated.show, false);
  assert.equal('cues' in migrated.show, false);
  assert.equal('autoLanes' in migrated.show, false);
});

test('a v1/v2 legacy save carrying showClips/showTransitions/showCues/autoLanes loads without them', () => {
  const migrated = migrateProject({
    version: 2,
    projectId: 'legacy-timeline',
    strips: [],
    showClips: [{ id: 'c1', track: 0, patternId: 'calm', start: 0, end: 10 }],
    showTransitions: [{ id: 't1', clipA: 'c1', clipB: 'c1', start: 0, end: 1, type: 'crossfade', curve: 'linear' }],
    showCues: [{ t: 0, name: 'Start', kbd: 'Q1' }],
    autoLanes: [{ id: 'a1', label: 'Hue shift', color: '#c84a8a', param: 'hueShift', keys: [[0, 0.1]] }],
    showDuration: 450,
  });

  assert.ok(migrated);
  assert.equal(migrated.show.duration, 450);
  assert.equal('clips' in migrated.show, false);
  assert.equal('transitions' in migrated.show, false);
  assert.equal('cues' in migrated.show, false);
  assert.equal('autoLanes' in migrated.show, false);
});
