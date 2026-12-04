import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import './overlays-section.css';
import { OVERLAY_BLENDS, OVERLAY_BLEND_WORDS, overlaySampler, updateOverlay } from '../../../lib/overlays.js';
import { PLACED_LOOK_PALETTES, normalizePlacedLook } from '../../../lib/placedLook.js';
import {
  DEFAULT_TINT, OVERLAY_EFFECT_LIMITS, createTrailStepper, overlayEffectValues,
} from '../../../lib/overlayEffects.js';
import {
  BUILT_IN_OVERLAY_PRESETS, nextPresetName, overlayMatchesPreset, overlayPresetPatch, overlaySpeed, overlaySpeedPatch,
  presetAsPatch, removeOverlayPreset, resetEffectsPatch, saveOverlayPreset, savedOverlayPresets,
} from '../../../lib/overlayPresets.js';
import { OverlayTargetsMenu } from './OverlaySettings.jsx';
import { overlayHistoryStep } from './overlayStore.js';

// Overlay options: everything about one overlay in one box, the same kind of
// box as Layer options (a plain dialog over the side panel, the artwork stays
// in view; changes apply as they are made, Done or Escape closes it). Opened
// by a double-click on an overlay row or by Options... in the Pattern panel.
// Where it sits and how big it is stay on the canvas frame, and its order in
// the list stays a drag.

const PALETTE_NAMES = { ember: 'Ember', tide: 'Tide', moss: 'Moss' };
const PREVIEW_CELLS = 48;

const toHex = rgb => `#${rgb.map(value => Math.round(value).toString(16).padStart(2, '0')).join('')}`;
const fromHex = hex => {
  const match = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
  if (!match) return null;
  const n = parseInt(match[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
const seconds = value => `${Number(value.toFixed(2))} s`;
const percent = value => `${Math.round(value * 100)}%`;
const reducedMotion = () => {
  try { return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true; } catch { return false; }
};

function Row({ label, htmlFor = null, children, value = null }) {
  return (
    <>
      {htmlFor ? <label className="oopt-label" htmlFor={htmlFor}>{label}</label> : <span className="oopt-label">{label}</span>}
      <span className={`oopt-control${value == null ? ' is-wide' : ''}`}>{children}</span>
      {value != null && <span className="oopt-value">{value}</span>}
    </>
  );
}

function Slider({ id, label, min, max, step = 1, value, text, name, onChange }) {
  return (
    <Row label={label} htmlFor={`oopt-${id}`} value={<span data-testid={`overlay-opt-${id}-value`}>{text}</span>}>
      <input id={`oopt-${id}`} type="range" min={min} max={max} step={step} value={value} data-testid={`overlay-opt-${id}`}
             aria-label={`${label} of ${name}`} aria-valuetext={text} onChange={event => onChange(Number(event.target.value))}/>
    </Row>
  );
}

function NameInput({ value, onCommit, inputRef }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = () => {
    const clean = draft.trim();
    if (clean && clean !== value) onCommit(clean); else setDraft(value);
  };
  return <input ref={inputRef} id="oopt-name" className="lopt-input" type="text" value={draft} aria-label="Name" data-testid="overlay-opt-name"
    onChange={event => setDraft(event.target.value)} onBlur={commit}
    onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); } }}/>;
}

