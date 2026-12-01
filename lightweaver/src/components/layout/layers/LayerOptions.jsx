import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  customSwatches, duplicateLayer, duplicateSwatch, swatchOf, swatchUsage, updateSwatch, findLayer, flattenGrouping, insertStripAfter, mirrorChoices, parentOf, renameLayer, setLayerLook, setLayerLookOn,
  setLayerMirror, setLayerMirrorFlip, setStripLook, stripIdsIn, stripLookOf,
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

// Half the strip, rounded down, and never below 1.
const defaultCutAfter = count => (count >= 2 ? Math.max(1, Math.floor(count / 2)) : 1);
// The LED the first part ends at, or 0 when the typed text is not a whole number from 1 to count - 1.
function clampCutAfter(text, count) {
  const value = Number(text);
  return String(text).trim() !== '' && Number.isSafeInteger(value) && value >= 1 && value <= count - 1 ? value : 0;
}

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

function PixelsField({ strip, disabled, onCommit }) {
  const [draft, setDraft] = useState(null);
  useEffect(() => setDraft(null), [strip.id, strip.pixelCount]);
  const commit = () => {
    const count = Number(draft);
    const had = draft;
    setDraft(null);
    if (had !== null && Number.isSafeInteger(count) && count >= 1 && count !== strip.pixelCount) onCommit(count);
  };
  return <input id="lopt-pixels" className="lopt-input lopt-number" type="number" min="1" inputMode="numeric" value={draft ?? strip.pixelCount}
    aria-label={`${strip.name} pixels`} data-testid="lopt-pixels" disabled={disabled}
    onFocus={event => event.target.select()} onChange={event => setDraft(event.target.value)} onBlur={commit}
    onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}/>;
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

// A whole-number field that commits on blur or Enter, for one part of a divided strip.
function PartCountField({ part, disabled, onCommit }) {
  const [draft, setDraft] = useState(null);
  useEffect(() => setDraft(null), [part.id, part.pixelCount]);
  const commit = () => {
    const had = draft;
    setDraft(null);
    const count = Number(had);
    if (had !== null && String(had).trim() !== '' && Number.isSafeInteger(count) && count >= 1 && count !== part.pixelCount) onCommit(count);
  };
  return <input className="lopt-input lopt-number" type="number" min="1" inputMode="numeric" value={draft ?? part.pixelCount}
    data-testid={`lopt-part-count-${part.id}`} aria-label={`${part.name} LEDs`} disabled={disabled}
    onFocus={event => event.target.select()} onChange={event => setDraft(event.target.value)} onBlur={commit}
    onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}/>;
}

// The length in meters, a field that commits on blur or Enter.
function LengthField({ value, disabled, onCommit }) {
  const [draft, setDraft] = useState(null);
  useEffect(() => setDraft(null), [value]);
  const shown = Number.isFinite(Number(value)) && value !== '' ? Number(value).toFixed(2) : '';
  const commit = () => {
    const had = draft;
    setDraft(null);
    if (had !== null && String(had).trim() !== '') onCommit(Number(had));
  };
  return <input id="lopt-length" className="lopt-input lopt-number" type="number" min="0.01" step="0.01" inputMode="decimal" value={draft ?? shown}
    data-testid="lopt-length" aria-label="Length in meters" disabled={disabled}
    onFocus={event => event.target.select()} onChange={event => setDraft(event.target.value)} onBlur={commit}
    onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}/>;
}

