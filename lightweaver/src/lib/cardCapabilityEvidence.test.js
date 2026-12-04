// A card that holds exactly the open project must not read back as "differs".
//
// What Studio builds for a card depends on the capabilities the card reports: a
// playlist over several Layout arrangements compiles to zone sets only for a
// card with `lookZoneSets`. The save path passed them; the fingerprint that
// compares the open project with the card did not, so the two hashed different
// configs (THINKING.md 2026-12-01, "Open"). These tests pin both halves.
import test from 'node:test';
import assert from 'node:assert/strict';

import { prepareCardDeployment } from './cardDeployment.js';
import {
  cardProjectFingerprint,
  cardProjectFingerprintVariants,
  matchesCardProjectEvidence,
  reconcileCardProjectFingerprint,
} from './cardProjectResolver.js';
import { connectedCardCapabilities, connectedCardConfigLimitBytes, connectedCardEvidence, studioFingerprintsForCard } from './cardCapabilityEvidence.js';
import { createProjectLifecycle, markInstalled, reverifyInstallation, structurallyInstalledRecord } from './projectLifecycle.js';
import { addBlankGrouping, activeGrouping, addLayer, normalizeGroupings, setLayerMirror } from './groupings.js';
import { createDefaultPatchBoard } from './patchBoard.js';
import { makeDefaultWiring } from './wiringModel.js';

const CAPABILITIES = Object.freeze({ lookZoneSets: 1, symmetrySides: 1, layerArrangements: 1, exactWrites: { version: 1 } });

const strip = (id, pixelCount) => ({
  id, name: `Strip ${id}`, pixelCount,
  pixels: Array.from({ length: pixelCount }, (_, index) => ({ x: index, y: 0 })),
});
const gid = state => activeGrouping(state).id;
const add = (state, options) => addLayer(state, gid(state), options).state;
const layerId = (state, name) => {
  const find = layers => layers.flatMap(layer => [layer, ...find(layer.children.filter(node => !node.stripId))]);
  return find(activeGrouping(state).layers).find(layer => layer.name === name).id;
};
const entry = (id, groupingId) => ({ id, type: 'pattern', patternId: 'ocean', label: id, enabled: true, groupingId });

// A Studio project whose playlist uses two Layout arrangements.
function twoArrangementProject() {
  const strips = [strip('a', 6), strip('b', 6), strip('c', 4)];
  let groupings = normalizeGroupings(null, strips);
  groupings = add(groupings, { name: 'Left', refs: ['strip:a'] });
  groupings = add(groupings, { name: 'Right', refs: ['strip:b'] });
  groupings = setLayerMirror(groupings, gid(groupings), layerId(groupings, 'Right'), layerId(groupings, 'Left'), { flip: true });
  const one = gid(groupings);
  groupings = addBlankGrouping(groupings, 'Two');
  const two = gid(groupings);
  groupings = add(groupings, { name: 'Line', refs: ['strip:c', 'strip:a'] });
  return {
    id: 'piece',
    name: 'Piece',
    layout: {
      strips,
      patchBoard: createDefaultPatchBoard(strips),
      wiring: makeDefaultWiring(strips),
      groupings,
    },
    devices: { standaloneController: { playlist: [entry('x', one), entry('y', two)] } },
  };
}

// What the save path writes: the flat card-facing shape, the card's evidence,
// and a revision (the fingerprint must not depend on it).
function savedConfig(project, evidence, projectRevision = 7) {
  const { layout } = project;
  return prepareCardDeployment({
    projectId: project.id,
    projectName: project.name,
    projectRevision,
    strips: layout.strips,
    patchBoard: layout.patchBoard,
    wiring: layout.wiring,
    groupings: layout.groupings,
    standaloneController: project.devices.standaloneController,
  }, evidence).config;
}

test('the red case: without the card\'s capabilities the fingerprint is not the one the save wrote', () => {
  const project = twoArrangementProject();
  const written = savedConfig(project, { capabilities: CAPABILITIES });
  assert.ok(Array.isArray(written.zoneSets) && written.zoneSets.length === 1, 'the capable card was written zone sets');
  // Before the fix every comparison hashed the project as for an older card.
  assert.notEqual(cardProjectFingerprint(project), written.projectFingerprint);
  assert.equal(matchesCardProjectEvidence(project, { projectId: 'piece', projectFingerprint: written.projectFingerprint }), false);
});

test('the fix: with the card\'s capabilities the fingerprint equals what the save wrote', () => {
  const project = twoArrangementProject();
  const written = savedConfig(project, { capabilities: CAPABILITIES });
  assert.equal(cardProjectFingerprint(project, CAPABILITIES), written.projectFingerprint);
  assert.equal(matchesCardProjectEvidence(project, {
    projectId: 'piece', projectFingerprint: written.projectFingerprint, capabilities: CAPABILITIES,
  }), true);
});

