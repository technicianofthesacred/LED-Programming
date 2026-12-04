import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  customSwatches, duplicateLayer, duplicateSwatch, swatchOf, swatchUsage, updateSwatch, findLayer, mirrorChoices, renameLayer, setLayerLook, setLayerLookOn,
  setLayerMirror, setLayerMirrorFlip, stripIdsIn, isKaleidoscope, kaleidoscopeReflects, kaleidoscopeSidesOf, KALEIDOSCOPE_SIDES, setKaleidoscope, parentOf,
} from '../../../lib/groupings.js';
import { REAL_PATTERNS, REAL_PATTERN_BY_ID } from '../../../v3/v3-data.js';
import { LookSliders } from './PatternPanel.jsx';
import { schematicStripColor } from '../shared/gpioColors.js';

// Layer Options, laid out like Illustrator's dialog: a box over the side panel (the artwork
// stays in view, clickable and undimmed), labels on the left and controls on the right. Changes apply as you make them, so there
// is no Cancel and OK pair, just Done. Escape closes it too. A pattern is a
// global swatch: this dialog picks which one, and "Edit swatch..." opens Swatch
// options, where its speed, brightness and hue are set for everything using it.

const Icon = {
  options: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.500 4.500h6m3 0h2M2.500 11.500h2m3 0h6M9 3v3M6 10v3"/></svg>,
};
export const OptionsIcon = Icon.options;

function TextField({ id, value, label, onCommit }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = () => {
    const clean = draft.trim();
    if (clean && clean !== value) onCommit(clean); else setDraft(value);
  };
  return <input id={id} className="lopt-input" type="text" value={draft} aria-label={label}
    onChange={event => setDraft(event.target.value)} onBlur={commit}
    onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); } }}/>;
}

// LEDs per meter: the standard reel densities, plus the current value when it is
// not one of them. `mixed` shows a disabled "Mixed" entry while the strips differ.
export function DensitySelect({ id, testId, label, actions, value, mixed = false, disabled, onChange }) {
  const standard = actions.densityChoices || [];
  const current = Number(value);
  const choices = !mixed && Number.isFinite(current) && current > 0 && !standard.includes(current)
    ? [...standard, current].sort((a, b) => a - b)
    : standard;
  return (
    <select id={id} className="lopt-input" data-testid={testId} aria-label={label} disabled={disabled}
            value={mixed ? 'mixed' : String(current)} onChange={event => onChange(Number(event.target.value))}>
      {mixed && <option value="mixed" disabled>Mixed</option>}
      {choices.map(choice => <option key={choice} value={String(choice)}>{`${choice} per meter`}</option>)}
    </select>
  );
}

// The pin choices, the chip beside them, and the one select that sets the pin
// for every strip it is given.
function ColorField({ stripIds, stripById, pinOf, gpioColors, actions, disabled, onError, onApplied }) {
  const first = stripIds[0];
  const choices = first == null ? [] : actions.gpioChoicesForStrip?.(first) || [];
  const pins = new Set(stripIds.map(id => pinOf.get(id)));
  const mixed = pins.size > 1;
  const shared = !mixed && stripIds.length ? pinOf.get(first) : undefined;
  const value = !stripIds.length ? 'none' : mixed ? 'mixed' : shared == null ? '' : String(shared);
  const known = new Set(choices.map(choice => String(choice.pin)));
  const stripForChip = stripById.get(first);
  const chip = stripForChip && !mixed && shared != null ? schematicStripColor(stripForChip, gpioColors) : 'var(--border)';
  const apply = event => {
    const pin = Number(event.target.value);
    if (!Number.isFinite(pin)) return;
    let firstError = '';
    for (const id of stripIds) {
      const message = actions.assignStripGpio?.(id, pin);
      if (message && !firstError) firstError = message;
    }
    onError(firstError);
    onApplied();
  };
  return (
    <span className="lopt-color">
      <span className="lopt-chip" style={{ background: chip }} aria-hidden="true"/>
      <select id="lopt-gpio" className="lopt-input" data-testid="lopt-gpio" aria-label="Color (GPIO)" value={value} disabled={disabled} onChange={apply}>
        {!stripIds.length && <option value="none" disabled>No strips</option>}
        {mixed && <option value="mixed" disabled>Mixed</option>}
        {stripIds.length > 0 && !mixed && shared == null && <option value="" disabled>No output yet</option>}
        {shared != null && !known.has(String(shared)) && <option value={String(shared)}>{`GPIO ${shared}`}</option>}
        {choices.map(choice => (
          <option key={choice.pin} value={String(choice.pin)} disabled={Boolean(choice.reason)}>
            {`GPIO ${choice.pin}${choice.reason ? ` (${choice.reason})` : choice.note ? ` ${choice.note}` : ''}`}
          </option>
        ))}
      </select>
    </span>
  );
}

