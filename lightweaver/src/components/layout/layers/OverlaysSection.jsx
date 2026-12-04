import { useEffect, useRef, useState } from 'react';
import './overlays-section.css';
import {
  MAX_OVERLAYS, OVERLAY_BLENDS, OVERLAY_CARD_NOTE, OVERLAY_BLEND_WORDS, OVERLAY_RULE, moveOverlay, overlayOnEverything, overlaysOf,
  removeOverlay, setOverlayHidden, setOverlayTargets, soloOverlay, updateOverlay,
} from '../../../lib/overlays.js';
import { flattenGrouping, layerRef, stripRef, unsortedStripIds } from '../../../lib/groupings.js';
import { placedLookGradient } from '../../../lib/placedSwatches.js';
import { NameField } from './WiringPanel.jsx';
import { overlayHistoryStep, selectOverlay } from './overlayStore.js';

// Overlays: pictures that play over the strip patterns (lib/overlays.js).
// One on everything is listed in the pinned group at the top of the layers;
// one on some layers or strips sits as a child row directly under each of
// them (the same overlay: editing either row edits it). One line per row,
// because the tree needs the height. The order is one list for the whole
// arrangement, top first; the top one wins where it covers.

const Icon = {
  eye: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.500 8S4 3.500 8 3.500 14.500 8 14.500 8 12 12.500 8 12.500 1.500 8 1.500 8z"/><circle cx="8" cy="8" r="2"/></svg>,
  eyeOff: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.500 8S4 3.500 8 3.500c.9 0 1.700.2 2.400.5M14.500 8s-2.500 4.500-6.500 4.500c-.9 0-1.700-.2-2.400-.5M2.500 2.500l11 11"/></svg>,
  up: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 10 4-4 4 4"/></svg>,
  down: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg>,
  remove: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4.500 4.500 7 7m0-7-7 7"/></svg>,
  stack: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.500 14 5.500 8 8.500 2 5.500zM2 8.500l6 3 6-3M2 11l6 3 6-3"/></svg>,
  target: <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.500"/><circle cx="8" cy="8" r="2"/></svg>,
};

const percent = amount => Math.round(amount * 100);

/** What an overlay can sit on, in panel order: every layer (indented), then the strips. */
export function overlayTargetChoices(grouping, strips = []) {
  const names = new Map((strips || []).map(strip => [strip.id, strip.name || strip.id]));
  const layers = flattenGrouping(grouping).filter(row => row.type === 'layer')
    .map(row => ({ ref: layerRef(row.layer.id), name: row.layer.name, depth: row.depth }));
  const placed = flattenGrouping(grouping).filter(row => row.type === 'strip').map(row => row.stripId);
  const stripIds = [...placed, ...unsortedStripIds(grouping, strips || [])].filter(id => names.has(id));
  return [...layers, ...stripIds.map(id => ({ ref: stripRef(id), name: names.get(id), depth: 0, strip: true }))];
}

// "On": a short checklist of what the overlay plays on. Everything, or any
// layers and strips. The keyboard and touch way to do what a drag does.
function OverlayTargetsMenu({ overlay, grouping, update, choices }) {
  const [open, setOpen] = useState(false);
  const box = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const away = event => { if (!box.current?.contains(event.target)) setOpen(false); };
    const key = event => { if (event.key === 'Escape') { event.stopPropagation(); setOpen(false); } };
    document.addEventListener('pointerdown', away, true);
    document.addEventListener('keydown', key, true);
    return () => { document.removeEventListener('pointerdown', away, true); document.removeEventListener('keydown', key, true); };
  }, [open]);
  const targets = overlay.targets || [];
  const everything = overlayOnEverything(overlay);
  const toggle = ref => {
    const next = targets.includes(ref) ? targets.filter(item => item !== ref) : [...targets, ref];
    update(current => setOverlayTargets(current, grouping.id, overlay.id, next));
  };
  return (
    <span className="ovl-on" ref={box}>
      <button type="button" className="ovl-icon" data-testid={`overlay-on-${overlay.id}`} aria-expanded={open} aria-haspopup="true"
              aria-label={`What ${overlay.name} plays on`} title={everything ? 'Plays on everything. Choose layers or strips.' : 'Plays on some layers or strips. Change.'}
              onClick={() => setOpen(value => !value)}>{Icon.target}</button>
      {open && (
        <div className="ovl-on-menu" role="group" aria-label={`${overlay.name} plays on`} data-testid={`overlay-on-menu-${overlay.id}`}>
          <label className="ovl-on-item">
            <input type="checkbox" checked={everything} data-testid="overlay-on-everything"
                   onChange={() => update(current => setOverlayTargets(current, grouping.id, overlay.id, []))}/>
            <span>Everything</span>
          </label>
          {choices.map(choice => (
            <label key={choice.ref} className={`ovl-on-item${choice.strip ? ' is-strip' : ''}`} style={{ '--depth': choice.depth }}>
              <input type="checkbox" checked={targets.includes(choice.ref)} data-testid={`overlay-on-${choice.ref}`} onChange={() => toggle(choice.ref)}/>
              <span>{choice.name}</span>
            </label>
          ))}
        </div>
      )}
    </span>
  );
}

