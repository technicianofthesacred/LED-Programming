// The Layers panel's overlay moves, kept out of LayersPanel.jsx. An overlay
// row is lifted with the panel's own swatch lift (drag a row, or hold it on a
// touch screen) and set down on a layer or strip row, or back on the pinned
// Overlays group.
import { addOverlayTarget, overlaysOnRef, setOverlayTargets } from '../../../lib/overlays.js';
import { placedLookGradient } from '../../../lib/placedSwatches.js';

/** What the swatch lift carries for an overlay row. */
export const overlayLiftItem = overlay => ({
  swatchId: `overlay:${overlay.id}`, label: overlay.name, overlayId: overlay.id,
  placed: { gradient: placedLookGradient(overlay.picture) },
});

/** The overlays listed under a layer or strip row (`ref`), in the arrangement's order. */
export const overlayRowsUnder = (grouping, ref) => overlaysOnRef(grouping, ref);

/**
 * Where a lifted overlay row was set down, as a change to the record, or null
 * for nowhere. On the pinned group (an element inside `[data-overlay-everything]`):
 * everything. On a row: that row instead of its targets, or as one more with
 * `add` (Alt or Option held).
 */
export function overlayDropChange({ groupingId, overlayId, rowRef = null, element = null, add = false }) {
  if (element?.closest?.('[data-overlay-everything]')) return state => setOverlayTargets(state, groupingId, overlayId, []);
  if (!rowRef) return null;
  return state => (add ? addOverlayTarget(state, groupingId, overlayId, rowRef) : setOverlayTargets(state, groupingId, overlayId, [rowRef]));
}
