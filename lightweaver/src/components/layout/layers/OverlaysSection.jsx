import { useState } from 'react';
import './overlays-section.css';
import {
  MAX_OVERLAYS, OVERLAY_BLENDS, OVERLAY_CARD_NOTE, OVERLAY_BLEND_WORDS, OVERLAY_RULE, moveOverlay, overlaysOf, removeOverlay, setOverlayHidden, soloOverlay, updateOverlay,
} from '../../../lib/overlays.js';
import { placedLookGradient } from '../../../lib/placedSwatches.js';
import { NameField } from './WiringPanel.jsx';
import { overlayHistoryStep, selectOverlay } from './overlayStore.js';

// The Overlays group at the top of an arrangement's layers: pictures that play
// over the strip patterns (lib/overlays.js). Listed top first; the top one
// wins where it covers. One line per overlay, and one slim line when there
// are none, because the tree below needs the height.

const Icon = {
  eye: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.500 8S4 3.500 8 3.500 14.500 8 14.500 8 12 12.500 8 12.500 1.500 8 1.500 8z"/><circle cx="8" cy="8" r="2"/></svg>,
  eyeOff: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.500 8S4 3.500 8 3.500c.9 0 1.700.2 2.400.5M14.500 8s-2.500 4.500-6.500 4.500c-.9 0-1.700-.2-2.400-.5M2.500 2.500l11 11"/></svg>,
  up: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 10 4-4 4 4"/></svg>,
  down: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg>,
  remove: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4.500 4.500 7 7m0-7-7 7"/></svg>,
  stack: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.500 14 5.500 8 8.500 2 5.500zM2 8.500l6 3 6-3M2 11l6 3 6-3"/></svg>,
};

const percent = amount => Math.round(amount * 100);

export function OverlaysSection({ grouping, update, selectedId = null, onOpen }) {
  const overlays = overlaysOf(grouping);
  const [renaming, setRenaming] = useState(null);
  const change = (state, overlayId, patch) => updateOverlay(state, grouping.id, overlayId, patch);
  const write = (run, overlayId = null) => update(run, overlayId ? { history: overlayHistoryStep(overlayId) } : undefined);
  const pick = overlayId => selectOverlay(grouping.id, overlayId === selectedId ? null : overlayId);

  if (!overlays.length) {
    return (
      <div className="ovl ovl-empty" data-testid="overlays-section" data-count="0" title={`Overlays play over the strip patterns. ${OVERLAY_RULE}.`}>
        <span className="ovl-k">{Icon.stack}Overlays</span>
        <span className="ovl-hint">Drop a picture swatch on the artwork</span>
      </div>
    );
  }

  return (
    <div className="ovl" data-testid="overlays-section" data-count={overlays.length} role="group" aria-label="Overlays">
      <div className="ovl-head" title={`${OVERLAY_RULE}. Outside an overlay's frame the strip patterns keep playing. ${OVERLAY_CARD_NOTE}`}>
        <span className="ovl-k">{Icon.stack}Overlays</span>
        <span className="ovl-rule">{OVERLAY_RULE}</span>
        <span className="ovl-count">{overlays.length}/{MAX_OVERLAYS}</span>
      </div>
      <ul className="ovl-list">
        {overlays.map((overlay, index) => {
          const on = overlay.id === selectedId;
          return (
            <li key={overlay.id} className={`ovl-row${on ? ' is-selected' : ''}${overlay.hidden ? ' is-hidden' : ''}`}
                data-testid={`overlay-row-${overlay.id}`} data-blend={overlay.blend} aria-selected={on}
                onClick={event => { if (!event.target.closest('button, input, select')) pick(overlay.id); }}>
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
              {renaming === overlay.id
                ? <span className="ovl-name"><NameField value={overlay.name} label={`New name for ${overlay.name}`}
                    onCommit={name => update(current => change(current, overlay.id, { name }))} onDone={() => setRenaming(null)}/></span>
                : <span className="ovl-name" title={`${overlay.name}. Double-click to rename.`} data-testid={`overlay-name-${overlay.id}`}
                        onDoubleClick={() => setRenaming(overlay.id)}>{overlay.name}</span>}
              <input type="number" className="ovl-amount" min={0} max={100} step={5} value={percent(overlay.amount)}
                     data-testid={`overlay-amount-${overlay.id}`} aria-label={`Amount of ${overlay.name}, percent`} title="Amount"
                     onChange={event => {
                       const value = Number(event.target.value);
                       if (Number.isFinite(value)) write(current => change(current, overlay.id, { amount: value / 100 }), overlay.id);
                     }}/>
              <select className="ovl-blend" value={overlay.blend} data-testid={`overlay-blend-${overlay.id}`}
                      aria-label={`How ${overlay.name} mixes`} title={OVERLAY_BLEND_WORDS[overlay.blend].title}
                      onChange={event => update(current => change(current, overlay.id, { blend: event.target.value }))}>
                {OVERLAY_BLENDS.map(blend => <option key={blend} value={blend} title={OVERLAY_BLEND_WORDS[blend].title}>{OVERLAY_BLEND_WORDS[blend].label}</option>)}
              </select>
              <span className="ovl-order">
                <button type="button" className="ovl-icon" data-testid={`overlay-up-${overlay.id}`} disabled={index === 0}
                        aria-label={`Move ${overlay.name} up`} title="Move up"
                        onClick={() => update(current => moveOverlay(current, grouping.id, overlay.id, index - 1))}>{Icon.up}</button>
                <button type="button" className="ovl-icon" data-testid={`overlay-down-${overlay.id}`} disabled={index === overlays.length - 1}
                        aria-label={`Move ${overlay.name} down`} title="Move down"
                        onClick={() => update(current => moveOverlay(current, grouping.id, overlay.id, index + 1))}>{Icon.down}</button>
              </span>
              <button type="button" className="ovl-icon ovl-remove" data-testid={`overlay-remove-${overlay.id}`}
                      aria-label={`Remove ${overlay.name}`} title="Remove"
                      onClick={() => {
                        if (on) selectOverlay(null);
                        update(current => removeOverlay(current, grouping.id, overlay.id));
                      }}>{Icon.remove}</button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