/**
 * One overlay's line. `onRef` names the layer or strip row it sits under in
 * the tree (null in the pinned group); `dragHandlers` lifts it to move it.
 */
export function OverlayRow({
  overlay, grouping, update, selected = false, onOpen, choices = [], dragHandlers = null, onRef = null, depth = 0, as: Tag = 'li',
}) {
  const [renaming, setRenaming] = useState(false);
  const overlays = overlaysOf(grouping);
  const index = overlays.findIndex(item => item.id === overlay.id);
  const change = (state, patch) => updateOverlay(state, grouping.id, overlay.id, patch);
  const write = run => update(run, { history: overlayHistoryStep(overlay.id) });
  const pick = () => selectOverlay(grouping.id, selected ? null : overlay.id);
  const shared = (overlay.targets || []).length;
  const busy = target => target.closest('button, input, select, summary, label, .ovl-on-menu');
  return (
    <Tag className={`ovl-row${selected ? ' is-selected' : ''}${overlay.hidden ? ' is-hidden' : ''}${onRef ? ' is-child' : ''}`}
         data-testid={`overlay-row-${overlay.id}`} data-on={onRef || undefined} data-blend={overlay.blend} aria-selected={selected}
         {...(onRef ? { role: 'treeitem', 'aria-level': depth + 1, style: { '--depth': depth } } : {})}
         onClick={event => { if (!busy(event.target)) pick(); }}
         onPointerDown={event => { if (dragHandlers && !busy(event.target)) dragHandlers.onPointerDown(event); }}
         onPointerMove={dragHandlers?.onPointerMove} onPointerUp={dragHandlers?.onPointerUp} onPointerCancel={dragHandlers?.onPointerCancel}>
      {onRef && <span className="lyr-indent" aria-hidden="true"/>}
      <button type="button" className="ovl-eye" data-testid={`overlay-eye-${overlay.id}`} aria-pressed={!overlay.hidden}
              aria-label={overlay.hidden ? `Show ${overlay.name}` : `Hide ${overlay.name}`}
              title={overlay.hidden ? 'Show. Alt-click shows only this one.' : 'Hide. Alt-click shows only this one.'}
              onClick={event => update(current => (event.altKey
                ? soloOverlay(current, grouping.id, overlay.id)
                : setOverlayHidden(current, grouping.id, overlay.id, !overlay.hidden)))}>
        {overlay.hidden ? Icon.eyeOff : Icon.eye}
      </button>
      <button type="button" className="ovl-thumb" data-testid={`overlay-thumb-${overlay.id}`}
              aria-label={`Picture options for ${overlay.name}`} title="Picture options"
              style={{ background: placedLookGradient(overlay.picture) }}
              onClick={() => { selectOverlay(grouping.id, overlay.id); onOpen?.(overlay.id); }}/>
      {renaming
        ? <span className="ovl-name"><NameField value={overlay.name} label={`New name for ${overlay.name}`}
            onCommit={name => update(current => change(current, { name }))} onDone={() => setRenaming(false)}/></span>
        : <span className="ovl-name" title={`${overlay.name}. Drag onto a layer or strip to move it there. Double-click to rename.`}
                data-testid={`overlay-name-${overlay.id}`} onDoubleClick={() => setRenaming(true)}>{overlay.name}</span>}
      {shared > 1 && <span className="ovl-shared" data-testid={`overlay-shared-${overlay.id}`}
                           title={`On ${shared} layers or strips. Editing it here edits it on all of them.`}>×{shared}</span>}
      <input type="number" className="ovl-amount" min={0} max={100} step={5} value={percent(overlay.amount)}
             data-testid={`overlay-amount-${overlay.id}`} aria-label={`Amount of ${overlay.name}, percent`} title="Amount"
             onChange={event => {
               const value = Number(event.target.value);
               if (Number.isFinite(value)) write(current => change(current, { amount: value / 100 }));
             }}/>
      <select className="ovl-blend" value={overlay.blend} data-testid={`overlay-blend-${overlay.id}`}
              aria-label={`How ${overlay.name} mixes`} title={OVERLAY_BLEND_WORDS[overlay.blend].title}
              onChange={event => update(current => change(current, { blend: event.target.value }))}>
        {OVERLAY_BLENDS.map(blend => <option key={blend} value={blend} title={OVERLAY_BLEND_WORDS[blend].title}>{OVERLAY_BLEND_WORDS[blend].label}</option>)}
      </select>
      <OverlayTargetsMenu overlay={overlay} grouping={grouping} update={update} choices={choices}/>
      <span className="ovl-order">
        <button type="button" className="ovl-icon" data-testid={`overlay-up-${overlay.id}`} disabled={index <= 0}
                aria-label={`Move ${overlay.name} up`} title="Move up (the list is for the whole arrangement)"
                onClick={() => update(current => moveOverlay(current, grouping.id, overlay.id, index - 1))}>{Icon.up}</button>
        <button type="button" className="ovl-icon" data-testid={`overlay-down-${overlay.id}`} disabled={index === overlays.length - 1}
                aria-label={`Move ${overlay.name} down`} title="Move down"
                onClick={() => update(current => moveOverlay(current, grouping.id, overlay.id, index + 1))}>{Icon.down}</button>
      </span>
      <button type="button" className="ovl-icon ovl-remove" data-testid={`overlay-remove-${overlay.id}`}
              aria-label={`Remove ${overlay.name}`} title="Remove"
              onClick={() => {
                if (selected) selectOverlay(null);
                update(current => removeOverlay(current, grouping.id, overlay.id));
              }}>{Icon.remove}</button>
    </Tag>
  );
}

