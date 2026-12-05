import { useEffect, useRef, useState } from 'react';
import { insertStripAfter } from '../../../lib/groupings.js';
import { DensitySelect } from './LayerOptions.jsx';
import './strip-advanced.css';
import { DockBarTools } from './dock/PanelDock.jsx';

// Advanced: the strip settings that are not on the strip's row or in the
// Pattern panel, as a fold at the foot of the side panel. It replaces the
// Strip options dialog. The row already shows the name, the pixel count, the
// GPIO, show/hide and (in Wiring) the flip; patterns have the Pattern panel.
// What is left is how the strip is built: LEDs per meter, its length, dividing
// it, where LED 1 is, and duplicate/remove. The rarer jobs (parts of a divided
// strip, run boundaries, reflection points) show only when they apply.
//
// Every control calls the same card action the dialog called (actionsRef,
// filled by the inspector in LayoutScreen).

const COLLAPSED_KEY = 'lw_layout_advanced_collapsed';
function readCollapsed() {
  try { return window.localStorage.getItem(COLLAPSED_KEY) === '1'; } catch { return false; }
}
function writeCollapsed(value) {
  try { window.localStorage.setItem(COLLAPSED_KEY, value ? '1' : '0'); } catch { /* Kept in memory for this visit. */ }
}

const Icon = {
  chevron: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m6 4 4 4-4 4"/></svg>,
  divide: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 8h3.5M10.5 8H14M8 3v10"/></svg>,
  cut: <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="4.5" cy="11.5" r="2"/><circle cx="11.5" cy="11.5" r="2"/><path d="M5.900 10 12 2.500M10.100 10 4 2.500"/></svg>,
  first: <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.500"/><circle cx="8" cy="8" r="1.600"/></svg>,
  flipPath: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 11.500C3 6 13 10 13 4.500M10.500 2.500 13 4.500l-2.500 2"/></svg>,
  duplicate: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.500 5.500h7v8h-7zM3.500 10.500v-8h7"/></svg>,
  trash: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.500 4.500h11M6 4.500V3h4v1.500M4 4.500l.6 8.500h6.800l.6-8.500M6.500 7v4M9.500 7v4"/></svg>,
  merge: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4.500 8 8l-5 3.500M13 4.500 8 8l5 3.500"/></svg>,
  minus: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 8h8"/></svg>,
  plus: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 4v8M4 8h8"/></svg>,
};

// Half the strip, rounded down, and never below 1.
export const defaultCutAfter = count => (count >= 2 ? Math.max(1, Math.floor(count / 2)) : 1);
// The LED the first part ends at, or 0 when the typed text is not a whole number from 1 to count - 1.
export function clampCutAfter(text, count) {
  const value = Number(text);
  return String(text).trim() !== '' && Number.isSafeInteger(value) && value >= 1 && value <= count - 1 ? value : 0;
}

// A number field that commits on blur or Enter.
function NumberField({ value, shown = value, disabled, onCommit, testId, label, step = '1', min = '1' }) {
  const [draft, setDraft] = useState(null);
  useEffect(() => setDraft(null), [value]);
  const commit = () => {
    const had = draft;
    setDraft(null);
    if (had !== null && String(had).trim() !== '' && Number(had) !== Number(value)) onCommit(Number(had));
  };
  return <input className="lopt-input lopt-number sadv-num" type="number" min={min} step={step} inputMode={step === '1' ? 'numeric' : 'decimal'}
    value={draft ?? shown} data-testid={testId} aria-label={label} disabled={disabled}
    onFocus={event => event.target.select()} onChange={event => setDraft(event.target.value)} onBlur={commit}
    onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}/>;
}

function IconButton({ icon, label, testId, onClick, disabled, danger = false }) {
  return (
    <button type="button" className={`lyr-icon sadv-icon${danger ? ' is-danger' : ''}`} data-testid={testId}
            aria-label={label} title={label} disabled={disabled} onClick={onClick}>{icon}</button>
  );
}

