// Which view the Layout side column opens on.
//
// Owners open on the new panel (Wiring or Arrange) every time. Advanced, the
// older inspector, is a visit: it is not remembered, so a reload returns to
// Wiring or Arrange. The older browser specs were written when the inspector
// was the home; the test server turns on `legacyDefault` for them (see the
// Playwright configs), which keeps the old rule exactly: the owner's last
// choice is remembered and the inspector is where a fresh browser starts.

export const SIDE_TAB_STORAGE_KEY = 'lw_layout_side_tab';

// `stored` is whatever the browser kept ('layers', 'details' or nothing).
export function initialSideTab({ stored = null, legacyDefault = false } = {}) {
  if (!legacyDefault) return 'layers';
  return stored === 'layers' ? 'layers' : 'details';
}

// Whether choosing a view is written to the browser. Owners keep nothing:
// Advanced is a visit. The legacy rule remembers every choice.
export function shouldRememberSideTab({ legacyDefault = false } = {}) {
  return Boolean(legacyDefault);
}

// The build-time switch the Playwright test server sets.
export function legacyInspectorDefault(env = {}) {
  return env?.VITE_LW_LAYOUT_LEGACY_INSPECTOR === '1';
}

// What the Advanced bar's way back is called, by the mode it returns to.
export function advancedBackLabel(layersMode) {
  return layersMode === 'wiring' ? 'Back to Wiring' : 'Back to Arrange';
}
