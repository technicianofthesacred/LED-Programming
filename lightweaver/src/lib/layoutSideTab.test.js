import test from 'node:test';
import assert from 'node:assert/strict';
import { advancedBackLabel, canLeaveDetailsFlow, detailsFlowName, initialSideTab, legacyInspectorDefault, selectionInLayersPanel, shouldRememberSideTab } from './layoutSideTab.js';

test('owner mode opens on the new panel whatever the browser remembered', () => {
  assert.equal(initialSideTab({ stored: null, legacyDefault: false }), 'layers');
  assert.equal(initialSideTab({ stored: 'details', legacyDefault: false }), 'layers');
  assert.equal(initialSideTab({ stored: 'layers', legacyDefault: false }), 'layers');
  assert.equal(initialSideTab({ stored: 'junk', legacyDefault: false }), 'layers');
  assert.equal(initialSideTab(), 'layers');
});

test('legacy mode keeps the old rule exactly', () => {
  assert.equal(initialSideTab({ stored: null, legacyDefault: true }), 'details');
  assert.equal(initialSideTab({ stored: 'details', legacyDefault: true }), 'details');
  assert.equal(initialSideTab({ stored: 'layers', legacyDefault: true }), 'layers');
  assert.equal(initialSideTab({ stored: 'junk', legacyDefault: true }), 'details');
});

test('only legacy mode remembers a visit to Advanced', () => {
  assert.equal(shouldRememberSideTab({ legacyDefault: false }), false);
  assert.equal(shouldRememberSideTab({ legacyDefault: true }), true);
  assert.equal(shouldRememberSideTab(), false);
});

test('the legacy switch is on only for the exact value 1', () => {
  assert.equal(legacyInspectorDefault({ VITE_LW_LAYOUT_LEGACY_INSPECTOR: '1' }), true);
  assert.equal(legacyInspectorDefault({ VITE_LW_LAYOUT_LEGACY_INSPECTOR: '0' }), false);
  assert.equal(legacyInspectorDefault({ VITE_LW_LAYOUT_LEGACY_INSPECTOR: 'true' }), false);
  assert.equal(legacyInspectorDefault({}), false);
  assert.equal(legacyInspectorDefault(), false);
});

test('the Advanced bar names the mode it returns to', () => {
  assert.equal(advancedBackLabel('wiring'), 'Back to Wiring');
  assert.equal(advancedBackLabel('arrange'), 'Back to Arrange');
});

test('the details bar names the flow that needed the older inspector', () => {
  assert.equal(detailsFlowName({ firstLedPicker: true, drawMode: true }), 'First light');
  assert.equal(detailsFlowName({ kaleidoscopeEditor: true }), 'Reflection points');
  assert.equal(detailsFlowName({ pendingDraw: true, drawMode: true }), 'New strip');
  assert.equal(detailsFlowName({ shapesOpen: true }), 'New strip');
  assert.equal(detailsFlowName({ drawMode: true }), 'Drawing');
  assert.equal(detailsFlowName({ pathSelected: true }), 'Artwork paths');
  assert.equal(detailsFlowName({}), 'Artwork layer');
  assert.equal(detailsFlowName(), 'Artwork layer');
});

test('drawing and naming a strip are left by their own Cancel, not by Back', () => {
  assert.equal(canLeaveDetailsFlow({ drawMode: true }), false);
  assert.equal(canLeaveDetailsFlow({ pendingDraw: true }), false);
  assert.equal(canLeaveDetailsFlow({}), true);
  assert.equal(canLeaveDetailsFlow(), true);
});

test('the artwork selection lives in the Layers panel for owners and when Layers is chosen', () => {
  assert.equal(selectionInLayersPanel({ legacyDefault: false, sideTab: 'details' }), true);
  assert.equal(selectionInLayersPanel({ legacyDefault: false, sideTab: 'layers' }), true);
  assert.equal(selectionInLayersPanel({ legacyDefault: true, sideTab: 'layers' }), true);
  assert.equal(selectionInLayersPanel({ legacyDefault: true, sideTab: 'details' }), false);
  assert.equal(selectionInLayersPanel(), true);
});
