import { useRef } from 'react';
import { clampLedCount } from '../../../lib/layoutGeometry.js';
import { LED_COUNT_MAX } from '../../../lib/controlScale.js';
import { usePointerDrag } from './usePointerDrag.js';
import { isCardPlaceholderStrip } from '../../../lib/cardPlaceholderStrip.js';

// What is selected on the artwork, shown inside the Layers panel: the lines
// picked on the canvas (in the order a merged strip would run through them) or
// one artwork layer that has no strip yet. It renders nothing otherwise, so it
// takes no room. The handlers are the layout state's own, the same ones the
// older inspector block calls.

const CLOSE_ICON = <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8"/></svg>;

// The path ids in their new order after `movedId` is dropped before or after `targetId`.
export function reorderSelection(ids, movedId, targetId, mode) {
  if (movedId === targetId || !ids.includes(movedId) || !ids.includes(targetId)) return ids;
  const rest = ids.filter(id => id !== movedId);
  const at = rest.indexOf(targetId) + (mode === 'after' ? 1 : 0);
  return [...rest.slice(0, at), movedId, ...rest.slice(at)];
}

export function SelectionSection({ state }) {
  const {
    pathSel = [], pathSelName = '', selLayer, existingStrip, selStripId, pxPerMm,
    selectPaths, renameLayoutSelection, clearLayoutSelection,
    addSelectedPathsAsStrips, createLayerGroup, addStrip, placeStripOnPath, strips = [],
    editCounts, setEditCounts, getLedCount,
  } = state;
  const listRef = useRef(null);
  const paths = pathSel.length > 0;
  const lone = !paths && Boolean(selLayer && !existingStrip && !selStripId);

  const apply = next => {
    selectPaths(next);
    // Reordering keeps the typed name. Dropping to one path names it after
    // that path (the reducer does that), so only a longer list re-applies it.
    if (next.length > 1 && pathSelName) renameLayoutSelection(pathSelName);
  };

  // Puts a strip on a selected line, then drops that line from the selection.
  const placeOn = (stripId, entry) => {
    const result = placeStripOnPath?.(stripId, entry);
    if (!result?.ok) return;
    const rest = pathSel.filter(p => p.pathId !== entry.pathId);
    // Placing selects the strip; any other lines stay selected for the next one.
    if (rest.length) apply(rest);
  };

  const { drag, handlers, suppressClickRef } = usePointerDrag({
    disabled: !paths,
    getScroller: () => listRef.current,
    resolve: (kind, ids, x, y) => {
      // By position, not by what is under the pointer: the gaps between rows
      // and the row being carried must not make the drop miss.
      const list = listRef.current;
      if (!list) return null;
      const bounds = list.getBoundingClientRect();
      // Over a strip row in the Layers or Wiring list: the line would be put on that strip.
      const under = document.elementFromPoint(x, y);
      const strip = under?.closest?.('[data-wire-row], [data-layer-ref^="strip:"]');
      if (strip && !list.contains(strip)) {
        const stripId = strip.dataset.wireRow || String(strip.dataset.layerRef || '').slice('strip:'.length);
        return stripId ? { stripId } : null;
      }
      if (x < bounds.left - 24 || x > bounds.right + 24 || y < bounds.top - 24 || y > bounds.bottom + 24) return null;
      let best = null;
      for (const row of list.querySelectorAll('[data-sel-id]')) {
        const box = row.getBoundingClientRect();
        const middle = box.top + box.height / 2;
        const distance = Math.abs(y - middle);
        if (!best || distance < best.distance) best = { distance, targetId: row.dataset.selId, mode: y < middle ? 'before' : 'after' };
      }
      return best ? { targetId: best.targetId, mode: best.mode } : null;
    },
    allows: (kind, ids, drop) => {
      if (drop.stripId) return Boolean(placeStripOnPath) && pathSel.some(p => p.pathId === ids[0] && p.svgLength > 0);
      const order = pathSel.map(p => p.pathId);
      const next = reorderSelection(order, ids[0], drop.targetId, drop.mode);
      return next.some((id, index) => id !== order[index]);
    },
    commit: (kind, ids, drop) => {
      if (drop.stripId) {
        const entry = pathSel.find(p => p.pathId === ids[0]);
        if (entry) placeOn(drop.stripId, entry);
        return;
      }
      const order = pathSel.map(p => p.pathId);
      const nextIds = reorderSelection(order, ids[0], drop.targetId, drop.mode);
      const byId = new Map(pathSel.map(p => [p.pathId, p]));
      apply(nextIds.map(id => byId.get(id)));
    },
  });

  if (!paths && !lone) return null;

  const count = pathSel.length;
  const countLabel = count === 1 ? '1 line' : `${count} lines`;
  const placeable = [...strips].sort((a, b) => Number(isCardPlaceholderStrip(b)) - Number(isCardPlaceholderStrip(a)));
  const mark = pathId => {
    if (!drag?.allowed || drag.drop?.targetId !== pathId) return undefined;
    return drag.drop.mode;
  };

  return (
    <div className="sel" data-testid="selection-section" role="group" aria-label="Selection">
      <div className="pnl-bar pnl-bar-plain">
        <span className="pnl-title">Selection</span>
        <span className="pnl-sub" data-testid="selection-count">{paths ? countLabel : selLayer.name}</span>
        <button type="button" className="lyr-icon" data-testid="selection-clear" aria-label="Clear selection" title="Clear selection"
                onClick={() => clearLayoutSelection?.()}>{CLOSE_ICON}</button>
      </div>

      {paths && (
        <>
          <div className="sel-list" ref={listRef} role="list" aria-label="Selected lines. Drag to reorder.">
            {pathSel.map((p, index) => (
              <div key={p.pathId} className={`lyr-row sel-row${drag?.ids?.includes(p.pathId) ? ' is-lifted' : ''}`}
                   role="listitem" data-testid={`selection-row-${index}`} data-sel-id={p.pathId} data-drop={mark(p.pathId)}
                   title="Drag to change the order"
                   {...handlers('sel', [p.pathId], p.name)}>
                <span className="lyr-wire-n sel-n">{index + 1}</span>
                <span className="lyr-name">{p.name}</span>
                {p.svgLength > 0 && pxPerMm > 0 && (
                  <span className="lyr-wire-px sel-len" title="Length of the line">{Math.round(p.svgLength / pxPerMm)} mm</span>
                )}
                <button type="button" className="lyr-icon" data-no-drag data-testid={`selection-drop-${index}`}
                        aria-label={`Remove ${p.name} from the selection`} title="Remove from the selection"
                        onClick={() => {
                          if (suppressClickRef.current) return;
                          apply(pathSel.filter((_, j) => j !== index));
                        }}>{CLOSE_ICON}</button>
              </div>
            ))}
          </div>
          <div className="sel-body">
            <input type="text" className="lyr-name-field sel-name" data-testid="selection-name" aria-label="Name"
                   value={pathSelName} placeholder="Name" onChange={event => renameLayoutSelection(event.target.value)}/>
            <div className="sel-actions">
              <button type="button" className="btn primary" data-testid="selection-one-strip"
                      title="Make one strip that runs through the selected lines in this order"
                      onClick={() => addSelectedPathsAsStrips('merged')}>One strip</button>
              {count >= 2 && <>
                <button type="button" className="btn" data-testid="selection-separate"
                        title="Make one strip per selected line"
                        onClick={() => addSelectedPathsAsStrips('separate')}>Separate strips</button>
                <button type="button" className="btn" data-testid="selection-grouped"
                        title="Make one strip per line and keep them together"
                        onClick={() => addSelectedPathsAsStrips('grouped')}>Strips in a layer</button>
                <button type="button" className="btn" data-testid="selection-group-lines"
                        title="Group the artwork lines without making strips"
                        onClick={() => createLayerGroup()}>Group lines</button>
              </>}
            </div>
            {count === 1 && placeable.length > 0 && (
              <select className="sel-place" data-testid="selection-place-strip" aria-label="Put a strip on this line" value=""
                      title="Move an existing strip onto this line. Its wiring stays as it is."
                      onChange={event => { if (event.target.value) placeOn(event.target.value, pathSel[0]); }}>
                <option value="">Put a strip on this line...</option>
                {placeable.map(strip => (
                  <option key={strip.id} value={strip.id}>{strip.name} ({strip.pixelCount} LEDs)</option>
                ))}
              </select>
            )}
          </div>
        </>
      )}

      {lone && (
        <div className="sel-body sel-make">
          <label className="sel-leds">
            <span>LEDs</span>
            <input type="number" className="lyr-wire-px sel-led-field" min="1" max={LED_COUNT_MAX} inputMode="numeric"
                   data-testid="selection-led-count" aria-label="Layer LED count"
                   value={editCounts?.[selLayer.layerId] ?? getLedCount(selLayer)}
                   onFocus={event => event.target.select()}
                   onChange={event => setEditCounts(current => ({ ...current, [selLayer.layerId]: clampLedCount(event.target.value) }))}/>
          </label>
          <button type="button" className="btn primary" data-testid="selection-make-strip"
                  aria-label={`Create strip from ${selLayer.name}`} onClick={() => addStrip()}>Make strip</button>
        </div>
      )}

      {drag && <div className={`lyr-ghost${drag.allowed ? '' : ' is-blocked'}`} style={{ left: drag.x, top: drag.y }} aria-hidden="true">{drag.label}</div>}
    </div>
  );
}
