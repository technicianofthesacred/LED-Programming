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

// The browser's storage, or null where there is none (unit tests, private modes).
function browserStorage() {
  try { return typeof window !== 'undefined' ? window.localStorage : null; } catch { return null; }
}

// Set to '1' in a browser to see the owner layout even where the build-time
// switch below is on. Browser specs for the owner tools set it first.
export const OWNER_MODE_STORAGE_KEY = 'lw_layout_owner_mode';

// The build-time switch the Playwright test server sets. A browser that has
// asked for owner mode (OWNER_MODE_STORAGE_KEY) wins over it.
export function legacyInspectorDefault(env = {}, storage = browserStorage()) {
  try {
    if (storage?.getItem?.(OWNER_MODE_STORAGE_KEY) === '1') return false;
  } catch { /* Storage can throw; the build switch then decides. */ }
  return env?.VITE_LW_LAYOUT_LEGACY_INSPECTOR === '1';
}

// What the Advanced bar's way back is called, by the mode it returns to.
export function advancedBackLabel(layersMode) {
  return layersMode === 'wiring' ? 'Back to Wiring' : 'Back to Arrange';
}

// Owners have no Advanced tab. When the older inspector shows by itself, the
// bar above it names the flow that needed it, in this order of priority.
export function detailsFlowName({ firstLedPicker = false, kaleidoscopeEditor = false, pendingDraw = false, drawMode = false, shapesOpen = false, pathSelected = false } = {}) {
  if (firstLedPicker) return 'First light';
  if (kaleidoscopeEditor) return 'Reflection points';
  if (pendingDraw || shapesOpen) return 'New strip';
  if (drawMode) return 'Drawing';
  if (pathSelected) return 'Artwork paths';
  return 'Artwork layer';
}

// Drawing and naming a new strip end with their own Cancel; every other flow
// can be left with the Back button.
export function canLeaveDetailsFlow({ drawMode = false, pendingDraw = false } = {}) {
  return !drawMode && !pendingDraw;
}

// Where the artwork selection (lines picked on the canvas, or an artwork layer
// with no strip yet) is shown. Owners always get it in the Layers panel. The
// older browser specs never choose the Layers tab, so with the legacy switch on
// they keep the older inspector block until the Layers tab is chosen.
export function selectionInLayersPanel({ legacyDefault = false, sideTab = 'details' } = {}) {
  return !legacyDefault || sideTab === 'layers';
}