// The rarer strip jobs, folded away so the box stays short: length in meters,
// flipping the drawn path, the parts of a divided strip, separating at run
// boundaries, and removing reflection points. Each calls the same handler the
// matching control in the older inspector calls (wiringActionsRef).
function StripMore({ strip, actions, wiringLocked, setError, refresh, update }) {
  const length = actions.lengthInfo?.(strip.id) || { metres: '', reason: '' };
  const flipReason = actions.flipPathInfo?.(strip.id) || '';
  const parts = actions.partsInfo?.(strip.id) || null;
  const runs = actions.separateRunsInfo?.(strip.id) || { offered: false };
  const hasReflection = Boolean(actions.hasReflection?.(strip.id));
  const run = message => { setError(message || ''); refresh(); };
  const splitPart = part => {
    const made = actions.split?.(part.id);
    if (!made) { run(part.splitReason || 'This part could not be split.'); return; }
    update(current => insertStripAfter(current, part.id, made));
    run('');
  };
  return (
    <details className="lopt-more" data-testid="lopt-more">
      <summary>More</summary>
      <div className="lopt-more-body">
        <div className="lopt-more-row">
          <label className="lopt-label" htmlFor="lopt-length">Length</label>
          <span className="lopt-length">
            <button type="button" className="btn" data-testid="lopt-length-down" aria-label="Make the strip 10% shorter"
                    disabled={wiringLocked || Boolean(length.reason)} onClick={() => run(actions.scaleLength?.(strip.id, -1))}>-10%</button>
            <LengthField value={length.metres} disabled={wiringLocked || Boolean(length.reason)}
                         onCommit={metres => run(actions.setLength?.(strip.id, metres))}/>
            <span>m</span>
            <button type="button" className="btn" data-testid="lopt-length-up" aria-label="Make the strip 10% longer"
                    disabled={wiringLocked || Boolean(length.reason)} onClick={() => run(actions.scaleLength?.(strip.id, 1))}>+10%</button>
          </span>
        </div>
        {length.reason && <p className="lopt-help">{length.reason}.</p>}

        <div>
          <button type="button" className="btn" data-testid="lopt-flip-path" disabled={Boolean(flipReason)}
                  title={flipReason || 'Turns the drawn line around'} onClick={() => run(actions.flipPath?.(strip.id))}>Flip path</button>
          <p className="lopt-help">{flipReason || 'Turns the drawn line around. Use Reverse direction for the data wire.'}</p>
        </div>

        {parts && (
          <div className="lopt-parts" data-testid="lopt-parts" role="group" aria-label={`Parts of ${parts.parentName}`}>
            <span className="lopt-label">Parts of {parts.parentName}</span>
            {parts.parts.map(part => (
              <div key={part.id} className="lopt-part">
                <span className="lopt-part-name" title={part.name}>{part.name}</span>
                <PartCountField part={part} disabled={wiringLocked || !parts.ok}
                                onCommit={count => run(actions.setCount?.(part.id, count))}/>
                {part.hasNext
                  ? <button type="button" className="btn" data-testid={`lopt-part-merge-${part.id}`} disabled={!part.canMerge}
                            title={part.mergeReason || 'Joins this part with the next one'} onClick={() => run(actions.mergeNext?.(part.id))}>Merge with next</button>
                  : <span aria-hidden="true"/>}
                <button type="button" className="btn" data-testid={`lopt-part-split-${part.id}`} disabled={!part.canSplit}
                        title={part.splitReason || 'Adds a split inside this part'} onClick={() => splitPart(part)}>Add split</button>
              </div>
            ))}
            {parts.error && <p className="lopt-help" role="alert">{parts.error}</p>}
            <div>
              <button type="button" className="btn" data-testid="lopt-detach" onClick={() => run(actions.detachParts?.(strip.id))}>Detach sections</button>
              <p className="lopt-help">The parts become separate strips.</p>
            </div>
          </div>
        )}

        {runs.offered && (
          <div>
            <button type="button" className="btn" data-testid="lopt-separate-runs" disabled={!runs.can}
                    title={runs.reason || `Cuts the strip into ${runs.count} sections where its wiring already changes`}
                    onClick={() => {
                      const made = actions.separateRuns?.(strip.id);
                      run(made?.error || '');
                    }}>Separate at run boundaries</button>
            <p className="lopt-help">{runs.reason || `Output, LED addresses and data direction stay the same.${runs.changesRanges ? ' Patterns will play separately on the new sections.' : ''}`}</p>
          </div>
        )}

        {hasReflection && (
          <div>
            <button type="button" className="btn" data-testid="lopt-remove-reflection" onClick={() => run(actions.removeReflection?.(strip.id))}>Remove reflection points</button>
            <p className="lopt-help">This strip mirrors its pattern at set points. Removing them makes it play straight.</p>
          </div>
        )}
      </div>
    </details>
  );
}