// The overlay's picture on a strip of cells across its frame, playing with
// its options (Speed, Trails, Soften, Hue, Tint). Still when motion is reduced.
function OverlayPreview({ overlay }) {
  const canvasRef = useRef(null);
  const latest = useRef(overlay);
  latest.current = overlay;
  const key = JSON.stringify([overlay.picture, overlay.effects || null]);
  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext?.('2d');
    if (!context) return undefined;
    const now = latest.current;
    const { frame } = now.picture;
    const angle = frame.turn * Math.PI / 180;
    const pixels = Array.from({ length: PREVIEW_CELLS }, (_, index) => {
      const u = (index + 0.5) / PREVIEW_CELLS - 0.5;
      return { x: frame.x + u * 2 * frame.halfWidth * Math.cos(angle), y: frame.y + u * 2 * frame.halfWidth * Math.sin(angle) };
    });
    const strips = [{ id: 'preview', pixels }];
    const sampleAt = overlaySampler({ ...now, picture: { ...now.picture, alikeOnSides: false } }, strips);
    const trails = now.effects?.trails > 0 ? createTrailStepper({ trails: now.effects.trails }) : null;
    const draw = t => {
      const samples = trails ? trails.advance(t, sampleAt) : sampleAt(t);
      const width = canvas.width;
      const cell = width / PREVIEW_CELLS;
      context.clearRect(0, 0, width, canvas.height);
      samples.forEach((sample, index) => {
        if (!sample) return;
        const [r, g, b] = sample.rgb.map(channel => Math.max(0, Math.min(255, Math.round(channel))));
        context.fillStyle = `rgb(${r}, ${g}, ${b})`;
        context.fillRect(Math.floor(index * cell) + 1, 2, Math.max(1, Math.ceil(cell) - 2), canvas.height - 4);
      });
    };
    if (reducedMotion()) { draw(0); return undefined; }
    let frameId = 0;
    const start = performance.now();
    let last = -1;
    const tick = time => {
      if (time - last >= 40) { last = time; draw((time - start) / 1000); }
      frameId = requestAnimationFrame(tick);
    };
    frameId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frameId);
  }, [key]);
  return <canvas ref={canvasRef} className="oopt-preview" width={PREVIEW_CELLS * 8} height={28} data-testid="overlay-opt-preview"
                 role="img" aria-label={`${overlay.name}, as it plays`}/>;
}

// The presets: built in, then the owner's own, then Save as preset...
function Presets({ overlay, groupings, update, change }) {
  const [naming, setNaming] = useState(null); // the name being typed, or null
  const [menuFor, setMenuFor] = useState(null);
  const field = useRef(null);
  useEffect(() => { if (naming !== null) { field.current?.focus(); field.current?.select(); } }, [naming !== null]); // eslint-disable-line react-hooks/exhaustive-deps
  const saved = savedOverlayPresets(groupings);
  const apply = preset => update(current => updateOverlay(current, change.groupingId, overlay.id, overlayPresetPatch(overlay, preset)));
  const save = () => {
    const name = (naming || '').trim();
    setNaming(null);
    update(current => saveOverlayPreset(current, overlay, name).state);
  };
  return (
    <div className="oopt-presets" role="group" aria-label="Presets" data-testid="overlay-opt-presets">
      {BUILT_IN_OVERLAY_PRESETS.map(preset => (
        <button key={preset.id} type="button" className="oopt-chip" aria-pressed={overlayMatchesPreset(overlay, preset)}
                title={preset.title} data-testid={`overlay-preset-${preset.id}`} onClick={() => apply(preset)}>{preset.name}</button>
      ))}
      {saved.map(preset => {
        const patch = presetAsPatch(preset);
        return (
          <span key={preset.id} className="oopt-chip-wrap" onContextMenu={event => { event.preventDefault(); setMenuFor(preset.id); }}>
            <button type="button" className="oopt-chip is-saved" aria-pressed={overlayMatchesPreset(overlay, patch)}
                    title={`${preset.name}: your preset`} data-testid={`overlay-preset-${preset.id}`} onClick={() => apply(patch)}>{preset.name}</button>
            <button type="button" className="oopt-chip-remove" data-testid={`overlay-preset-remove-${preset.id}`} aria-label={`Remove the preset ${preset.name}`}
                    title="Remove this preset" data-open={menuFor === preset.id ? 'true' : undefined}
                    onClick={() => { setMenuFor(null); update(current => removeOverlayPreset(current, preset.id)); }}>×</button>
          </span>
        );
      })}
      {naming === null
        ? <button type="button" className="oopt-chip is-quiet" data-testid="overlay-preset-save" onClick={() => setNaming(nextPresetName(groupings))}>Save as preset...</button>
        : (
          <span className="oopt-save">
            <input ref={field} className="lopt-input" type="text" value={naming} aria-label="Name for this preset" data-testid="overlay-preset-name"
                   maxLength={40} onChange={event => setNaming(event.target.value)}
                   onKeyDown={event => {
                     if (event.key === 'Enter') { event.preventDefault(); save(); }
                     if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setNaming(null); }
                   }}/>
            <button type="button" className="btn" data-testid="overlay-preset-save-confirm" onClick={save}>Save</button>
          </span>
        )}
    </div>
  );
}

