import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import './overlays-section.css';
import {
  OVERLAY_BLENDS, OVERLAY_BLEND_WORDS, overlayOnEverything, setOverlayTargets, updateOverlay,
} from '../../../lib/overlays.js';
import { flattenGrouping, layerRef, parseRef, stripRef, unsortedStripIds } from '../../../lib/groupings.js';
import { overlayHistoryStep } from './overlayStore.js';
import { overlayEffectsSummary } from '../../../lib/overlayEffects.js';

// The selected overlay's quick settings, where the Pattern panel shows what
// is selected: how it mixes, Amount, Options... and Remove. The On checklist
// (OverlayTargetsMenu) lives in Overlay options. The overlay rows in the
// Layers panel carry none of these, so they read like layer rows.

/** What an overlay can sit on, in panel order: every layer (indented), then the strips. */
export function overlayTargetChoices(grouping, strips = []) {
  const names = new Map((strips || []).map(strip => [strip.id, strip.name || strip.id]));
  const layers = flattenGrouping(grouping).filter(row => row.type === 'layer')
    .map(row => ({ ref: layerRef(row.layer.id), name: row.layer.name, depth: row.depth }));
  const placed = flattenGrouping(grouping).filter(row => row.type === 'strip').map(row => row.stripId);
  const stripIds = [...placed, ...unsortedStripIds(grouping, strips || [])].filter(id => names.has(id));
  return [...layers, ...stripIds.map(id => ({ ref: stripRef(id), name: names.get(id), depth: 0, strip: true }))];
}

/** "Everything", one name, "2 layers", "3 strips", or "1 layer, 2 strips". */
export function overlayTargetSummary(overlay, choices = []) {
  const targets = overlay?.targets || [];
  if (!targets.length) return 'Everything';
  if (targets.length === 1) return choices.find(choice => choice.ref === targets[0])?.name || '1 place';
  const layers = targets.filter(ref => parseRef(ref)?.type === 'layer').length;
  const strips = targets.length - layers;
  const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  if (!strips) return count(layers, 'layer');
  if (!layers) return count(strips, 'strip');
  return `${count(layers, 'layer')}, ${count(strips, 'strip')}`;
}

// "On": a checklist of what the overlay plays on. Everything, or any layers
// and strips. The keyboard and touch way to do what a drag does. The list is
// placed against the window, so no panel edge cuts it off.
export function OverlayTargetsMenu({ overlay, grouping, update, choices }) {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState(null);
  const box = useRef(null);
  const button = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const away = event => { if (!box.current?.contains(event.target)) setOpen(false); };
    const key = event => { if (event.key === 'Escape') { event.stopPropagation(); setOpen(false); button.current?.focus(); } };
    document.addEventListener('pointerdown', away, true);
    document.addEventListener('keydown', key, true);
    return () => { document.removeEventListener('pointerdown', away, true); document.removeEventListener('keydown', key, true); };
  }, [open]);
  useLayoutEffect(() => {
    if (!open || !button.current) return;
    const rect = button.current.getBoundingClientRect();
    const right = Math.max(0, window.innerWidth - rect.right);
    // Low on the screen it opens upward; it is at most half the screen high, so one side always fits.
    setPlace(rect.top > window.innerHeight / 2 ? { bottom: window.innerHeight - rect.top + 2, right } : { top: rect.bottom + 2, right });
  }, [open]);
  const targets = overlay.targets || [];
  const everything = overlayOnEverything(overlay);
  const summary = overlayTargetSummary(overlay, choices);
  const toggle = ref => {
    const next = targets.includes(ref) ? targets.filter(item => item !== ref) : [...targets, ref];
    update(current => setOverlayTargets(current, grouping.id, overlay.id, next));
  };
  return (
    <span className="ovl-on" ref={box}>
      <button type="button" ref={button} className="ovl-set-button ovl-on-button" data-testid="overlay-on" aria-expanded={open} aria-haspopup="true"
              aria-label={`${overlay.name} plays on ${summary}. Change.`} title="What it plays on"
              onClick={() => setOpen(value => !value)}>
        <span className="ovl-on-k">On</span><span className="ovl-on-v">{summary}</span>
      </button>
      {open && (
        <div className="ovl-on-menu" role="group" aria-label={`${overlay.name} plays on`} data-testid="overlay-on-menu"
             style={place || { visibility: 'hidden' }}>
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
 * The quick controls, in two lines: how it mixes (and which effects are on),
 * then Amount, Options... and Remove. Everything else is in Overlay options
 * (OverlayOptions.jsx), which `onOpen` opens; `onRemove` removes the overlay.
 */
export function OverlaySettings({ overlay, grouping, update, onOpen, onRemove }) {
  const amount = Math.round(overlay.amount * 100);
  const change = patch => current => updateOverlay(current, grouping.id, overlay.id, patch);
  const summary = overlayEffectsSummary(overlay.effects);
  return (
    <div className="ovl-set" data-testid="placed-status" data-overlay={overlay.id} role="group" aria-label={`${overlay.name} settings`}>
      <div className="ovl-set-line">
        <span className="ptn-seg ovl-set-blend" role="group" aria-label={`How ${overlay.name} mixes`}>
          {OVERLAY_BLENDS.map(blend => (
            <button key={blend} type="button" aria-pressed={overlay.blend === blend} title={OVERLAY_BLEND_WORDS[blend].title}
                    data-testid={`overlay-blend-${blend}`}
                    onClick={() => update(change({ blend }))}>{OVERLAY_BLEND_WORDS[blend].label}</button>
          ))}
        </span>
        <span className="ovl-set-sum" data-testid="overlay-effects-summary" title={summary ? `Effects: ${summary}` : 'No effects. Options... sets them.'}>
          {summary || 'No effects'}
        </span>
      </div>
      <div className="ovl-set-line">
        <label className="ovl-set-amount">
          <span className="ptn-slider-label">Amount</span>
          <input type="range" min={0} max={100} step={1} value={amount} data-testid="overlay-amount"
                 aria-label={`Amount of ${overlay.name}`} aria-valuetext={`${amount}%`}
                 onChange={event => update(change({ amount: Number(event.target.value) / 100 }), { history: overlayHistoryStep(overlay.id) })}/>
          <span className="ptn-slider-value" data-testid="overlay-amount-value">{amount}%</span>
        </label>
        <button type="button" className="ovl-set-button" data-testid="placed-edit" title="All of this overlay's options" onClick={onOpen}>Options...</button>
        <button type="button" className="ovl-set-button" data-testid="placed-off" title="Remove this overlay" onClick={onRemove}>Remove</button>
      </div>
    </div>
  );
}
