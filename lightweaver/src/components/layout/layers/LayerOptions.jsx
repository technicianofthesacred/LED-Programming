import { useEffect, useRef, useState } from 'react';
import {
  duplicateLayer, findLayer, flattenGrouping, insertStripAfter, mirrorChoices, parentOf, renameLayer, setLayerLook, setLayerLookOn,
  setLayerMirror, setStripLook, stripIdsIn, stripLookOf,
} from '../../../lib/groupings.js';
import { REAL_PATTERNS } from '../../../v3/v3-data.js';
import { schematicStripColor } from '../shared/gpioColors.js';
import { DEFAULT_LOOK, LookSliders } from './PatternPanel.jsx';

// Layer Options, laid out like Illustrator's dialog: a small modal, labels on
// the left and controls on the right. Changes apply as you make them, so there
// is no Cancel and OK pair, just Done. Escape closes it too.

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

export function LayerOptions({
  target, onClose, grouping, groupingId, update, stripById, pinOf, gpioColors, hidden, setHidden, actionsRef, renameStrip,
  layerPath, onDuplicated, wiringLocked = false,
}) {
  const dialogRef = useRef(null);
  const [error, setError] = useState('');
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

  // Open modally once, on mount; the native dialog handles Escape and focus.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => { if (dialog?.open) dialog.close(); };
  }, []);
  // The thing being edited was deleted from somewhere else: nothing to show.
  useEffect(() => { if (gone) onClose(); }, [gone]); // eslint-disable-line react-hooks/exhaustive-deps
  if (gone) return null;

  const ids = isLayer ? stripIdsIn(layer) : [strip.id];
  const allHidden = ids.length > 0 && ids.every(id => hidden?.[id]);
  const toggleShow = visible => setHidden(current => { const next = { ...current }; for (const id of ids) next[id] = !visible; return next; });
  const title = isLayer ? 'Layer options' : 'Strip options';
  const mirrors = isLayer && Boolean(layer.mirrorOf);
  const look = isLayer ? layer.look : null;

  const setPattern = patternId => {
    if (!patternId) { update(current => setLayerLook(current, groupingId, layer.id, null)); return; }
    update(current => setLayerLook(current, groupingId, layer.id, { ...(layer.look || DEFAULT_LOOK), patternId }));
  };
  const changeLook = change => { if (look) update(current => setLayerLook(current, groupingId, layer.id, { ...look, ...change })); };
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
  const stripLook = isLayer ? null : stripLookOf(grouping, strip.id);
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
  const setStripPattern = patternId => {
    if (!patternId) { update(current => setStripLook(current, groupingId, strip.id, null)); return; }
    update(current => setStripLook(current, groupingId, strip.id, { ...(stripLook || DEFAULT_LOOK), patternId }));
  };
  const changeStripLook = change => { if (stripLook) update(current => setStripLook(current, groupingId, strip.id, { ...stripLook, ...change })); };
  const flip = isLayer ? null : actions.flipInfo?.(strip.id) || { flipped: false, reason: '' };
  const splitReason = isLayer ? '' : actions.splitReason?.(strip.id) || '';
  const split = () => {
    const made = actions.split?.(strip.id);
    if (!made) { setError(splitReason || 'This strip could not be split.'); refresh(); return; }
    update(current => insertStripAfter(current, strip.id, made));
    refresh();
    onClose();
  };

  return (
    <dialog ref={dialogRef} className="lopt" data-testid="layer-options-dialog" aria-labelledby="lopt-title"
            onClose={onClose} onCancel={() => { /* Escape closes it; the close event follows. */ }}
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
              <label className="lopt-label" htmlFor="lopt-mirror">Mirrors</label>
              <select id="lopt-mirror" className="lopt-input" data-testid="lopt-mirror" value={layer.mirrorOf || ''}
                      onChange={event => update(current => setLayerMirror(current, groupingId, layer.id, event.target.value || null))}>
                <option value="">None</option>
                {mirrorChoices(grouping, layer.id).map(choice => <option key={choice.id} value={choice.id}>{layerPath(choice.id)}</option>)}
              </select>

              <label className="lopt-label" htmlFor="lopt-pattern">Pattern</label>
              <select id="lopt-pattern" className="lopt-input" data-testid="lopt-pattern" value={look?.patternId || ''} disabled={mirrors}
                      onChange={event => setPattern(event.target.value)}>
                <option value="">{grouping.layers.some(item => item.id === layer.id) ? "None, plays its first strip's pattern" : 'None, plays with its parent'}</option>
                {REAL_PATTERNS.map(pattern => <option key={pattern.id} value={pattern.id}>{pattern.label}</option>)}
              </select>

              <span className="lopt-label">Look</span>
              <div className="lopt-sliders">
                <LookSliders prefix="lopt" look={look} disabled={!look || mirrors} testIds={false} onChange={changeLook}/>
              </div>

              <label className="lopt-label" htmlFor="lopt-effect">Effect on</label>
              <span className="lopt-check"><input id="lopt-effect" type="checkbox" data-testid="lopt-effect" checked={Boolean(look) && layer.lookOn !== false}
                disabled={!look || mirrors} onChange={event => update(current => setLayerLookOn(current, groupingId, layer.id, event.target.checked))}/></span>
            </>
          )}

          {!isLayer && (
            <>
              <label className="lopt-label" htmlFor="lopt-pixels">Pixels</label>
              <PixelsField strip={strip} disabled={wiringLocked} onCommit={count => { setError(actions.setCount?.(strip.id, count) || ''); refresh(); }}/>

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
                  <select id="lopt-strip-pattern" className="lopt-input" data-testid="lopt-strip-pattern" value={stripLook?.patternId || ''}
                          onChange={event => setStripPattern(event.target.value)}>
                    <option value="">{stripInLayer ? 'None, plays with its layer' : 'None, plays on its own'}</option>
                    {REAL_PATTERNS.map(pattern => <option key={pattern.id} value={pattern.id}>{pattern.label}</option>)}
                  </select>

                  <span className="lopt-label">Look</span>
                  <div className="lopt-sliders">
                    <LookSliders prefix="lopt" look={stripLook} disabled={!stripLook} testIds={false} onChange={changeStripLook}/>
                  </div>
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

        {error && <p className="lopt-error" role="alert">{error}</p>}

        <div className="lopt-foot">
          <button type="button" className="btn primary" data-testid="lopt-done" onClick={() => dialogRef.current?.close()}>Done</button>
        </div>
      </div>
    </dialog>
  );
}