/**
 * The window. `overlay` is the overlay as the record has it, `groupings` the
 * whole record (its saved presets), `choices` what it can play on,
 * `sideCount` the piece's symmetry sides (0 when none).
 */
export function OverlayOptions({ overlay, grouping, groupings, update, choices = [], sideCount = 0, onClose }) {
  const dialogRef = useRef(null);
  const nameRef = useRef(null);
  const [panelBox, setPanelBox] = useState(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.show();
    nameRef.current?.focus();
    nameRef.current?.select();
    return () => { if (dialog?.open) dialog.close(); };
  }, []);
  // Cover the side panel, as Layer options does; on a phone the shared side-box placement (CSS) is kept.
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    const measure = () => {
      const panel = dialog?.closest?.('[data-testid="layers-panel"]');
      if (!panel || window.matchMedia?.('(max-width: 600px)').matches) { setPanelBox(null); return; }
      const rect = panel.getBoundingClientRect();
      const top = Math.max(0, rect.top);
      const bottom = Math.min(window.innerHeight, rect.bottom);
      if (!(rect.width > 0) || !(bottom - top > 0)) { setPanelBox(null); return; }
      setPanelBox(previous => (previous && previous.left === rect.left && previous.top === top && previous.width === rect.width && previous.height === bottom - top
        ? previous : { left: rect.left, top, width: rect.width, height: bottom - top }));
    };
    measure();
    window.addEventListener('resize', measure);
    const observer = typeof ResizeObserver === 'function' && dialog?.parentElement ? new ResizeObserver(measure) : null;
    if (observer) observer.observe(dialog.parentElement);
    return () => { window.removeEventListener('resize', measure); observer?.disconnect(); };
  }, []);
  const gone = !overlay;
  useEffect(() => { if (gone) onClose(); }, [gone]); // eslint-disable-line react-hooks/exhaustive-deps
  const look = useMemo(() => overlayEffectValues(overlay?.effects), [overlay?.effects]);
  if (gone) return null;

  const groupingId = grouping.id;
  const name = overlay.name;
  const picture = overlay.picture;
  // One write; a slider drag writes many times and is one Undo step.
  const set = (patch, drag = false) => update(current => updateOverlay(current, groupingId, overlay.id, patch),
    drag ? { history: overlayHistoryStep(overlay.id) } : undefined);
  const setPicture = (patch, drag = false) => set({ picture: normalizePlacedLook({ ...picture, ...patch }) }, drag);
  const setEffects = (patch, drag = false) => set({ effects: { ...(overlay.effects || {}), ...patch } }, drag);
  const tint = look.tint || DEFAULT_TINT;
  const L = OVERLAY_EFFECT_LIMITS;
  const speed = overlaySpeed(overlay);
  const sameColours = colours => JSON.stringify(picture.colours) === JSON.stringify(colours);

  return (
    <dialog ref={dialogRef} className="lopt lopt-over-panel oopt" data-placement="side" data-testid="overlay-options-dialog" aria-labelledby="oopt-title"
            style={panelBox ? { position: 'fixed', inset: 'auto', margin: 0, left: panelBox.left, top: panelBox.top, width: panelBox.width, height: panelBox.height, maxHeight: panelBox.height } : undefined}
            onClose={onClose} onCancel={() => { /* Escape closes it; the close event follows. */ }}
            onKeyDown={event => {
              if (event.key !== 'Escape' || event.defaultPrevented) return;
              event.preventDefault();
              event.stopPropagation();
              dialogRef.current?.close();
            }}>
      <div className="lopt-card">
        <h2 id="oopt-title" className="lopt-title">Overlay options</h2>
        <div className="oopt-top">
          <OverlayPreview overlay={overlay}/>
          <Presets overlay={overlay} groupings={groupings} update={update} change={{ groupingId }}/>
        </div>

        <section className="oopt-section" aria-labelledby="oopt-picture">
          <h3 id="oopt-picture" className="oopt-head">Picture</h3>
          <div className="oopt-grid">
            <Row label="Name" htmlFor="oopt-name">
              <NameInput value={name} inputRef={nameRef} onCommit={next => set({ name: next })}/>
            </Row>
            <Row label="Kind">
              <span className="ptn-seg oopt-seg" role="group" aria-label={`Kind of ${name}`}>
                {[['sweep', 'Sweep'], ['rings', 'Rings']].map(([mode, label]) => (
                  <button key={mode} type="button" aria-pressed={picture.mode === mode} data-testid={`overlay-opt-${mode}`}
                          onClick={() => setPicture({ mode })}>{label}</button>
                ))}
              </span>
            </Row>
            <Row label="Colours">
              <span className="oopt-colours">
                {[0, 1].map(index => (
                  <input key={index} type="color" className="oopt-well" value={toHex(picture.colours[index])} data-testid={`overlay-opt-colour-${index}`}
                         aria-label={index === 0 ? `First colour of ${name}` : `Second colour of ${name}`}
                         onChange={event => {
                           const colour = fromHex(event.target.value);
                           if (colour) setPicture({ colours: picture.colours.map((current, at) => (at === index ? colour : [...current])) }, true);
                         }}/>
                ))}
                {Object.entries(PLACED_LOOK_PALETTES).map(([key, colours]) => (
                  <button key={key} type="button" className="oopt-chip" aria-pressed={sameColours(colours)} data-testid={`overlay-opt-palette-${key}`}
                          onClick={() => setPicture({ colours: colours.map(colour => [...colour]) })}>{PALETTE_NAMES[key]}</button>
                ))}
              </span>
            </Row>
            <Slider id="width" label="Band width" name={name} min={5} max={90} value={Math.round(picture.width * 100)} text={percent(picture.width)}
                    onChange={value => setPicture({ width: value / 100 }, true)}/>
            <Slider id="softness" label="Edge softness" name={name} min={0} max={100} value={Math.round(picture.softness * 100)} text={percent(picture.softness)}
                    onChange={value => setPicture({ softness: value / 100 }, true)}/>
            <Slider id="repeat" label="Repeats" name={name} min={1} max={6} value={picture.repeat} text={String(picture.repeat)}
                    onChange={value => setPicture({ repeat: value }, true)}/>
          </div>
        </section>

        <section className="oopt-section" aria-labelledby="oopt-motion">
          <h3 id="oopt-motion" className="oopt-head">Motion</h3>
          <div className="oopt-grid">
            <Slider id="speed" label="Speed" name={name} min={0} max={100} value={Math.round(speed * 100)} text={percent(speed)}
                    onChange={value => set(overlaySpeedPatch(overlay, value / 100), true)}/>
            <Row label="Reverse" htmlFor="oopt-reverse">
              <input id="oopt-reverse" type="checkbox" role="switch" className="oopt-switch" checked={picture.reverse} data-testid="overlay-opt-reverse"
                     onChange={event => setPicture({ reverse: event.target.checked })}/>
            </Row>
            <Slider id="trails" label="Trails" name={name} min={0} max={L.trails[1] * 100} step={5} value={Math.round(look.trails * 100)} text={seconds(look.trails)}
                    onChange={value => setEffects({ trails: value / 100 }, true)}/>
          </div>
        </section>

        <section className="oopt-section" aria-labelledby="oopt-look">
          <h3 id="oopt-look" className="oopt-head">Look</h3>
          <div className="oopt-grid">
            <Slider id="soften" label="Soften" name={name} min={0} max={100} value={Math.round(look.soften * 100)} text={percent(look.soften)}
                    onChange={value => setEffects({ soften: value / 100 }, true)}/>
            <Slider id="hue" label="Hue shift" name={name} min={L.hue[0]} max={L.hue[1]} value={look.hue} text={`${look.hue > 0 ? '+' : ''}${look.hue}°`}
                    onChange={value => setEffects({ hue: value }, true)}/>
            <Row label="Tint" htmlFor="oopt-tint">
              <span className="oopt-colours">
                <input id="oopt-tint" type="checkbox" role="switch" className="oopt-switch" checked={Boolean(look.tint)} data-testid="overlay-opt-tint"
                       onChange={event => setEffects({ tint: event.target.checked ? tint.map(colour => [...colour]) : null })}/>
                {look.tint && [0, 1].map(index => (
                  <input key={index} type="color" className="oopt-well" value={toHex(tint[index])} data-testid={`overlay-opt-tint-${index}`}
                         aria-label={index === 0 ? `Tint for the dark parts of ${name}` : `Tint for the bright parts of ${name}`}
                         title={index === 0 ? 'Dark parts' : 'Bright parts'}
                         onChange={event => {
                           const colour = fromHex(event.target.value);
                           if (colour) setEffects({ tint: tint.map((current, at) => (at === index ? colour : [...current])) }, true);
                         }}/>
                ))}
              </span>
            </Row>
          </div>
        </section>

        <section className="oopt-section" aria-labelledby="oopt-mix">
          <h3 id="oopt-mix" className="oopt-head">Mix</h3>
          <div className="oopt-grid">
            <Slider id="amount" label="Amount" name={name} min={0} max={100} value={Math.round(overlay.amount * 100)} text={percent(overlay.amount)}
                    onChange={value => set({ amount: value / 100 }, true)}/>
            <Row label="Blend">
              <span className="ptn-seg oopt-seg" role="group" aria-label={`How ${name} mixes`}>
                {OVERLAY_BLENDS.map(blend => (
                  <button key={blend} type="button" aria-pressed={overlay.blend === blend} title={OVERLAY_BLEND_WORDS[blend].title}
                          data-testid={`overlay-opt-blend-${blend}`} onClick={() => set({ blend })}>{OVERLAY_BLEND_WORDS[blend].label}</button>
                ))}
              </span>
            </Row>
            <Row label="Plays on">
              <OverlayTargetsMenu overlay={overlay} grouping={grouping} update={update} choices={choices}/>
            </Row>
            {sideCount > 0 && (
              <Row label={sideCount === 2 ? 'Same on both sides' : 'Same on all sides'} htmlFor="oopt-alike">
                <input id="oopt-alike" type="checkbox" role="switch" className="oopt-switch" checked={picture.alikeOnSides} data-testid="overlay-opt-alike"
                       onChange={event => setPicture({ alikeOnSides: event.target.checked })}/>
              </Row>
            )}
          </div>
        </section>

        <div className="lopt-foot oopt-foot">
          <button type="button" className="oopt-quiet" data-testid="overlay-opt-reset" onClick={() => set(resetEffectsPatch(overlay))}>Reset effects</button>
          <button type="button" className="btn primary" data-testid="overlay-opt-done" onClick={() => dialogRef.current?.close()}>Done</button>
        </div>
      </div>
    </dialog>
  );
}