// Only the settings that differ from the defaults, as one quiet line. Empty when all are default.
function settingsLine(look) {
  if (!look) return '';
  const parts = [];
  if (Math.abs(look.speed - 1) > 0.005) parts.push(`speed ${+look.speed.toFixed(2)}x`);
  if (Math.abs(look.brightness - 1) > 0.005) parts.push(`brightness ${Math.round(look.brightness * 100)}%`);
  if (look.hueShift) parts.push(`hue ${look.hueShift}`);
  const line = parts.join(', ');
  return line ? line[0].toUpperCase() + line.slice(1) : '';
}

// The pattern choices: every built-in pattern, then the custom swatches by name.
function PatternOptions({ groupings }) {
  return (
    <>
      {REAL_PATTERNS.map(pattern => <option key={pattern.id} value={pattern.id}>{pattern.label}</option>)}
      {customSwatches(groupings).map(swatch => <option key={swatch.id} value={swatch.id}>{swatch.name}</option>)}
    </>
  );
}

// The gradient and its adjustments, right in this box. A swatch is global: a
// change here changes every layer and strip that uses it. "Make it its own"
// gives this one a copy first, so only it changes.
function SwatchEditor({ look, groupings, update, disabled, onOwn }) {
  const copyNameRef = useRef(null);
  const focusCopyName = useRef(false);
  // Typed text is kept here so a space at the end survives until the next letter.
  const [draft, setDraft] = useState('');
  const shownId = look?.swatchId || '';
  useEffect(() => { setDraft(swatchOf(groupings, shownId)?.name || ''); }, [shownId]); // eslint-disable-line react-hooks/exhaustive-deps
  // A fresh copy asks for its name straight away, selected and ready to type over.
  useEffect(() => {
    if (!focusCopyName.current || !copyNameRef.current || !copyNameRef.current.value) return;
    focusCopyName.current = false;
    copyNameRef.current.focus();
    copyNameRef.current.select();
  });
  if (!look) return <span className="lopt-swatch-settings" data-testid="lopt-swatch-settings">Choose a pattern to adjust it.</span>;
  const swatch = swatchOf(groupings, look.swatchId);
  const pattern = swatch ? REAL_PATTERN_BY_ID.get(swatch.patternId) : null;
  if (!swatch || !pattern) return null;
  const usage = swatchUsage(groupings, swatch.id);
  const places = usage.layers + usage.strips;
  const duration = Math.min(40, Math.max(0.6, 8 / Math.max(0.05, swatch.speed)));
  const swatchLabel = swatch.custom ? swatch.name : pattern.label;
  const own = () => update(current => {
    const taken = new Set(Object.values(current.swatches || {}).map(entry => entry.name).filter(Boolean));
    const base = swatch.custom ? swatch.name : pattern.label;
    let name = `${base} copy`;
    for (let n = 2; taken.has(name); n += 1) name = `${base} copy ${n}`;
    const made = duplicateSwatch(current, swatch.id, name);
    if (!made.swatchId) return current;
    focusCopyName.current = true;
    return onOwn(made.state, made.swatchId);
  });
  return (
    <div className="lopt-swatch-editor" data-testid="lopt-swatch-editor">
      <div className="ptn-preview lopt-preview" data-testid="lopt-swatch-preview">
        <div className="ptn-preview-fill" aria-hidden="true" style={{
          background: `linear-gradient(90deg, ${[...pattern.pal, ...pattern.pal].join(', ')})`,
          animationDuration: `${duration}s`,
          filter: `hue-rotate(${Math.round(swatch.hueShift * 360 / 256)}deg) brightness(${swatch.brightness})`,
        }}/>
        <span className="ptn-preview-name">{swatch.custom ? swatch.name : pattern.label}</span>
      </div>
      <div className="lopt-sliders">
        <LookSliders prefix="lopt" look={swatch} testIds={false} disabled={disabled}
                     onChange={change => update(current => updateSwatch(current, swatch.id, change))}/>
      </div>
      {swatch.custom && (
        <input ref={copyNameRef} className="lopt-input" type="text" value={draft} aria-label="Name of this copy" data-testid="lopt-swatch-name"
               disabled={disabled}
               onChange={event => { const name = event.target.value; setDraft(name); if (name.trim()) update(current => updateSwatch(current, swatch.id, { name })); }}
               onBlur={() => { if (!draft.trim()) setDraft(swatch.name); }}/>
      )}
      <div className="lopt-swatch-choice" role="group" aria-label="What a change here affects">
<button type="button" className="btn" data-testid="lopt-swatch-original" aria-pressed={!swatch.custom} disabled={disabled}
                title={`Changes ${pattern.label} everywhere it is used in this project.`}
                onClick={() => { if (swatch.custom) update(current => onOwn(current, swatch.patternId)); }}>Edit original</button>
        <button type="button" className="btn" data-testid="lopt-swatch-own" aria-pressed={swatch.custom} disabled={disabled} onClick={own}
                title="Makes a copy you can name. Only this one changes.">Make a copy</button>
      </div>
      <p className="lopt-help" data-testid="lopt-swatch-shared">
        {places <= 1 ? `Only this uses ${swatchLabel}.` : `Changes all ${places} places that use ${swatchLabel} in this project.`}
      </p>
    </div>
  );
}

