// Pale colours played white on the strip because the card sent screen values
// straight to the LEDs (2026-12-04, Ember sweep). New projects play
// screen-matched colour (gamma); saved projects keep what they hold so an
// installed card still matches; Card Home switches them and tries a white
// balance on the strip.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultProject, migrateProject } from './projectModel.js';
import { buildCardRuntimePackageFromProject } from './cardRuntimeProject.js';
import { buildLiveHardwareControlPayload } from './cardLiveControl.js';

const ledOf = project => project.devices.standaloneController.led;

test('a new project plays screen-matched colour, and keeps it through a reload', () => {
  const project = createDefaultProject();
  assert.equal(ledOf(project).outputGammaEnabled, true);
  assert.equal(ledOf(migrateProject(JSON.parse(JSON.stringify(project)))).outputGammaEnabled, true);
});

test('a saved project keeps the colour it holds, so its installed card still matches', () => {
  const project = createDefaultProject();
  ledOf(project).outputGammaEnabled = false;
  assert.equal(ledOf(migrateProject(JSON.parse(JSON.stringify(project)))).outputGammaEnabled, false);
  delete ledOf(project).outputGammaEnabled;
  assert.equal(ledOf(migrateProject(JSON.parse(JSON.stringify(project)))).outputGammaEnabled, false);
});

test('the card body carries screen-matched colour and the white balance', () => {
  const project = createDefaultProject();
  Object.assign(ledOf(project), { calibration: { red: 1, green: 0.7, blue: 0.8 } });
  const { config } = buildCardRuntimePackageFromProject({ ...project.layout, standaloneController: project.devices.standaloneController });
  assert.equal(config.led.outputGammaEnabled, true);
  assert.deepEqual(config.led.calibration, { red: 1, green: 0.7, blue: 0.8 });
});

test('a white balance can be tried on the strip as a live command', () => {
  assert.deepEqual(buildLiveHardwareControlPayload({ outputCalibration: { red: 1, green: 0.62, blue: 1.4 } }),
    { outputCalibration: { red: 1, green: 0.62, blue: 1 } });
  assert.deepEqual(buildLiveHardwareControlPayload({ colorOrder: 'grb' }), { colorOrder: 'GRB' });
  assert.deepEqual(buildLiveHardwareControlPayload({ outputCalibration: { red: 'x' } }), {});
});
