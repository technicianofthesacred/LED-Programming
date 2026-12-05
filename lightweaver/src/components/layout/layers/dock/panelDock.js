// The Layout side panel's dock, as plain data. Which panels exist, the order
// they sit in, which ones float over the canvas, and any heights the owner set.
// No React here; PanelDock.jsx holds this in state and saves it.

// Layers sits on top, so nothing above it can push it down.
export const DOCK_IDS = ['layers', 'comps', 'patterns', 'advanced'];
// v2: Layers first. An arrangement saved before that starts again from the new order.
export const DOCK_KEY = 'lw_layout_panel_dock_v2';
// A docked panel keeps one height whatever it holds, and scrolls inside it.
// These are the heights before the owner drags one. Comps is only its tab row.
export const DOCKED_DEFAULT_H = { patterns: 150, advanced: 196 };

export const FLOAT_MIN_W = 220;
export const FLOAT_MAX_W = 560;
export const FLOAT_MIN_H = 80;
export const DOCKED_MIN_H = 60;

const finite = value => typeof value === 'number' && Number.isFinite(value);
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

export function defaultDock() {
  return { order: [...DOCK_IDS], floating: {}, heights: {} };
}
export function resetDock() { return defaultDock(); }

function cleanRect(raw) {
  if (!raw || typeof raw !== 'object' || !finite(raw.x) || !finite(raw.y)) return null;
  const w = finite(raw.w) ? clamp(Math.round(raw.w), FLOAT_MIN_W, FLOAT_MAX_W) : 300;
  const h = finite(raw.h) ? Math.max(FLOAT_MIN_H, Math.round(raw.h)) : null;
  return { x: Math.round(raw.x), y: Math.round(raw.y), w, h };
}

// Anything read from storage is untrusted: unknown ids go, missing ones come
// back in their default place, numbers are clamped.
export function normaliseDock(raw) {
  const base = defaultDock();
  if (!raw || typeof raw !== 'object') return base;
  const seen = new Set();
  const order = [];
  if (Array.isArray(raw.order)) {
    for (const id of raw.order) {
      if (DOCK_IDS.includes(id) && !seen.has(id)) { seen.add(id); order.push(id); }
    }
  }
  DOCK_IDS.forEach((id, index) => {
    if (seen.has(id)) return;
    // Back in its default place: after the nearest earlier default panel that is present.
    let at = 0;
    for (let back = index - 1; back >= 0; back -= 1) {
      const found = order.indexOf(DOCK_IDS[back]);
      if (found >= 0) { at = found + 1; break; }
    }
    order.splice(at, 0, id);
    seen.add(id);
  });
  base.order = order;
  if (raw.floating && typeof raw.floating === 'object') {
    for (const id of DOCK_IDS) {
      const rect = cleanRect(raw.floating[id]);
      if (rect) base.floating[id] = rect;
    }
  }
  if (raw.heights && typeof raw.heights === 'object') {
    for (const id of DOCK_IDS) {
      const value = raw.heights[id];
      if (finite(value) && value > 0) base.heights[id] = Math.max(DOCKED_MIN_H, Math.round(value));
    }
  }
  return base;
}

// The panels sitting in the dock, in order (floating ones are not in the column).
export function dockedOrder(state) {
  return state.order.filter(id => !state.floating[id]);
}

// Put a panel at `index` among the docked panels. Also un-floats it.
export function moveDocked(state, id, index) {
  if (!DOCK_IDS.includes(id)) return state;
  const floating = { ...state.floating };
  delete floating[id];
  const docked = state.order.filter(other => other !== id && !floating[other]);
  const at = clamp(Math.round(index), 0, docked.length);
  const before = docked[at] ?? null;
  const rest = state.order.filter(other => other !== id);
  const insertAt = before ? rest.indexOf(before) : rest.length;
  rest.splice(insertAt, 0, id);
  return { ...state, order: rest, floating };
}
export const dockPanel = moveDocked;

export function floatPanel(state, id, rect) {
  if (!DOCK_IDS.includes(id)) return state;
  const clean = cleanRect(rect);
  if (!clean) return state;
  return { ...state, floating: { ...state.floating, [id]: clean } };
}

export function setHeight(state, id, px) {
  if (!DOCK_IDS.includes(id)) return state;
  const heights = { ...state.heights };
  if (px == null || !finite(px)) delete heights[id];
  else heights[id] = Math.max(DOCKED_MIN_H, Math.round(px));
  return { ...state, heights };
}

// Keeps at least the title bar on screen: a panel dragged off the edge, or a
// window made smaller, never strands a panel nobody can grab.
export function clampFloating(state, viewport, bar = 26) {
  const ids = Object.keys(state.floating);
  if (!ids.length) return state;
  let changed = false;
  const floating = {};
  for (const id of ids) {
    const rect = state.floating[id];
    const w = clamp(rect.w, FLOAT_MIN_W, Math.min(FLOAT_MAX_W, Math.max(FLOAT_MIN_W, viewport.width - 8)));
    const x = clamp(rect.x, 4, Math.max(4, viewport.width - w - 4));
    const y = clamp(rect.y, 4, Math.max(4, viewport.height - bar - 4));
    const h = rect.h == null ? null : clamp(rect.h, FLOAT_MIN_H, Math.max(FLOAT_MIN_H, viewport.height - y - 4));
    if (x !== rect.x || y !== rect.y || w !== rect.w || h !== rect.h) changed = true;
    floating[id] = { x, y, w, h };
  }
  return changed ? { ...state, floating } : state;
}

// Where a dragged panel would land: its index among `others` (the docked panels
// without it), from the pointer's Y against each panel's midpoint.
export function insertionIndex(pointerY, midpoints) {
  let index = 0;
  while (index < midpoints.length && pointerY > midpoints[index]) index += 1;
  return index;
}

export function readDock() {
  try {
    const text = window.localStorage.getItem(DOCK_KEY);
    return normaliseDock(text ? JSON.parse(text) : null);
  } catch { return defaultDock(); }
}
export function writeDock(state) {
  try { window.localStorage.setItem(DOCK_KEY, JSON.stringify(state)); } catch { /* Kept in memory for this visit. */ }
}
