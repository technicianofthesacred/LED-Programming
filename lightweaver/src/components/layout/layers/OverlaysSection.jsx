import { useState } from 'react';
import './overlays-section.css';
import {
  MAX_OVERLAYS, OVERLAY_CARD_NOTE, OVERLAY_RULE, overlayOnEverything, overlaysOf, removeOverlay, setOverlayHidden, soloOverlay, updateOverlay,
} from '../../../lib/overlays.js';
import { placedLookGradient } from '../../../lib/placedSwatches.js';
import { NameField } from './WiringPanel.jsx';
import { selectOverlay } from './overlayStore.js';

export { overlayTargetChoices } from './OverlaySettings.jsx';

// Overlays: pictures that play over the strip patterns (lib/overlays.js).
// One on everything is listed in the pinned group at the top of the layers;
// one on some layers or strips is listed as the first child of each of them
// (the same overlay: selecting either row selects it). A row reads like a
// layer row, in the layer row's own columns: eye, a stacked-layers mark where
// a layer shows its GPIO, the name, the amount where a layer shows its LED
// count, and the picture where a layer shows its pattern. Its settings are in
// the Pattern panel while it is selected (OverlaySettings.jsx). Drag a row to
// reorder it or to move it onto a layer or strip.

const Icon = {
  eye: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.500 8S4 3.500 8 3.500 14.500 8 14.500 8 12 12.500 8 12.500 1.500 8 1.500 8z"/><circle cx="8" cy="8" r="2"/></svg>,
  eyeOff: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.500 8S4 3.500 8 3.500c.9 0 1.700.2 2.400.5M14.500 8s-2.500 4.500-6.500 4.500c-.9 0-1.700-.2-2.400-.5M2.500 2.500l11 11"/></svg>,
  stack: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.500 14 5.500 8 8.500 2 5.500zM2 8.500l6 3 6-3M2 11l6 3 6-3"/></svg>,
  link: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6.500 9.500 9.500 6.500M7 4.500l1-1a2.800 2.800 0 0 1 4 4l-1 1M9 11.500l-1 1a2.800 2.800 0 0 1-4-4l1-1"/></svg>,
};

/**
 * One overlay's row. `onRef` names the layer or strip it is listed under
 * (null in the pinned group); `names` maps refs to names, for the "Also on"
 * mark; `onSelect` clears the layer selection; `dragHandlers` lifts it.
 */