test('a card written before capabilities were passed along still reads as holding the project', () => {
  const project = twoArrangementProject();
  const oldWrite = savedConfig(project, {});
  assert.equal('zoneSets' in oldWrite, false);
  assert.equal(matchesCardProjectEvidence(project, {
    projectId: 'piece', projectFingerprint: oldWrite.projectFingerprint, capabilities: CAPABILITIES,
  }), true, 'the capability-free recomputation is an exact candidate too');
  // A different project is still different, whatever the capabilities.
  const other = twoArrangementProject();
  other.name = 'Other';
  assert.equal(matchesCardProjectEvidence(other, {
    projectId: 'piece', projectFingerprint: oldWrite.projectFingerprint, capabilities: CAPABILITIES,
  }), false);
  assert.equal(matchesCardProjectEvidence(project, {
    projectId: 'piece', projectFingerprint: 'f'.repeat(32), capabilities: CAPABILITIES,
  }), false, 'never project-id equality alone');
});

test('a project with one arrangement hashes the same with or without capabilities', () => {
  const project = twoArrangementProject();
  project.devices.standaloneController.playlist = project.devices.standaloneController.playlist.slice(0, 1);
  assert.equal(cardProjectFingerprint(project, CAPABILITIES), cardProjectFingerprint(project));
  assert.equal(cardProjectFingerprintVariants(project, CAPABILITIES).length, 1);
});

test('variants list the card-capability fingerprint first, and reconcile keeps whichever a record holds', () => {
  const project = twoArrangementProject();
  const [withCapabilities, plain] = cardProjectFingerprintVariants(project, CAPABILITIES);
  assert.notEqual(withCapabilities, plain);
  assert.equal(withCapabilities, cardProjectFingerprint(project, CAPABILITIES));
  assert.equal(reconcileCardProjectFingerprint([withCapabilities, plain]), withCapabilities);
  assert.equal(reconcileCardProjectFingerprint([withCapabilities, plain], plain.toUpperCase()), plain);
  assert.equal(reconcileCardProjectFingerprint([withCapabilities, plain], 'unrelated'), withCapabilities);
});

test('connectedCardCapabilities reads the link only while connected, and only for the named card', () => {
  assert.equal(connectedCardCapabilities({ state: 'disconnected', readiness: { capabilities: CAPABILITIES } }), undefined);
  assert.equal(connectedCardCapabilities(null), undefined);
  assert.deepEqual(connectedCardEvidence({ state: 'disconnected' }), {});
});

test('installation records written under either rule stay recognised, and a different structure never is', () => {
  const project = twoArrangementProject();
  const [withCapabilities, plain] = cardProjectFingerprintVariants(project, CAPABILITIES);
  const base = createProjectLifecycle();
  const install = studioFingerprint => markInstalled(base, {
    generation: base.generation,
    revision: base.editedRevision,
    cardId: 'lw-aabbccddeeff',
    projectRevision: 7,
    projectFingerprint: studioFingerprint,
    studioFingerprint,
    verified: true,
  });
  for (const recorded of [withCapabilities, plain]) {
    const state = install(recorded);
    assert.ok(structurallyInstalledRecord(state, [withCapabilities, plain]), 'recognised by the variant list');
    assert.equal(structurallyInstalledRecord(state, 'f'.repeat(32)), null);
    assert.equal(structurallyInstalledRecord(state, [withCapabilities, plain].map(value => value.replace(/.$/, 'x'))), null);
  }
  // A string still works exactly as before.
  assert.ok(structurallyInstalledRecord(install(plain), plain));
});

test('re-verifying a restored record accepts either variant, and still needs card id, revision and project id', () => {
  const project = twoArrangementProject();
  const [withCapabilities, plain] = cardProjectFingerprintVariants(project, CAPABILITIES);
  const base = createProjectLifecycle();
  const installed = markInstalled(base, {
    generation: base.generation, revision: base.editedRevision, cardId: 'lw-aabbccddeeff',
    projectRevision: 7, projectFingerprint: plain, studioFingerprint: plain, verified: true,
  });
  const restored = { ...installed, installation: { ...installed.installation, verified: false } };
  const evidence = {
    cardId: 'lw-aabbccddeeff', projectId: 'piece', studioProjectId: 'piece',
    projectRevision: 7, projectFingerprint: plain, studioProjectFingerprint: [withCapabilities, plain],
  };
  assert.equal(reverifyInstallation(restored, evidence).installation.verified, true);
  assert.equal(reverifyInstallation(restored, { ...evidence, cardId: 'lw-000000000000' }).installation.verified, false);
  assert.equal(reverifyInstallation(restored, { ...evidence, projectRevision: 8 }).installation.verified, false);
  assert.equal(reverifyInstallation(restored, { ...evidence, studioProjectId: 'elsewhere' }).installation.verified, false);
  assert.equal(reverifyInstallation(restored, { ...evidence, studioProjectFingerprint: ['0'.repeat(32)] }).installation.verified, false);
});

test('studioFingerprintsForCard with no connected card is the plain fingerprint', () => {
  const project = twoArrangementProject();
  assert.deepEqual(studioFingerprintsForCard(project, { state: 'disconnected' }), [cardProjectFingerprint(project)]);
});

test('connectedCardConfigLimitBytes keeps the fixed limit without a connected card', () => {
  const readiness = { capabilities: { configFileStore: 1 }, limits: { configStorageBytes: 65536 } };
  assert.equal(connectedCardConfigLimitBytes({ state: 'disconnected', readiness }), 3968);
  assert.equal(connectedCardConfigLimitBytes(null), 3968);
});