export function LayerOptions({
  groupings, resolved, onEditSwatch,
  target, onClose, grouping, groupingId, update, stripById, pinOf, gpioColors, hidden, setHidden, actionsRef, renameStrip,
  layerPath, onDuplicated, wiringLocked = false, mirrorFlipIn = null,
}) {
  const dialogRef = useRef(null);
  const [error, setError] = useState('');
  // Where the side panel is, so the box can cover exactly that and nothing of the artwork.
  const [panelBox, setPanelBox] = useState(null);
  // The card actions read the project as it is now. After one runs, ask for a
  // fresh read now and again next frame, since the project state lands later.
  const [, setTick] = useState(0);
  const refresh = () => {
    setTick(count => count + 1);
    window.requestAnimationFrame(() => setTick(count => count + 1));
  };
  const actions = actionsRef?.current || {};
  // Layers only: a strip's settings are in the Advanced fold (StripAdvanced.jsx).
  const layer = findLayer(grouping, target.id);
  const gone = !layer;

  // Open once, on mount, as a plain (not modal) dialog: a modal would make the artwork inert
  // and put its backdrop over it. So Escape is handled on the box, and show() moves focus in.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.show();
    return () => { if (dialog?.open) dialog.close(); };
  }, []);
  // Cover the Layers panel: measure it when the box opens and whenever the window changes.
  // On a phone the shared side-box placement (CSS) is kept.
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
  // The thing being edited was deleted from somewhere else: nothing to show.
  useEffect(() => { if (gone) onClose(); }, [gone]); // eslint-disable-line react-hooks/exhaustive-deps
  if (gone) return null;

  const ids = stripIdsIn(layer);
  const allHidden = ids.length > 0 && ids.every(id => hidden?.[id]);
  const toggleShow = visible => setHidden(current => { const next = { ...current }; for (const id of ids) next[id] = !visible; return next; });
  const title = 'Layer options';
  const mirrors = Boolean(layer.mirrorOf);
  const look = findLayer(resolved, layer.id)?.look || null;
  const kaleidoscope = isKaleidoscope(layer);
  const kalParent = parentOf(grouping, layer.id);
  const groupIn = kalParent && isKaleidoscope(kalParent) ? kalParent : null;

  const setPattern = swatchId => update(current => setLayerLook(current, groupingId, layer.id, swatchId || null));
  const duplicate = () => {
    update(current => {
      const made = duplicateLayer(current, groupingId, layer.id);
      if (made.layerId) onDuplicated?.(made.layerId);
      return made.state;
    });
    onClose();
  };

  return (
    <dialog ref={dialogRef} className="lopt lopt-over-panel" data-placement="side" data-testid="layer-options-dialog" aria-labelledby="lopt-title"
            style={panelBox ? { position: 'fixed', inset: 'auto', margin: 0, left: panelBox.left, top: panelBox.top, width: panelBox.width, height: panelBox.height, maxHeight: panelBox.height } : undefined}
            onClose={onClose} onCancel={() => { /* Escape closes it; the close event follows. */ }}
            onKeyDown={event => {
              if (event.key !== 'Escape' || event.defaultPrevented) return;
              event.preventDefault();
              event.stopPropagation();
              dialogRef.current?.close();
            }}
            onClick={event => { if (event.target === dialogRef.current) dialogRef.current.close(); }}>
      <div className="lopt-card">
        <h2 id="lopt-title" className="lopt-title">{title}</h2>

        <div className="lopt-grid">
          <label className="lopt-label" htmlFor="lopt-name">Name</label>
          <TextField id="lopt-name" value={layer.name} label="Name" onCommit={name => update(current => renameLayer(current, groupingId, layer.id, name))}/>

          <label className="lopt-label" htmlFor="lopt-gpio">Color (GPIO)</label>
          <ColorField stripIds={ids} stripById={stripById} pinOf={pinOf} gpioColors={gpioColors} actions={actions} disabled={wiringLocked} onError={setError} onApplied={refresh}/>

          <label className="lopt-label" htmlFor="lopt-show">Show</label>
          <span className="lopt-check"><input id="lopt-show" type="checkbox" data-testid="lopt-show" checked={ids.length > 0 && !allHidden} disabled={!ids.length}
            onChange={event => toggleShow(event.target.checked)}/></span>

              <label className="lopt-label" htmlFor="lopt-pattern">Pattern</label>
              <select id="lopt-pattern" className="lopt-input" data-testid="lopt-pattern" value={look?.swatchId || ''} disabled={mirrors}
                      onChange={event => setPattern(event.target.value)}>
                <option value="">{grouping.layers.some(item => item.id === layer.id) ? "None, plays its first strip's pattern" : 'None, plays with its parent'}</option>
                <PatternOptions groupings={groupings}/>
              </select>

              <span className="lopt-label">Look</span>
              <SwatchEditor look={look} groupings={groupings} update={update} disabled={mirrors}
                            onOwn={(state, id) => setLayerLook(state, groupingId, layer.id, id)}/>

              {kaleidoscope && (
                <>
                  <label className="lopt-label" htmlFor="lopt-sides">Sides</label>
                  <select id="lopt-sides" className="lopt-input" data-testid="lopt-sides" value={String(kaleidoscopeSidesOf(layer))}
                          onChange={event => update(current => setKaleidoscope(current, groupingId, layer.id, { sides: Number(event.target.value) }))}>
                    {[...new Set([...KALEIDOSCOPE_SIDES, kaleidoscopeSidesOf(layer)])].sort((x, y) => x - y)
                      .map(n => <option key={n} value={String(n)}>{n === 2 ? '2 (mirror)' : String(n)}</option>)}
                  </select>

                  <span className="lopt-label" id="lopt-kal-mode-label">Parts</span>
                  <span className="lopt-check" role="radiogroup" aria-labelledby="lopt-kal-mode-label">
                    {[['reflect', 'Reflect'], ['repeat', 'Repeat']].map(([mode, label]) => (
                      <label key={mode} className="lopt-radio">
                        <input type="radio" name="lopt-kal-mode" data-testid={`lopt-kal-${mode}`} checked={(mode === 'reflect') === kaleidoscopeReflects(layer)}
                               onChange={() => update(current => setKaleidoscope(current, groupingId, layer.id, { mode }))}/>
                        <span>{label}</span>
                      </label>
                    ))}
                  </span>
                  <p className="lopt-note" data-testid="lopt-kal-note">Each group inside plays as one strip, cut into equal parts by LED count. Part 1 plays the pattern.</p>
                </>
              )}
              {groupIn && <p className="lopt-note" data-testid="lopt-kal-group-note">{`Plays as one strip in Kaleidoscope ${groupIn.name}, cut into ${kaleidoscopeSidesOf(groupIn)} parts.`}</p>}

              {mirrors && (
                <>
                  <label className="lopt-label" htmlFor="lopt-mirror">Mirrors</label>
                  <select id="lopt-mirror" className="lopt-input" data-testid="lopt-mirror" value={layer.mirrorOf || ''}
                          onChange={event => update(current => {
                            const sourceId = event.target.value || null;
                            // Choosing a source sets the direction in the same step.
                            const flip = sourceId && mirrorFlipIn ? mirrorFlipIn(current, layer.id, sourceId) : false;
                            return setLayerMirror(current, groupingId, layer.id, sourceId, { flip });
                          })}>
                    <option value="">None</option>
                    {mirrorChoices(grouping, layer.id).map(choice => <option key={choice.id} value={choice.id}>{layerPath(choice.id)}</option>)}
                  </select>
                </>
              )}

              {mirrors && (
                <>
                  <label className="lopt-label" htmlFor="lopt-mirror-flip">Reverse</label>
                  <span className="lopt-check"><input id="lopt-mirror-flip" type="checkbox" data-testid="lopt-mirror-flip" checked={layer.mirrorFlip === true}
                    onChange={event => update(current => setLayerMirrorFlip(current, groupingId, layer.id, event.target.checked))}/></span>
                  <p className="lopt-note">Plays the mirrored layer from its other end. Studio sets this for you when it links two layers.</p>
                </>
              )}

              <label className="lopt-label" htmlFor="lopt-effect">Effect on</label>
              <span className="lopt-check"><input id="lopt-effect" type="checkbox" data-testid="lopt-effect" checked={Boolean(look) && layer.lookOn !== false}
                disabled={!look || mirrors} onChange={event => update(current => setLayerLookOn(current, groupingId, layer.id, event.target.checked))}/></span>
        </div>

        {wiringLocked && <p className="lopt-locked" data-testid="lopt-locked">Wiring is locked. Unlock it in Wiring to change this.</p>}

        <div className="lopt-section">
            <div className="lopt-buttons">
              <button type="button" className="btn" data-testid="lopt-duplicate" onClick={duplicate}>Duplicate layer</button>
            </div>
            <p className="lopt-help">The copy keeps the sublayers and patterns. Strips stay where they are.</p>
        </div>
        {error && <p className="lopt-error" role="alert">{error}</p>}

        <div className="lopt-foot">
          <button type="button" className="btn primary" data-testid="lopt-done" onClick={() => dialogRef.current?.close()}>Done</button>
        </div>
      </div>
    </dialog>
  );
}
