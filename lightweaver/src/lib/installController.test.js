// Layout's install and Patterns' Save to card must build the same body.
// Real card lw-b0fe81f61b44, 2026-11-22: after importing the Nov 19 project,
// Layout → Save to card left every section on Sparkle at 1.0 and the startup
// look combo-sparkle; Patterns → Save to card from the same file kept Fire at
// 0.91 and startup fire. The difference was promotePatternFirst, which only
// Patterns applied.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prepareCardDeployment } from './cardDeployment.js';
import { compactCardStorageConfig } from './cardStoragePayload.js';
import { runtimePackageForCardOperation } from './testStrip.js';
import { compileWiring } from './wiringCompiler.js';
import { layoutInstallController, promotePatternFirst } from './installController.js';

const project = JSON.parse(readFileSync(new URL('../../tests/fixtures/real-card-bench-2026-11-21/nov19-restore.lw.json', import.meta.url), 'utf8'));

function cardBody(controller) {
  const prepared = prepareCardDeployment({
    projectId: project.id,
    projectName: project.name,
    projectRevision: 1,
    strips: project.layout?.strips || [],
    patchBoard: project.layout?.patchBoard,
    wiring: project.layout?.wiring,
    standaloneController: controller,
  });
  return compactCardStorageConfig(runtimePackageForCardOperation(prepared.runtimePackage, { operation: 'save' }));
}

test('the Nov 19 project starts on its own Fire look when installed from Layout', () => {
  const controller = project.devices.standaloneController;
  assert.equal(controller.defaultLook.patternId, 'fire');
  const compiled = compileWiring({ wiring: project.layout.wiring, strips: project.layout.strips });
  const layoutBody = cardBody(layoutInstallController(controller, compiled.outputs || []));
  assert.equal(layoutBody.startupPatternId, 'fire');
  assert.deepEqual(layoutBody.zones.map(zone => [zone.patternId, zone.brightness]), Array(5).fill(['fire', 0.91]));
});

test('Layout and Patterns build the same startup and playlist order', () => {
  const controller = project.devices.standaloneController;
  const compiled = compileWiring({ wiring: project.layout.wiring, strips: project.layout.strips });
  const layout = layoutInstallController(controller, compiled.outputs || []);
  const patterns = promotePatternFirst({ ...controller, outputs: layout.outputs }, controller.defaultLook.patternId);
  assert.deepEqual(layout.playlist.map(entry => entry.id), patterns.playlist.map(entry => entry.id));
  assert.equal(cardBody(layout).startupPatternId, cardBody(patterns).startupPatternId);
});

test('without the promotion the body starts on the first saved look (the defect)', () => {
  const controller = project.devices.standaloneController;
  assert.notEqual(cardBody(controller).startupPatternId, 'fire');
});

test('putting the default look first keeps the recordings in the playlist', () => {
  // A comp with an overlay plays on the card as a recording; the footer's Save
  // to card swaps its entry to that recording before this runs. Without the
  // assets every recording entry was dropped, so the card played no recording.
  const sha = 'a'.repeat(64);
  const asset = { id: 'rec-1', label: 'Wings comp', byteLength: 100, mediaRef: { sha256: sha }, manifest: { lwseqSha256: sha } };
  const controller = {
    defaultLook: { patternId: 'fire' },
    sequenceAssets: [asset],
    playlist: [
      { id: 'fire', type: 'pattern', patternId: 'fire' },
      { id: 'comp-entry', type: 'sequence', sequenceAssetId: 'rec-1', groupingId: 'g1' },
    ],
  };
  const out = layoutInstallController(controller, []);
  assert.deepEqual(out.playlist.map(entry => [entry.type, entry.sequenceAssetId || entry.patternId]), [['pattern', 'fire'], ['sequence', 'rec-1']]);
  // A recording whose asset is not in the project is still dropped.
  const orphan = layoutInstallController({ ...controller, sequenceAssets: [] }, []);
  assert.deepEqual(orphan.playlist.map(entry => entry.type), ['pattern']);
});

// Bench card lw-b0fe81f61b44, 2026-12-04: the card's first look is a combo
// with the id "fire" and per-strip settings. Studio adopted it as playlist
// entry "fire" (look card-fire) with default pattern Fire, and Save to card
// put a plain Fire in front: look 0 lost its per-strip settings and the combo
// came back as "fire-2".
test('a playlist that already starts on the default pattern is left alone', () => {
  const controller = {
    defaultLook: { patternId: 'fire' },
    looks: [
      { id: 'card-fire', type: 'compound', label: 'Fire', defaultLook: { patternId: 'fire' }, sectionLooks: { 'patch-strip-1': { patternId: 'fire', customHue: 32 } } },
      { id: 'sparkle', type: 'compound', label: 'Sparkle', defaultLook: { patternId: 'sparkle' }, sectionLooks: {} },
    ],
    playlist: [
      { id: 'fire', type: 'combo', lookId: 'card-fire', label: 'Fire', enabled: true },
      { id: 'combo-sparkle', type: 'combo', lookId: 'sparkle', label: 'Sparkle', enabled: true },
    ],
    controls: { encoder: {} },
  };
  const next = promotePatternFirst(controller, 'fire');
  assert.deepEqual(next.playlist.map(entry => [entry.id, entry.type]), [['fire', 'combo'], ['combo-sparkle', 'combo']]);
  // Starting on another look still puts the default pattern first, as before.
  const sparkleFirst = promotePatternFirst({ ...controller, playlist: [...controller.playlist].reverse() }, 'fire');
  assert.deepEqual(sparkleFirst.playlist.map(entry => entry.type), ['pattern', 'combo', 'combo']);
  assert.equal(sparkleFirst.playlist[0].patternId, 'fire');
});

test('a project adopted from the bench card saves back the same look ids', async () => {
  const { projectSkeletonFromCardStatus } = await import('./discoveryCommit.js');
  const { reconstructInstalledCardState } = await import('./cardProjectAdoption.js');
  const read = JSON.parse(readFileSync(new URL('../../tests/fixtures/real-card-bench-2026-12-04/card-readback.json', import.meta.url), 'utf8'));
  const status = read['/api/status'];
  const adopted = reconstructInstalledCardState({
    skeleton: projectSkeletonFromCardStatus(status),
    patterns: read['/api/patterns'], zones: read['/api/zones'], cardId: status.cardId, firmwareInfo: read['/api/firmware-info'],
  });
  const controller = adopted.devices.standaloneController;
  const compiled = compileWiring({ wiring: adopted.wiring, strips: adopted.strips });
  const prepared = prepareCardDeployment({
    projectId: status.projectId, projectName: 'Bench', projectRevision: status.projectRevision + 1,
    strips: adopted.strips, patchBoard: adopted.patchBoard, wiring: adopted.wiring,
    standaloneController: layoutInstallController(controller, compiled.outputs || []),
  });
  const body = compactCardStorageConfig(runtimePackageForCardOperation(prepared.runtimePackage, { operation: 'save' }));
  assert.deepEqual(body.looks.map(look => look.id), read['/api/patterns'].patterns.map(look => look.id));
  assert.equal(body.looks[0].mode, 'combo');
  assert.equal(body.looks[0].zones.length, 5);
  assert.equal(body.startupPatternId, 'fire');
});
