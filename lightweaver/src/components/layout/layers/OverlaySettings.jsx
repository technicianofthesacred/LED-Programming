import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import './overlays-section.css';
import {
  OVERLAY_BLENDS, OVERLAY_BLEND_WORDS, overlayOnEverything, setOverlayTargets, updateOverlay,
} from '../../../lib/overlays.js';
import { flattenGrouping, layerRef, parseRef, stripRef, unsortedStripIds } from '../../../lib/groupings.js';
import { overlayHistoryStep } from './overlayStore.js';
import {
  DEFAULT_TINT, OVERLAY_EFFECT_LIMITS, overlayEffectValues, overlayEffectsSummary,
} from '../../../lib/overlayEffects.js';

// The selected overlay's settings, where the Pattern panel shows what is
// selected: Amount, how it mixes, what it plays on, Edit and Remove. The
// overlay rows in the Layers panel carry none of these, so they read like
// layer rows.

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
function OverlayTargetsMenu({ overlay, grouping, update, choices }) {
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
    setPlace({ top: rect.bottom + 2, right: Math.max(0, window.innerWidth - rect.right) });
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
             style={place ? { top: place.top, right: place.right } : { visibility: 'hidden' }}>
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

// The Effects fold remembers whether it is open, for this browser.
const EFFECTS_OPEN_KEY = 'lw_layout_overlay_effects_open';
function readEffectsOpen() {
  try { return window.localStorage.getItem(EFFECTS_OPEN_KEY) === '1'; } catch { return false; }
}
function writeEffectsOpen(value) {
  try { window.localStorage.setItem(EFFECTS_OPEN_KEY, value ? '1' : '0'); } catch { /* Kept in memory for this visit. */ }
}

const toHex = rgb => `#${rgb.map(value => Math.round(value).toString(16).padStart(2, '0')).join('')}`;
const fromHex = hex => {
  const match = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
  if (!match) return null;
  const n = parseInt(match[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
const secondsText = value => `${Number(value.toFixed(2))} s`;

function EffectSlider({ id, label, min, max, step = 1, value, text, name, onChange }) {
  return (
    <label className="ptn-slider ovl-fx-slider">
      <span className="ptn-slider-label">{label}</span>
      <input type="range" min={min} max={max} step={step} value={value} data-testid={`overlay-fx-${id}`}
             aria-label={`${label} of ${name}`} aria-valuetext={text}
             onChange={event => onChange(Number(event.target.value))}/>
      <span className="ptn-slider-value" data-testid={`overlay-fx-${id}-value`}>{text}</span>
    </label>
  );
}

/**
 * Effects: a fold, closed by default, whose closed line names the effects
 * that are on. Speed (Slow), Trails, Soften, Hue and Tint
 * (lib/overlayEffects.js). A slider drag is one Undo step.
 */
function OverlayEffects({ overlay, grouping, update }) {
  const [open, setOpen] = useState(readEffectsOpen);
  const values = overlayEffectValues(overlay.effects);
  const summary = overlayEffectsSummary(overlay.effects);
  const set = patch => update(
    current => updateOverlay(current, grouping.id, overlay.id, { effects: { ...(overlay.effects || {}), ...patch } }),
    { history: overlayHistoryStep(overlay.id) },
  );
  const toggle = () => setOpen(value => { writeEffectsOpen(!value); return !value; });
  const tint = values.tint || DEFAULT_TINT;
  const name = overlay.name;
  const L = OVERLAY_EFFECT_LIMITS;
  return (
    <div className={`ovl-fx${open ? ' is-open' : ''}`} data-testid="overlay-effects" data-open={open ? 'true' : 'false'}>
      <button type="button" className="ovl-fx-head" data-testid="overlay-effects-fold" aria-expanded={open} aria-controls={`ovl-fx-${overlay.id}`}
              title={open ? 'Fold the effects away' : 'Effects: speed, trails, soften, hue and tint'} onClick={toggle}>
        <span className="ovl-fx-chevron" aria-hidden="true">{open ? '▾' : '▸'}</span>
        <span className="ovl-fx-k">Effects</span>
        {summary && <span className="ovl-fx-sum" data-testid="overlay-effects-summary">{summary}</span>}
      </button>
      {open && (
        <div className="ovl-fx-body" id={`ovl-fx-${overlay.id}`} role="group" aria-label={`Effects on ${name}`}>
          <EffectSlider id="speed" label="Speed" name={name} min={Math.round(L.slow[0] * 100)} max={100}
                        value={Math.round(values.slow * 100)} text={`${Math.round(values.slow * 100)}%`}
                        onChange={value => set({ slow: value / 100 })}/>
          <EffectSlider id="trails" label="Trails" name={name} min={0} max={L.trails[1] * 100} step={5}
                        value={Math.round(values.trails * 100)} text={secondsText(values.trails)}
                        onChange={value => set({ trails: value / 100 })}/>
          <EffectSlider id="soften" label="Soften" name={name} min={0} max={100}
                        value={Math.round(values.soften * 100)} text={`${Math.round(values.soften * 100)}%`}
                        onChange={value => set({ soften: value / 100 })}/>
          <EffectSlider id="hue" label="Hue" name={name} min={L.hue[0]} max={L.hue[1]}
                        value={values.hue} text={`${values.hue > 0 ? '+' : ''}${values.hue}°`}
                        onChange={value => set({ hue: value })}/>
          <div className="ovl-fx-tint">
            <label className="ovl-fx-check">
              <input type="checkbox" checked={Boolean(values.tint)} data-testid="overlay-fx-tint"
                     onChange={event => set({ tint: event.target.checked ? tint.map(colour => [...colour]) : null })}/>
              <span>Tint</span>
            </label>
            {values.tint && [0, 1].map(index => (
              <input key={index} type="color" className="ovl-fx-well" value={toHex(tint[index])} data-testid={`overlay-fx-tint-${index}`}
                     aria-label={index === 0 ? `Tint colour for the dark parts of ${name}` : `Tint colour for the bright parts of ${name}`}
                     title={index === 0 ? 'Dark parts' : 'Bright parts'}
                     onChange={event => {
                       const colour = fromHex(event.target.value);
                       if (colour) set({ tint: tint.map((current, at) => (at === index ? colour : [...current])) });
                     }}/>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Two lines: how it mixes and what it plays on, then Amount, Edit and Remove.
 * Under them, the Effects fold.
 * `onOpen` opens the picture options; `onRemove` removes the overlay.
 */
export function OverlaySettings({ overlay, grouping, update, choices = [], onOpen, onRemove }) {
  const amount = Math.round(overlay.amount * 100);
  const change = patch => current => updateOverlay(current, grouping.id, overlay.id, patch);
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
        <OverlayTargetsMenu overlay={overlay} grouping={grouping} update={update} choices={choices}/>
      </div>
      <div className="ovl-set-line">
        <label className="ovl-set-amount">
          <span className="ptn-slider-label">Amount</span>
          <input type="range" min={0} max={100} step={1} value={amount} data-testid="overlay-amount"
                 aria-label={`Amount of ${overlay.name}`} aria-valuetext={`${amount}%`}
                 onChange={event => update(change({ amount: Number(event.target.value) / 100 }), { history: overlayHistoryStep(overlay.id) })}/>
          <span className="ptn-slider-value" data-testid="overlay-amount-value">{amount}%</span>
        </label>
        <button type="button" className="ovl-set-button" data-testid="placed-edit" title="Picture options" onClick={onOpen}>Edit</button>
        <button type="button" className="ovl-set-button" data-testid="placed-off" title="Remove this overlay" onClick={onRemove}>Remove</button>
      </div>
      <OverlayEffects overlay={overlay} grouping={grouping} update={update}/>
    </div>
  );
}