export function LayerOptions({
  groupings, resolved, onEditSwatch,
  target, onClose, grouping, groupingId, update, stripById, pinOf, gpioColors, hidden, setHidden, actionsRef, renameStrip,
  layerPath, onDuplicated, wiringLocked = false, mirrorFlipIn = null, onCutPreview = null,
}) {
  const dialogRef = useRef(null);
  const [error, setError] = useState('');
  const [sections, setSections] = useState('2');
  // Divide at a chosen LED: the number typed, and whether the field is in use (that shows the cut on the artwork).
  const stripLedCount = target.kind === 'layer' ? 0 : Math.max(0, Math.trunc(Number(stripById.get(target.id)?.pixelCount) || 0));
  const [cutDraft, setCutDraft] = useState(String(defaultCutAfter(stripLedCount)));
  const [cutActive, setCutActive] = useState(false);
  const onCutPreviewRef = useRef(onCutPreview);
  onCutPreviewRef.current = onCutPreview;
  useEffect(() => setCutDraft(String(defaultCutAfter(stripLedCount))), [target.id, stripLedCount]);
  const cutAfter = clampCutAfter(cutDraft, stripLedCount);
  useEffect(() => {
    onCutPreviewRef.current?.(cutActive && cutAfter ? { stripId: target.id, afterLed: cutAfter } : null);
  }, [cutActive, cutAfter, target.id]);
  useEffect(() => () => onCutPreviewRef.current?.(null), []);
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
  const isLayer = target.kind === 'layer';
  const layer = isLayer ? findLayer(grouping, target.id) : null;
  const strip = !isLayer ? stripById.get(target.id) : null;
  const gone = isLayer ? !layer : !strip;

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

  const ids = isLayer ? stripIdsIn(layer) : [strip.id];
  const allHidden = ids.length > 0 && ids.every(id => hidden?.[id]);
  const toggleShow = visible => setHidden(current => { const next = { ...current }; for (const id of ids) next[id] = !visible; return next; });
  const title = isLayer ? 'Layer options' : 'Strip options';
  const mirrors = isLayer && Boolean(layer.mirrorOf);
  const look = isLayer ? findLayer(resolved, layer.id)?.look || null : null;

  const setPattern = swatchId => update(current => setLayerLook(current, groupingId, layer.id, swatchId || null));
  const duplicate = mirror => {
    update(current => {
      const made = duplicateLayer(current, groupingId, layer.id, { mirror });
      if (made.layerId) onDuplicated?.(made.layerId);
      return made.state;
    });
    onClose();
  };
  // A strip's own pattern. Inside a mirror layer (any depth) it cannot hold one: it shows the mirror's source.
  const stripRow = isLayer ? null : flattenGrouping(grouping).find(row => row.type === 'strip' && row.stripId === strip.id) || null;
  const stripInLayer = Boolean(stripRow?.parentId);
  const stripLook = isLayer ? null : stripLookOf(resolved, strip.id);
  let stripMirrorSource = null;
  if (stripInLayer) {
    let chain = [stripRow.parentId];
    for (let id = parentOf(grouping, stripRow.parentId)?.id; id; id = parentOf(grouping, id)?.id) chain.push(id);
    for (let hop = 0; hop < 6; hop += 1) {
      const mirrorId = [...chain].reverse().find(id => findLayer(grouping, id)?.mirrorOf);
      const next = mirrorId ? findLayer(grouping, findLayer(grouping, mirrorId).mirrorOf) : null;
      if (!next || next.id === stripMirrorSource?.id) break;
      stripMirrorSource = next;
      chain = [next.id];
      for (let id = parentOf(grouping, next.id)?.id; id; id = parentOf(grouping, id)?.id) chain.push(id);
    }
  }
  const setStripPattern = swatchId => update(current => setStripLook(current, groupingId, strip.id, swatchId || null));
  const flip = isLayer ? null : actions.flipInfo?.(strip.id) || { flipped: false, reason: '' };
  const splitReason = isLayer ? '' : actions.splitReason?.(strip.id) || '';
  const densityScope = isLayer ? '' : actions.densityScope?.(strip.id) || '';
  const divideInfo = isLayer ? null : actions.divideInfo?.(strip.id) || { can: false, reason: '', max: 2 };
  const divideMax = divideInfo ? Math.max(2, divideInfo.max || 2) : 2;
  const divideValue = Math.min(divideMax, Math.max(2, Math.trunc(Number(sections)) || 2));
  const divideStrip = (sectionCount = divideValue, counts = undefined) => {
    const made = actions.divide?.(strip.id, sectionCount, counts);
    if (!made || made.error) { setError(made?.error || 'This strip could not be divided.'); refresh(); return; }
    setError('');
    // Each new section sits right after the one before it, in every arrangement.
    update(current => made.ids.reduce((state, id, index) => insertStripAfter(state, index ? made.ids[index - 1] : strip.id, id), current));
    refresh();
  };
  // Two parts, the first ending at the chosen LED. A strip already divided into parts is refused by
  // the card action itself (divideInfo), so this says what to do instead.
  const alreadyParts = isLayer ? false : Boolean(actions.partsInfo?.(strip.id));
  const divideAtReason = isLayer ? '' : alreadyParts ? 'Merge the parts first to divide at a different LED.'
    : divideInfo.reason || (stripLedCount < 2 ? 'Needs at least 2 LEDs to divide.' : '');
  const divideAtDisabled = wiringLocked || Boolean(divideAtReason);
  const divideHere = () => {
    if (!cutAfter) return;
    setCutActive(false);
    divideStrip(2, [cutAfter, stripLedCount - cutAfter]);
  };
  const firstLight = () => {
    const message = actions.startFirstLightPick?.(strip.id);
    if (message) { setError(message); refresh(); return; }
    dialogRef.current?.close();
  };
  const duplicateStrip = () => {
    const id = actions.duplicate?.(strip.id);
    if (!id) { setError('This strip could not be duplicated.'); refresh(); return; }
    setError('');
    update(current => insertStripAfter(current, strip.id, id));
    refresh();
  };
  const removeReason = isLayer ? '' : actions.removeInfo?.(strip.id) || '';
  const removeStrip = () => {
    if (!actions.remove?.(strip.id)) { setError(removeReason || 'This strip could not be removed.'); refresh(); return; }
    dialogRef.current?.close();
  };
  const split = () => {
    const made = actions.split?.(strip.id);
    if (!made) { setError(splitReason || 'This strip could not be split.'); refresh(); return; }
    update(current => insertStripAfter(current, strip.id, made));
    refresh();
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
          {isLayer
            ? <TextField id="lopt-name" value={layer.name} label="Name" onCommit={name => update(current => renameLayer(current, groupingId, layer.id, name))}/>
            : <TextField id="lopt-name" value={strip.name} label="Name" onCommit={name => renameStrip(strip.id, name)}/>}

          <label className="lopt-label" htmlFor="lopt-gpio">Color (GPIO)</label>
          <ColorField stripIds={ids} stripById={stripById} pinOf={pinOf} gpioColors={gpioColors} actions={actions} disabled={wiringLocked} onError={setError} onApplied={refresh}/>

          <label className="lopt-label" htmlFor="lopt-show">Show</label>
          <span className="lopt-check"><input id="lopt-show" type="checkbox" data-testid="lopt-show" checked={ids.length > 0 && !allHidden} disabled={!ids.length}
            onChange={event => toggleShow(event.target.checked)}/></span>

          {isLayer && (
            <>
              <label className="lopt-label" htmlFor="lopt-pattern">Pattern</label>
              <select id="lopt-pattern" className="lopt-input" data-testid="lopt-pattern" value={look?.swatchId || ''} disabled={mirrors}
                      onChange={event => setPattern(event.target.value)}>
                <option value="">{grouping.layers.some(item => item.id === layer.id) ? "None, plays its first strip's pattern" : 'None, plays with its parent'}</option>
                <PatternOptions groupings={groupings}/>
              </select>

              <span className="lopt-label">Look</span>
              <SwatchEditor look={look} groupings={groupings} update={update} disabled={mirrors}
                            onOwn={(state, id) => setLayerLook(state, groupingId, layer.id, id)}/>

              <label className="lopt-label" htmlFor="lopt-mirror">Mirrors</label>
              <select id="lopt-mirror" className="lopt-input" data-testid="lopt-mirror" value={layer.mirrorOf || ''}
                      onChange={event => update(current => {
                        const sourceId = event.target.value || null;
                        // Choosing a source sets the direction in the same step, like the Mirror button.
                        const flip = sourceId && mirrorFlipIn ? mirrorFlipIn(current, layer.id, sourceId) : false;
                        return setLayerMirror(current, groupingId, layer.id, sourceId, { flip });
                      })}>
                <option value="">None</option>
                {mirrorChoices(grouping, layer.id).map(choice => <option key={choice.id} value={choice.id}>{layerPath(choice.id)}</option>)}
              </select>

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
            </>
          )}

          {!isLayer && (
            <>
              <label className="lopt-label" htmlFor="lopt-pixels">Pixels</label>
              <PixelsField strip={strip} disabled={wiringLocked} onCommit={count => { setError(actions.setCount?.(strip.id, count) || ''); refresh(); }}/>

              <label className="lopt-label" htmlFor="lopt-density">LEDs per meter</label>
              <span className="lopt-density">
                <DensitySelect id="lopt-density" testId="lopt-density" label="LEDs per meter" actions={actions}
                  value={actions.densityOf?.(strip.id)} disabled={wiringLocked}
                  onChange={value => { setError(actions.setDensity?.(strip.id, value) || ''); refresh(); }}/>
                {densityScope && <span className="lopt-help" data-testid="lopt-density-scope">Shared by every part of {densityScope}.</span>}
              </span>

              <label className="lopt-label" htmlFor="lopt-flip">Reverse direction</label>
              <span className="lopt-check">
                <input id="lopt-flip" type="checkbox" data-testid="lopt-flip" checked={flip.flipped} disabled={wiringLocked || Boolean(flip.reason)}
                       onChange={() => { actions.flip?.(strip.id); refresh(); }}/>
                {flip.reason && <span className="lopt-hint">{flip.reason}</span>}
              </span>

              {stripMirrorSource ? (
                <p className="lopt-note" data-testid="lopt-strip-mirrored">This strip is in a mirrored layer. It shows what {stripMirrorSource.name} shows.</p>
              ) : (
                <>
                  <label className="lopt-label" htmlFor="lopt-strip-pattern">Pattern</label>
                  <select id="lopt-strip-pattern" className="lopt-input" data-testid="lopt-strip-pattern" value={stripLook?.swatchId || ''}
                          onChange={event => setStripPattern(event.target.value)}>
                    <option value="">{stripInLayer ? 'None, plays with its layer' : 'None, plays on its own'}</option>
                    <PatternOptions groupings={groupings}/>
                  </select>

                  <span className="lopt-label">Look</span>
                  <SwatchEditor look={stripLook} groupings={groupings} update={update}
                                onOwn={(state, id) => setStripLook(state, groupingId, strip.id, id)}/>
                </>
              )}
            </>
          )}
        </div>

        {wiringLocked && <p className="lopt-locked" data-testid="lopt-locked">Wiring is locked. Unlock it in Wiring to change this.</p>}

        {isLayer && (
          <div className="lopt-section">
            <div className="lopt-buttons">
              <button type="button" className="btn" data-testid="lopt-duplicate" onClick={() => duplicate(false)}>Duplicate layer</button>
              <button type="button" className="btn" data-testid="lopt-duplicate-mirror" onClick={() => duplicate(true)}>Duplicate as mirror</button>
            </div>
            <p className="lopt-help">The copy keeps the sublayers and patterns. Strips stay where they are.</p>
          </div>
        )}
        {!isLayer && (
          <div className="lopt-section">
            <div className="lopt-buttons">
              <button type="button" className="btn" data-testid="lopt-split" disabled={wiringLocked || Boolean(splitReason)} title={splitReason || 'Makes a second strip from the far half'} onClick={split}>Split in two</button>
            </div>
            {splitReason && <p className="lopt-help">{splitReason}</p>}
          </div>
        )}
        {!isLayer && (
          <div className="lopt-section" data-testid="lopt-strip-section">
            <div className="lopt-grid">
              <label className="lopt-label" htmlFor="lopt-divide-count">Divide into</label>
              <span className="lopt-density">
                <span className="lopt-buttons">
                  <input id="lopt-divide-count" className="lopt-input lopt-number" type="number" min="2" max={divideMax} step="1" inputMode="numeric"
                         data-testid="lopt-divide-count" aria-label="Number of sections" value={sections}
                         disabled={wiringLocked || !divideInfo.can}
                         onFocus={event => event.target.select()} onChange={event => setSections(event.target.value)}
                         onBlur={() => setSections(String(divideValue))}
                         onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); } }}/>
                  <span>sections</span>
                  <button type="button" className="btn" data-testid="lopt-divide" disabled={wiringLocked || !divideInfo.can}
                          title={divideInfo.reason || 'Divide this strip into equal connected sections'} onClick={() => divideStrip()}>Divide</button>
                </span>
                {divideInfo.reason && <span className="lopt-help" data-testid="lopt-divide-reason">{divideInfo.reason}</span>}
              </span>
              <label className="lopt-label" htmlFor="lopt-divide-at">Divide at LED</label>
              <span className="lopt-density">
                <span className="lopt-buttons">
                  <input id="lopt-divide-at" className="lopt-input lopt-number" type="number" min="1" max={Math.max(1, stripLedCount - 1)} step="1" inputMode="numeric"
                         data-testid="lopt-divide-at" aria-label="LED to divide after" value={cutDraft}
                         disabled={divideAtDisabled}
                         onFocus={event => { event.target.select(); setCutActive(true); }}
                         onChange={event => { setCutDraft(event.target.value); setCutActive(true); }}
                         onBlur={() => { setCutActive(false); setCutDraft(String(cutAfter || defaultCutAfter(stripLedCount))); }}
                         onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); divideHere(); } }}/>
                  <button type="button" className="btn" data-testid="lopt-divide-here" disabled={divideAtDisabled || !cutAfter}
                          title={divideAtReason || 'Divide this strip into two parts at this LED'} onClick={divideHere}>Divide here</button>
                </span>
                {divideAtReason
                  ? <span className="lopt-help" data-testid="lopt-divide-at-reason">{divideAtReason}</span>
                  : <span className="lopt-help" data-testid="lopt-divide-at-help">The first part ends at this LED. The second part starts at the next one.</span>}
              </span>
            </div>
            <div className="lopt-buttons">
              <button type="button" className="btn" data-testid="lopt-first-light" disabled={wiringLocked} onClick={firstLight}>Set first light</button>
              <button type="button" className="btn" data-testid="lopt-duplicate-strip" onClick={duplicateStrip}>Duplicate strip</button>
              <button type="button" className="btn danger" data-testid="lopt-remove-strip" disabled={wiringLocked || Boolean(removeReason)}
                      title={removeReason || 'Remove this strip'} onClick={removeStrip}>Remove strip</button>
            </div>
            <p className="lopt-help">Then click the LED that should be number 1.</p>
            {removeReason && <p className="lopt-help">{removeReason}.</p>}
            <StripMore strip={strip} actions={actions} wiringLocked={wiringLocked} setError={setError} refresh={refresh} update={update}/>
          </div>
        )}

        {error && <p className="lopt-error" role="alert">{error}</p>}

        <div className="lopt-foot">
          <button type="button" className="btn primary" data-testid="lopt-done" onClick={() => dialogRef.current?.close()}>Done</button>
        </div>
      </div>
    </dialog>
  );
}