export function OverlayRow({
  overlay, grouping, update, selected = false, onOpen, onSelect = null, dragHandlers = null, onRef = null, depth = 0, names = null,
}) {
  const [renaming, setRenaming] = useState(false);
  const amount = Math.round(overlay.amount * 100);
  const others = onRef ? (overlay.targets || []).filter(ref => ref !== onRef) : [];
  const pick = () => { onSelect?.(); selectOverlay(grouping.id, overlay.id); };
  const open = () => { pick(); onOpen?.(overlay.id); };
  const remove = () => {
    if (selected) selectOverlay(null);
    update(current => removeOverlay(current, grouping.id, overlay.id));
  };
  const busy = target => target.closest('button, input, select, label');
  return (
    <div className={`lyr-row ovl-row${selected ? ' is-selected' : ''}${overlay.hidden ? ' is-hidden' : ''}`}
         role="treeitem" aria-level={depth + 1} aria-selected={selected} tabIndex={0}
         data-testid={`overlay-row-${overlay.id}`} data-overlay-id={overlay.id} data-on={onRef || undefined} data-blend={overlay.blend}
         style={{ '--depth': depth }}
         title={`${overlay.name}: an overlay${onRef ? '' : ' on everything'}. Drag to reorder it, or onto a layer or strip to play there.`}
         onClick={event => { if (!busy(event.target)) pick(); }}
         onDoubleClick={event => { if (!busy(event.target) && !event.target.closest('.lyr-name')) open(); }}
         onKeyDown={event => {
           if (event.target !== event.currentTarget) return;
           const run = { F2: () => setRenaming(true), Enter: open, ' ': pick, Delete: remove, Backspace: remove }[event.key];
           if (!run) return;
           // The row's own keys: nothing behind the panel acts on them too.
           event.preventDefault();
           event.stopPropagation();
           run();
         }}
         onPointerDown={event => { if (dragHandlers && !busy(event.target) && !renaming) dragHandlers.onPointerDown(event); }}
         onPointerMove={dragHandlers?.onPointerMove} onPointerUp={dragHandlers?.onPointerUp} onPointerCancel={dragHandlers?.onPointerCancel}>
      <span className="lyr-colorbar" aria-hidden="true"/>
      <button type="button" className="lyr-eye" data-testid={`overlay-eye-${overlay.id}`} aria-pressed={!overlay.hidden}
              aria-label={overlay.hidden ? `Show ${overlay.name}` : `Hide ${overlay.name}`}
              title={overlay.hidden ? 'Show. Alt-click shows only this one.' : 'Hide. Alt-click shows only this one.'}
              onClick={event => update(current => (event.altKey
                ? soloOverlay(current, grouping.id, overlay.id)
                : setOverlayHidden(current, grouping.id, overlay.id, !overlay.hidden)))}>
        {overlay.hidden ? Icon.eyeOff : Icon.eye}
      </button>
      <span className="lyr-lock ovl-lock-gap" aria-hidden="true"/>
      <span className="lyr-tab ovl-tab" title="Overlay" aria-hidden="true">{Icon.stack}</span>
      <span className="lyr-indent" aria-hidden="true"/>
      <span className="lyr-arrow-gap" aria-hidden="true"/>
      {renaming
        ? <NameField value={overlay.name} label={`New name for ${overlay.name}`}
                     onCommit={name => update(current => updateOverlay(current, grouping.id, overlay.id, { name }))} onDone={() => setRenaming(false)}/>
        : <span className="lyr-name" data-testid={`overlay-name-${overlay.id}`}
                onDoubleClick={event => { event.stopPropagation(); setRenaming(true); }}>{overlay.name}</span>}
      {others.length > 0 && (
        <span className="lyr-mark ovl-shared" data-testid={`overlay-shared-${overlay.id}`} role="img"
              aria-label={`Also on ${others.map(ref => names?.get(ref) || ref).join(', ')}`}
              title={`Also on ${others.map(ref => names?.get(ref) || ref).join(', ')}`}>{Icon.link}</span>
      )}
      <span className={`lyr-pixels${selected ? ' is-selected' : ''}`} data-testid={`overlay-amount-${overlay.id}`} title="Amount">{amount}%</span>
      <span className="lyr-fx is-own" data-testid={`overlay-thumb-${overlay.id}`} title="Picture. Double-click for its options."
            style={{ background: placedLookGradient(overlay.picture, overlay.effects) }}
            onDoubleClick={event => { event.stopPropagation(); open(); }}/>
      <span className={`lyr-target${selected ? ' is-on' : ''}`} title="Select" aria-hidden="true"
            onClick={event => { event.stopPropagation(); pick(); }}><i/></span>
    </div>
  );
}

/**
 * The pinned group: overlays on everything, at the root of the layers. An
 * overlay row dropped here plays on everything again (`data-overlay-everything`).
 * `rowProps(overlay)` gives each row what LayersPanel passes (selection,
 * drag, names).
 */
export function OverlaysSection({ grouping, rowProps = () => ({}) }) {
  const overlays = overlaysOf(grouping);
  const onEverything = overlays.filter(overlayOnEverything);
  const head = (
    <div className={onEverything.length ? 'ovl-head' : 'ovl-empty'}
         title={`Overlays play over the strip patterns. ${OVERLAY_RULE}. Outside an overlay's frame the strip patterns keep playing. ${OVERLAY_CARD_NOTE}`}>
      <span className="ovl-k">{Icon.stack}Overlays</span>
      <span className="ovl-hint">
        {onEverything.length ? '' : overlays.length ? 'On everything: drag one here' : 'Drop a picture swatch on the artwork'}
      </span>
      {overlays.length > 0 && <span className="ovl-count">{overlays.length}/{MAX_OVERLAYS}</span>}
    </div>
  );
  return (
    <div className="ovl" data-testid="overlays-section" data-count={overlays.length} data-everything={onEverything.length} data-overlay-everything="">
      {head}
      {onEverything.length > 0 && (
        <div className="ovl-list" role="tree" aria-label="Overlays on everything">
          {onEverything.map(overlay => <OverlayRow key={overlay.id} overlay={overlay} grouping={grouping} {...rowProps(overlay)}/>)}
        </div>
      )}
    </div>
  );
}
