import assert from 'node:assert/strict';
import test from 'node:test';
import { CARD_HARDWARE_CAPABILITIES } from './cardRuntimeContract.js';
import { compileWiring } from './wiringCompiler.js';
import { prepareCardDeployment } from './cardDeployment.js';
import { normalizePatchBoard } from './patchBoard.js';
import { layoutInstallController } from './installController.js';
import { cardSaveProject, cardSaveProjectFromSnapshot } from './cardSaveProject.js';

const strips = ['Ring 1', 'Ring 2', 'Ring 3'].map((name, index) => ({
  id: `strip-${index + 1}`, name, pixelCount: 10, pixels: Array.from({ length: 10 }, (_, i) => ({ x: i, y: index })),
}));
const run = id => ({ id, type: 'strip', source: { stripId: id, from: 0, to: 9 }, directionPolicy: 'flexible', physicalDirection: 'source-forward', seamLed: null });
const wiring = {
  version: 1, locked: false, verified: false,
  outputs: [{ id: 'o1', name: 'One', pin: 18, runIds: ['strip-1', 'strip-2'] }, { id: 'o2', name: 'Two', pin: 17, runIds: ['strip-3'] }],
  runs: strips.map(strip => run(strip.id)),
};
const compiledWiring = compileWiring({ wiring, strips, capabilities: CARD_HARDWARE_CAPABILITIES });
const patchBoard = { version: 1, dataWireCount: 2 };
const symSettings = { speed: 0.7 };
const palette = ['#ff0000', '#00ff00'];
const standaloneController = { defaultLook: { patternId: 'aurora' }, looks: [] };

const snapshot = {
  id: 'ring-piece',
  name: 'Ring piece',
  layout: { strips, patchBoard, wiring },
  pattern: { palette, symSettings, sidesMirrored: true },
  devices: { standaloneController },
};

test('the footer save and Layout save build the same config for the same project', () => {
  assert.equal(compiledWiring.ok, true);
  // What Layout does: CardInstallAction prepares the board and the controller,
  // CardPushControl assembles the project from its props.
  const layout = prepareCardDeployment(cardSaveProject({
    projectId: 'ring-piece',
    projectName: 'Ring piece',
    projectRevision: 4,
    strips,
    patchBoard: normalizePatchBoard(patchBoard, strips),
    wiring,
    compiledWiring,
    symSettings,
    standaloneController: layoutInstallController(standaloneController, compiledWiring.outputs),
    palette,
  }), { cardId: 'lw-aabbccddeeff' });
  const footer = prepareCardDeployment(cardSaveProjectFromSnapshot(snapshot, { compiledWiring, projectRevision: 4 }), { cardId: 'lw-aabbccddeeff' });
  assert.deepEqual(footer.config, layout.config);
  assert.equal(footer.fingerprint, layout.fingerprint);
  // The compiled wiring is what carries the sections: the footer used to leave it out.
  assert.ok(footer.config.zones.length >= 2);
});

test('the footer input carries compiled wiring, tuning and palette', () => {
  const project = cardSaveProjectFromSnapshot(snapshot, { compiledWiring, projectRevision: 4, projectFingerprint: 'abc' });
  assert.equal(project.compiledWiring, compiledWiring);
  assert.deepEqual(project.symSettings, symSettings);
  assert.deepEqual(project.palette, palette);
  assert.equal(project.projectFingerprint, 'abc');
  assert.equal(project.standaloneController.outputs.length, compiledWiring.outputs.length);
});