/**
 * The pinned group: overlays on everything. `dragHandlersFor(overlay)` lifts a
 * row; an overlay row dropped back here plays on everything again
 * (`data-overlay-everything`).
 */
export function OverlaysSection({ grouping, update, selectedId = null, onOpen, strips = [], dragHandlersFor = null }) {
  const overlays = overlaysOf(grouping);
  const onEverything = overlays.filter(overlayOnEverything);
  const choices = overlayTargetChoices(grouping, strips);

  if (!onEverything.length) {
    return (
      <div className="ovl ovl-empty" data-testid="overlays-section" data-count={overlays.length} data-everything="0" data-overlay-everything=""
           title={`Overlays play over the strip patterns. ${OVERLAY_RULE}.`}>
        <span className="ovl-k">{Icon.stack}Overlays</span>
        <span className="ovl-hint">{overlays.length ? 'On everything: drag one here' : 'Drop a picture swatch on the artwork'}</span>
        {overlays.length > 0 && <span className="ovl-count">{overlays.length}/{MAX_OVERLAYS}</span>}
      </div>
    );
  }

  return (
    <div className="ovl" data-testid="overlays-section" data-count={overlays.length} data-everything={onEverything.length} data-overlay-everything=""
         role="group" aria-label="Overlays on everything">
      <div className="ovl-head" title={`Overlays on everything. ${OVERLAY_RULE}. Outside an overlay's frame the strip patterns keep playing. ${OVERLAY_CARD_NOTE}`}>
        <span className="ovl-k">{Icon.stack}<span className="ovl-k-full">Overlays on everything</span><span className="ovl-k-short">Overlays</span></span>
        <span className="ovl-rule">{OVERLAY_RULE}</span>
        <span className="ovl-count">{overlays.length}/{MAX_OVERLAYS}</span>
      </div>
      <ul className="ovl-list">
        {onEverything.map(overlay => (
          <OverlayRow key={overlay.id} overlay={overlay} grouping={grouping} update={update} selected={overlay.id === selectedId}
                      onOpen={onOpen} choices={choices} dragHandlers={dragHandlersFor?.(overlay) || null}/>
        ))}
      </ul>
    </div>
  );
}
