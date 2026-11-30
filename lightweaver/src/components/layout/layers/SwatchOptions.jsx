import { useEffect, useRef, useState } from 'react';
import { duplicateSwatch, removeSwatch, swatchOf, swatchUsage, updateSwatch } from '../../../lib/groupings.js';
import { REAL_PATTERN_BY_ID } from '../../../v3/v3-data.js';
import { LookSliders } from './PatternPanel.jsx';

// Swatch options: a small modal like Layer options, opened by double-clicking a
// swatch. A swatch is global, like a global swatch in Illustrator: its speed,
// brightness and hue are stored once, and every layer and strip using it follows.
// Duplicate makes an independent variant. Changes apply as they are made; Done
// and Escape close it.

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

// "Aurora copy", then "Aurora copy 2": the pattern's own label, not its id.
function uniqueCopyName(state, base) {
  const taken = new Set(Object.values(state.swatches || {}).map(entry => entry.name).filter(Boolean));
  let name = `${base} copy`;
  for (let n = 2; taken.has(name); n += 1) name = `${base} copy ${n}`;
  return name;
}

export function SwatchOptions({ groupings, update, swatchId, onSwitch, onClose }) {
  const dialogRef = useRef(null);
  const nameRef = useRef(null);
  const focusName = useRef(false);
  const swatch = swatchOf(groupings, swatchId);
  const pattern = swatch ? REAL_PATTERN_BY_ID.get(swatch.patternId) : null;
  const gone = !swatch || !pattern;
  const [draft, setDraft] = useState(swatch?.name || '');

  // Open modally once, on mount; the native dialog handles Escape and focus.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => { if (dialog?.open) dialog.close(); };
  }, []);
  // The swatch was removed from somewhere else: nothing to show.
  useEffect(() => { if (gone) onClose(); }, [gone]); // eslint-disable-line react-hooks/exhaustive-deps
  // The name field follows the swatch shown, and takes focus after a Duplicate.
  useEffect(() => {
    setDraft(swatch?.name || '');
  }, [swatchId]); // eslint-disable-line react-hooks/exhaustive-deps
  // After a Duplicate the new name is selected, ready to type over. Checked on
  // every render because the field only exists once the new swatch has arrived.
  useEffect(() => {
    if (!focusName.current || !nameRef.current || nameRef.current.value !== (swatch?.name || '')) return;
    focusName.current = false;
    nameRef.current.focus();
    nameRef.current.select();
  });
  if (gone) return null;

  const usage = swatchUsage(groupings, swatch.id);
  const label = swatch.custom ? swatch.name : pattern.label;
  const usageLine = usage.layers + usage.strips === 0
    ? 'Not used yet.'
    : `Used by ${plural(usage.layers, 'layer')} and ${plural(usage.strips, 'strip')}. A change here changes all of them.`;
  const duration = Math.min(40, Math.max(0.6, 8 / Math.max(0.05, swatch.speed)));
  const degrees = (swatch.hueShift / 255) * 360;

  const rename = value => {
    setDraft(value);
    if (swatch.custom && value.trim()) update(current => updateSwatch(current, swatch.id, { name: value.trim() }));
  };
  const duplicate = () => {
    update(current => {
      const made = duplicateSwatch(current, swatch.id, uniqueCopyName(current, label));
      if (made.swatchId) { focusName.current = true; onSwitch(made.swatchId); }
      return made.state;
    });
  };
  const reset = () => update(current => removeSwatch(current, swatch.id));
  const remove = () => {
    if (usage.layers + usage.strips > 0
      && !window.confirm(`Delete "${swatch.name}"? ${plural(usage.layers, 'layer')} and ${plural(usage.strips, 'strip')} using it go back to ${pattern.label}.`)) return;
    update(current => removeSwatch(current, swatch.id));
  };

  return (
    <dialog ref={dialogRef} className="lopt" data-testid="swatch-options-dialog" aria-labelledby="swopt-title"
            onClose={onClose} onCancel={() => { /* Escape closes it; the close event follows. */ }}
            onClick={event => { if (event.target === dialogRef.current) dialogRef.current.close(); }}>
      <div className="lopt-card">
        <h2 id="swopt-title" className="lopt-title">Swatch options</h2>

        <div className="lopt-grid">
          <label className="lopt-label" htmlFor="swopt-name">Name</label>
          {swatch.custom
            ? <input id="swopt-name" ref={nameRef} className="lopt-input" type="text" value={draft} aria-label="Name" data-testid="swatch-name"
                     onChange={event => rename(event.target.value)}
                     onBlur={() => { if (!draft.trim()) setDraft(swatch.name); }}
                     onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); } }}/>
            : <span id="swopt-name" className="lopt-static" data-testid="swatch-name">{pattern.label}</span>}

          <span className="lopt-label">Preview</span>
          <div className="ptn-preview lopt-preview" data-testid="swatch-preview">
            <div className="ptn-preview-fill" aria-hidden="true" style={{
              background: `linear-gradient(90deg, ${[...pattern.pal, ...pattern.pal].join(', ')})`,
              animationDuration: `${duration}s`,
              filter: `brightness(${swatch.brightness}) hue-rotate(${degrees}deg)`,
            }}/>
            <span className="ptn-name">{label}</span>
          </div>

          <span className="lopt-label">Look</span>
          <div className="lopt-sliders">
            <LookSliders prefix="lopt" look={swatch} testIds={false}
                         onChange={change => update(current => updateSwatch(current, swatch.id, change))}/>
          </div>
        </div>

        <div className="lopt-section">
          <p className="lopt-help lopt-help-first" data-testid="swatch-usage">{usageLine}</p>
          <div className="lopt-buttons">
            <button type="button" className="btn" data-testid="swatch-duplicate" onClick={duplicate}>Duplicate</button>
            {!swatch.custom && swatch.changed && <button type="button" className="btn" data-testid="swatch-reset" onClick={reset}>Reset</button>}
            {swatch.custom && <button type="button" className="btn" data-testid="swatch-delete" onClick={remove}>Delete</button>}
          </div>
        </div>

        <div className="lopt-foot">
          <button type="button" className="btn primary" data-testid="swatch-done" onClick={() => dialogRef.current?.close()}>Done</button>
        </div>
      </div>
    </dialog>
  );
}
