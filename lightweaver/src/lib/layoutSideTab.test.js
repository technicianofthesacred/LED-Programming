import test from 'node:test';
import assert from 'node:assert/strict';
import { advancedBackLabel, initialSideTab, legacyInspectorDefault, shouldRememberSideTab } from './layoutSideTab.js';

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
