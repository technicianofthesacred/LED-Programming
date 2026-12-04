import { useSyncExternalStore } from 'react';

// Which overlay the owner is working on, shared by the Layers panel (its row
// is marked, Placed look options edits it) and the canvas (its frame shows
// for dragging and sizing). It is a way of looking, never saved: the overlays
// themselves live in the project's arrangement record (lib/overlays.js).

let selected = null; // { groupingId, overlayId } | null
const listeners = new Set();

export function selectOverlay(groupingId, overlayId) {
  const next = groupingId && overlayId ? { groupingId, overlayId } : null;
  if (next?.groupingId === selected?.groupingId && next?.overlayId === selected?.overlayId) return;
  selected = next;
  listeners.forEach(listener => listener());
}

const subscribe = listener => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function useSelectedOverlay() {
  return useSyncExternalStore(subscribe, () => selected, () => null);
}

/** The overlay that is selected in this grouping, or null. */
export function selectedOverlayIn(grouping, selection) {
  if (!grouping || !selection || selection.groupingId !== grouping.id) return null;
  return (grouping.overlays || []).find(overlay => overlay.id === selection.overlayId) || null;
}

// A drag or a dial writes many times a second. They become one Undo step: a
// write counts as a new step only when the last write to the same overlay was
// a while ago.
const STEP_GAP_MS = 700;
const lastWrite = new Map();

export function overlayHistoryStep(overlayId, now = Date.now()) {
  const previous = lastWrite.get(overlayId);
  lastWrite.set(overlayId, now);
  return previous == null || now - previous > STEP_GAP_MS;
}