export function StripAdvanced({ strip, selectionCount = 0, actionsRef, update, wiringLocked = false, onCutPreview = null, reveal = 0 }) {
  const [collapsed, setCollapsedState] = useState(readCollapsed);
  const setCollapsed = value => { setCollapsedState(value); writeCollapsed(value); };
  const sectionRef = useRef(null);
  const [error, setError] = useState('');
  const [hint, setHint] = useState('');
  const [sections, setSections] = useState('2');
  const stripLedCount = strip ? Math.max(0, Math.trunc(Number(strip.pixelCount) || 0)) : 0;
  const [cutDraft, setCutDraft] = useState(String(defaultCutAfter(stripLedCount)));
  const [cutActive, setCutActive] = useState(false);
  const onCutPreviewRef = useRef(onCutPreview);
  onCutPreviewRef.current = onCutPreview;
  // The card actions read the project as it is now. After one runs, read again now and next frame.
  const [, setTick] = useState(0);
  const refresh = () => {
    setTick(count => count + 1);
    window.requestAnimationFrame(() => setTick(count => count + 1));
  };

  useEffect(() => { setError(''); setHint(''); }, [strip?.id]);
  useEffect(() => setCutDraft(String(defaultCutAfter(stripLedCount))), [strip?.id, stripLedCount]);
  const cutAfter = clampCutAfter(cutDraft, stripLedCount);
  useEffect(() => {
    onCutPreviewRef.current?.(strip && cutActive && cutAfter ? { stripId: strip.id, afterLed: cutAfter } : null);
  }, [cutActive, cutAfter, strip?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => onCutPreviewRef.current?.(null), []);
  // A double-click on a strip (or "Options..." in its menu) opens this fold and brings it into view.
  useEffect(() => {
    if (!reveal) return;
    setCollapsed(false);
    window.requestAnimationFrame(() => sectionRef.current?.scrollIntoView?.({ block: 'nearest' }));
  }, [reveal]); // eslint-disable-line react-hooks/exhaustive-deps

  const actions = actionsRef?.current || {};
  const run = message => { setError(message || ''); refresh(); };

  let body = null;
  if (!strip) {
    body = <p className="sadv-empty" data-testid="strip-advanced-empty">{selectionCount > 1 ? 'Select one strip to see its settings.' : 'Select a strip to see its settings.'}</p>;
  } else {
    const densityScope = actions.densityScope?.(strip.id) || '';
    const length = actions.lengthInfo?.(strip.id) || { metres: '', reason: '' };
    const lengthOff = wiringLocked || Boolean(length.reason);
    const divideInfo = actions.divideInfo?.(strip.id) || { can: false, reason: '', max: 2 };
    const divideMax = Math.max(2, divideInfo.max || 2);
    const divideValue = Math.min(divideMax, Math.max(2, Math.trunc(Number(sections)) || 2));
    const parts = actions.partsInfo?.(strip.id) || null;
    const divideAtReason = parts ? 'Merge the parts first to divide at a different LED.'
      : divideInfo.reason || (stripLedCount < 2 ? 'Needs at least 2 LEDs to divide.' : '');
    const divideAtOff = wiringLocked || Boolean(divideAtReason);
    const flipPathReason = actions.flipPathInfo?.(strip.id) || '';
    const removeReason = actions.removeInfo?.(strip.id) || '';
    const runs = actions.separateRunsInfo?.(strip.id) || { offered: false };
    const hasReflection = Boolean(actions.hasReflection?.(strip.id));

    const divideStrip = (count, counts) => {
      const made = actions.divide?.(strip.id, count, counts);
      if (!made || made.error) { run(made?.error || 'This strip could not be divided.'); return; }
      // Each new section sits right after the one before it, in every arrangement.
      // Part of the same edit as the divide, so one Undo takes both back.
      update(current => made.ids.reduce((state, id, index) => insertStripAfter(state, index ? made.ids[index - 1] : strip.id, id), current), { history: false });
      run('');
    };
    const divideHere = () => {
      if (!cutAfter) return;
      setCutActive(false);
      divideStrip(2, [cutAfter, stripLedCount - cutAfter]);
    };
    const firstLight = () => {
      const message = actions.startFirstLightPick?.(strip.id);
      if (message) { run(message); return; }
      setError('');
      setHint('Click the LED that should be number 1.');
    };
    const duplicateStrip = () => {
      const id = actions.duplicate?.(strip.id);
      if (!id) { run('This strip could not be duplicated.'); return; }
      update(current => insertStripAfter(current, strip.id, id), { history: false });
      run('');
    };
    const removeStrip = () => {
      if (!actions.remove?.(strip.id)) run(removeReason || 'This strip could not be removed.');
    };
    const splitPart = part => {
      const made = actions.split?.(part.id);
      if (!made) { run(part.splitReason || 'This part could not be split.'); return; }
      update(current => insertStripAfter(current, part.id, made), { history: false });
      run('');
    };

    body = (
      <div className="sadv-body" data-testid="strip-advanced-body">
        <div className="sadv-row">
          <label className="sadv-label" htmlFor="sadv-density">LEDs/m</label>
          <DensitySelect id="sadv-density" testId="sadv-density" label="LEDs per meter" actions={actions}
                         value={actions.densityOf?.(strip.id)} disabled={wiringLocked}
                         onChange={value => run(actions.setDensity?.(strip.id, value))}/>
        </div>
        {densityScope && <p className="sadv-note" data-testid="sadv-density-scope">Shared by every part of {densityScope}.</p>}

        <div className="sadv-row">
          <span className="sadv-label">Length</span>
          <span className="sadv-controls">
            <IconButton icon={Icon.minus} label="Make the strip 10% shorter" testId="sadv-length-down" disabled={lengthOff}
                        onClick={() => run(actions.scaleLength?.(strip.id, -1))}/>
            <NumberField value={length.metres} shown={Number.isFinite(Number(length.metres)) && length.metres !== '' ? Number(length.metres).toFixed(2) : ''}
                         step="0.01" min="0.01" testId="sadv-length" label="Length in meters" disabled={lengthOff}
                         onCommit={metres => run(actions.setLength?.(strip.id, metres))}/>
            <span className="sadv-unit">m</span>
            <IconButton icon={Icon.plus} label="Make the strip 10% longer" testId="sadv-length-up" disabled={lengthOff}
                        onClick={() => run(actions.scaleLength?.(strip.id, 1))}/>
          </span>
        </div>
        {length.reason && <p className="sadv-note">{length.reason}.</p>}

        <div className="sadv-row">
          <label className="sadv-label" htmlFor="sadv-divide-count">Divide</label>
          <span className="sadv-controls">
            <input id="sadv-divide-count" className="lopt-input lopt-number sadv-num" type="number" min="2" max={divideMax} step="1" inputMode="numeric"
                   data-testid="sadv-divide-count" aria-label="Number of equal sections" value={sections}
                   disabled={wiringLocked || !divideInfo.can}
                   onFocus={event => event.target.select()} onChange={event => setSections(event.target.value)}
                   onBlur={() => setSections(String(divideValue))}
                   onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); divideStrip(divideValue); } }}/>
            <span className="sadv-unit">equal</span>
            <IconButton icon={Icon.divide} label={divideInfo.reason || `Divide into ${divideValue} equal connected sections`} testId="sadv-divide"
                        disabled={wiringLocked || !divideInfo.can} onClick={() => divideStrip(divideValue)}/>
          </span>
        </div>
        <div className="sadv-row">
          <label className="sadv-label" htmlFor="sadv-divide-at">Cut after</label>
          <span className="sadv-controls">
            <input id="sadv-divide-at" className="lopt-input lopt-number sadv-num" type="number" min="1" max={Math.max(1, stripLedCount - 1)} step="1" inputMode="numeric"
                   data-testid="sadv-divide-at" aria-label="LED to divide after" value={cutDraft} disabled={divideAtOff}
                   onFocus={event => { event.target.select(); setCutActive(true); }}
                   onChange={event => { setCutDraft(event.target.value); setCutActive(true); }}
                   onBlur={() => { setCutActive(false); setCutDraft(String(cutAfter || defaultCutAfter(stripLedCount))); }}
                   onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); divideHere(); } }}/>
            <span className="sadv-unit">LED</span>
            <IconButton icon={Icon.cut} label={divideAtReason || 'Divide into two parts after this LED'} testId="sadv-divide-here"
                        disabled={divideAtOff || !cutAfter} onClick={divideHere}/>
          </span>
        </div>
        {(divideInfo.reason || divideAtReason) && <p className="sadv-note" data-testid="sadv-divide-reason">{divideInfo.reason || divideAtReason}</p>}

        <div className="sadv-tools" role="group" aria-label="Strip tools">
          <IconButton icon={Icon.first} label="Set first light: then click the LED that should be number 1" testId="sadv-first-light"
                      disabled={wiringLocked} onClick={firstLight}/>
          <IconButton icon={Icon.flipPath} label={flipPathReason || 'Flip path: turns the drawn line around. The data direction is the flip on the strip row.'}
                      testId="sadv-flip-path" disabled={Boolean(flipPathReason)} onClick={() => run(actions.flipPath?.(strip.id))}/>
          <IconButton icon={Icon.duplicate} label="Duplicate strip" testId="sadv-duplicate" onClick={duplicateStrip}/>
          <span className="sadv-spacer"/>
          <IconButton icon={Icon.trash} label={removeReason || 'Remove strip'} testId="sadv-remove" danger
                      disabled={wiringLocked || Boolean(removeReason)} onClick={removeStrip}/>
        </div>
        {hint && <p className="sadv-note" role="status" data-testid="sadv-hint">{hint}</p>}

        {parts && (
          <div className="sadv-parts" data-testid="sadv-parts" role="group" aria-label={`Parts of ${parts.parentName}`}>
            <span className="sadv-label">Parts of {parts.parentName}</span>
            {parts.parts.map(part => (
              <div key={part.id} className="sadv-part">
                <span className="sadv-part-name" title={part.name}>{part.name}</span>
                <NumberField value={part.pixelCount} testId={`sadv-part-count-${part.id}`} label={`${part.name} LEDs`}
                             disabled={wiringLocked || !parts.ok} onCommit={count => {
                               if (Number.isSafeInteger(count) && count >= 1) run(actions.setCount?.(part.id, count));
                             }}/>
                {part.hasNext
                  ? <IconButton icon={Icon.merge} label={part.mergeReason || 'Merge with the next part'} testId={`sadv-part-merge-${part.id}`}
                                disabled={!part.canMerge} onClick={() => run(actions.mergeNext?.(part.id))}/>
                  : <span className="sadv-icon-gap" aria-hidden="true"/>}
                <IconButton icon={Icon.cut} label={part.splitReason || 'Add a split inside this part'} testId={`sadv-part-split-${part.id}`}
                            disabled={!part.canSplit} onClick={() => splitPart(part)}/>
              </div>
            ))}
            {parts.error && <p className="sadv-note" role="alert">{parts.error}</p>}
            <button type="button" className="sadv-link" data-testid="sadv-detach" title="The parts become separate strips."
                    onClick={() => run(actions.detachParts?.(strip.id))}>Detach into separate strips</button>
          </div>
        )}

        {runs.offered && (
          <button type="button" className="sadv-link" data-testid="sadv-separate-runs" disabled={!runs.can}
                  title={runs.reason || `Output, LED addresses and data direction stay the same.${runs.changesRanges ? ' Patterns will play separately on the new sections.' : ''}`}
                  onClick={() => { const made = actions.separateRuns?.(strip.id); run(made?.error || ''); }}>
            Separate at run boundaries{runs.count ? ` (${runs.count})` : ''}
          </button>
        )}
        {hasReflection && (
          <button type="button" className="sadv-link" data-testid="sadv-remove-reflection"
                  title="This strip mirrors its pattern at set points. Removing them makes it play straight."
                  onClick={() => run(actions.removeReflection?.(strip.id))}>Remove reflection points</button>
        )}

        {wiringLocked && <p className="sadv-note" data-testid="sadv-locked">Wiring is locked. Unlock it in Wiring to change this.</p>}
        {error && <p className="sadv-error" role="alert" data-testid="sadv-error">{error}</p>}
      </div>
    );
  }

  return (
    <section ref={sectionRef} className={`sadv${collapsed ? ' is-collapsed' : ''}`} data-testid="strip-advanced" aria-label="Advanced">
      <div className="pnl-bar" data-testid="strip-advanced-titlebar" title="Double-click to fold or unfold"
           onDoubleClick={() => setCollapsed(!collapsed)}>
        <button type="button" className="pnl-fold" data-testid="strip-advanced-fold" aria-expanded={!collapsed} aria-controls="sadv-content"
                aria-label={collapsed ? 'Open Advanced' : 'Fold Advanced away'} title={collapsed ? 'Open Advanced' : 'Fold Advanced away'}
                onClick={() => setCollapsed(!collapsed)} onDoubleClick={event => event.stopPropagation()}>{Icon.chevron}</button>
        <span className="pnl-title">Advanced</span>
        <span className="pnl-sub" title={strip?.name || ''}>{strip?.name || ''}</span>
        <DockBarTools/>
      </div>
      {!collapsed && <div id="sadv-content">{body}</div>}
    </section>
  );
}
