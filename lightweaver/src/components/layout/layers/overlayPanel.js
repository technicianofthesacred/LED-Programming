// The Layers panel's overlay moves, kept out of LayersPanel.jsx. An overlay
// row is lifted with the panel's own swatch lift (drag a row, or hold it on a
// touch screen) and set down on a layer or strip row, on another overlay row,
// or back on the pinned Overlays group. Dragging is the only way to reorder.
import { addOverlayTarget, moveOverlay, overlaysOf, overlaysOnRef, setOverlayTargets } from '../../../lib/overlays.js';
import { placedLookGradient } from '../../../lib/placedSwatches.js';

/** What the swatch lift carries for an overlay row. */
export const overlayLiftItem = overlay => ({
  swatchId: `overlay:${overlay.id}`, label: overlay.name, overlayId: overlay.id,
  placed: { gradient: placedLookGradient(overlay.picture) },
});

/** The overlays listed under a layer or strip row (`ref`), in the arrangement's order. */
export const overlayRowsUnder = (grouping, ref) => overlaysOnRef(grouping, ref);

const targetsOf = (state, groupingId, overlayId) => overlaysOf(state?.groupings?.find(item => item.id === groupingId))
  .find(item => item.id === overlayId)?.targets || [];

/**
 * Where a lifted overlay row was set down, as a change to the record, or null
 * for nowhere.
 * - On another overlay row: it takes that row's place in the order, and plays
 *   where that row is listed (the pinned group is everything; under a row it
 *   keeps its targets if it is already there, else that row, or one more with
 *   `add`).
 * - On the pinned group: everything.
 * - On a layer or strip row: that row instead of its targets, or one more with
 *   `add` (Alt or Option held).
 */
export function overlayDropChange({ groupingId, overlayId, rowRef = null, element = null, add = false }) {
  const onRow = element?.closest?.('[data-overlay-id]');
  if (onRow && onRow.dataset.overlayId !== overlayId) {
    const otherId = onRow.dataset.overlayId;
    const on = onRow.dataset.on || null;
    return state => {
      const index = overlaysOf(state?.groupings?.find(item => item.id === groupingId)).findIndex(item => item.id === otherId);
      let next = index < 0 ? state : moveOverlay(state, groupingId, overlayId, index);
      if (!on) return setOverlayTargets(next, groupingId, overlayId, []);
      if (targetsOf(next, groupingId, overlayId).includes(on)) return next;
      return add ? addOverlayTarget(next, groupingId, overlayId, on) : setOverlayTargets(next, groupingId, overlayId, [on]);
    };
  }
  if (onRow) return null;
  if (element?.closest?.('[data-overlay-everything]')) return state => setOverlayTargets(state, groupingId, overlayId, []);
  if (!rowRef) return null;
  return state => (add ? addOverlayTarget(state, groupingId, overlayId, rowRef) : setOverlayTargets(state, groupingId, overlayId, [rowRef]));
}
