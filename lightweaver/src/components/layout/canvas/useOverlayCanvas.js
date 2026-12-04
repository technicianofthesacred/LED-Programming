import { useCallback, useMemo } from 'react';
import { activeGrouping } from '../../../lib/groupings.js';
import { useGroupings } from '../hooks/useGroupings.js';
import { useProject } from '../../../state/ProjectContext.jsx';
import { overlaysOf, updateOverlay } from '../../../lib/overlays.js';
import { overlayHistoryStep, selectedOverlayIn, useSelectedOverlay } from '../layers/overlayStore.js';

// What the Layout canvas needs to draw the open arrangement's overlays: the
// ones showing (top first), the one selected (its frame is shown for dragging
// and sizing), and a writer for that frame. A drag is one Undo step.
export function useOverlayCanvas({ strips, enabled }) {
  const { projectId } = useProject();
  const [groupings, update] = useGroupings(projectId, strips);
  const grouping = activeGrouping(groupings);
  const selection = useSelectedOverlay();
  const all = overlaysOf(grouping);
  const showing = useMemo(() => all.filter(overlay => !overlay.hidden), [all]);
  const selected = selectedOverlayIn(grouping, selection);
  const groupingId = grouping?.id || null;
  const selectedId = selected?.id || null;
  const onFrameChange = useCallback(picture => {
    if (!groupingId || !selectedId) return;
    update(current => updateOverlay(current, groupingId, selectedId, { picture }), { history: overlayHistoryStep(selectedId) });
  }, [update, groupingId, selectedId]);
  const active = Boolean(enabled) && (showing.length > 0 || Boolean(selected));
  return { active, showing, selected, onFrameChange, grouping };
}
