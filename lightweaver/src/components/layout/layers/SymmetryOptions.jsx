import { useEffect, useRef, useState } from 'react';
import { SymmetryControl } from '../modes/DrawModePanel.jsx';
import { useSymmetryReadout } from '../canvas/mirrorEcho.js';
import { sideFlipped } from '../../../lib/pieceSymmetry.js';
import { displayStripName } from '../../../lib/stripLabels.js';
import { sideTint } from '../shared/sideTints.js';
import { usePointerDrag } from './usePointerDrag.js';

// Symmetry options: the same side box as Placed look options, opened from the
// Symmetry button in the Arrange footer, the arrangement menu, or "Choose
// sides myself" on the artwork. The top is the Symmetry control. Below it, once
// symmetry is on, each side lists its strips in the order the pattern flows,
// then the strips that play on their own. The inspector still works out the
// problems, the best guess and every move (wiringActionsRef.current.symmetry),
// so there is one set of rules.
//
// A strip moves with its Side select, or by dragging its row onto a side or
// between two rows. With a row focused, Alt+Up and Alt+Down change its place in
// the flow.
export function SymmetryOptions({ symmetry, strips = [], sectionFamilies = [], actionsRef, onClose }) {
  const dialogRef = useRef(null);
  const bodyRef = useRef(null);
  const { problems, guess } = useSymmetryReadout();
  const [error, setError] = useState('');
  // The actions read the project as it is now; ask for a fresh read after one runs.
  const [, setTick] = useState(0);
  const refresh = () => {
    setTick(count => count + 1);
    window.requestAnimationFrame(() => setTick(count => count + 1));
  };
  const edit = actionsRef?.current?.symmetry || {};

  // Open modally once, on mount; the native dialog handles Escape and focus.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => { if (dialog?.open) dialog.close(); };
  }, []);

  const stripById = new Map(strips.map(strip => [strip.id, strip]));
  const nameOf = id => (stripById.get(id) ? displayStripName(stripById.get(id), sectionFamilies) : id);
  const inSide = new Set((symmetry?.sides || []).flatMap(side => side.stripIds));
  const ownIds = strips.map(strip => strip.id).filter(id => !inSide.has(id));
  const sideOf = id => (symmetry?.sides || []).find(side => side.stripIds.includes(id))?.id || null;

  const refocus = id => window.requestAnimationFrame(() => {
    bodyRef.current?.querySelector(`[data-sym-row="${CSS.escape(id)}"]`)?.focus();
  });
  const moveTo = (id, sideId, index) => {
    setError(edit.moveToSide?.(id, sideId, index) || '');
    refresh();
  };
  const step = (id, delta) => {
    const sideId = sideOf(id);
    if (!sideId) return;
    setError(edit.step?.(id, sideId, delta) || '');
    refresh();
    refocus(id);
  };

  const { drag, handlers } = usePointerDrag({
    disabled: !symmetry,
    getScroller: () => bodyRef.current,
    resolve: (kind, ids, x, y) => {
      const element = document.elementFromPoint(x, y);
      if (!element || !bodyRef.current?.contains(element)) return null;
      const row = element.closest('[data-sym-row]');
      const group = element.closest('[data-sym-group]');
      if (!group) return null;
      const sideId = group.dataset.symGroup || null;
      if (row && row.dataset.symRow !== ids[0]) {
        const box = row.getBoundingClientRect();
        const before = (y - box.top) / (box.height || 1) < 0.5;
        return { sideId, targetId: row.dataset.symRow, mode: before ? 'before' : 'after' };
      }
      return { sideId, targetId: null, mode: 'into' };
    },
    allows: (kind, ids, drop) => {
      const id = ids[0];
      if (drop.sideId && drop.sideId !== sideOf(id) && edit.blockReason?.(id)) return false;
      return true;
    },
    commit: (kind, ids, drop) => {
      const id = ids[0];
      let index;
      if (drop.sideId && drop.targetId) {
        const side = symmetry.sides.find(item => item.id === drop.sideId);
        const at = side ? side.stripIds.indexOf(drop.targetId) : -1;
        if (at >= 0) index = drop.mode === 'before' ? at : at + 1;
      }
      moveTo(id, drop.sideId, index);
    },
  });

  const mark = (id) => (drag?.allowed && drag.drop?.targetId === id ? drag.drop.mode : undefined);
  const groupMark = sideId => (drag?.allowed && drag.drop?.mode === 'into' && (drag.drop.sideId || null) === sideId ? 'into' : undefined);

  const row = (id, sideId, position, count) => {
    const reason = edit.blockReason?.(id) || '';
    return (
      <div key={id} className={`lyr-row lopt-sym-row${drag?.ids.includes(id) ? ' is-lifted' : ''}`} tabIndex={0}
           data-sym-row={id} data-drop={mark(id)} data-testid={`symmetry-row-${id}`}
           title={`${nameOf(id)}. Drag to another side, or use Alt with the arrow keys to change its place.`}
           {...handlers('strip', [id], nameOf(id))}
           onKeyDown={event => {
             if (event.target !== event.currentTarget || !event.altKey) return;
             if (event.key === 'ArrowUp') { event.preventDefault(); step(id, -1); }
             if (event.key === 'ArrowDown') { event.preventDefault(); step(id, 1); }
           }}>
        <span className="lopt-sym-n" aria-hidden="true">{sideId ? position : ''}</span>
        <span className="lyr-name">{nameOf(id)}</span>
        <select className="lopt-input lopt-sym-select" data-no-drag data-testid={`symmetry-side-of-${id}`}
                aria-label={`Side of ${nameOf(id)}`} title={reason || undefined} value={sideId || ''}
                onChange={event => moveTo(id, event.target.value || null)}>
          {(symmetry?.sides || []).map(side => (
            <option key={side.id} value={side.id} disabled={Boolean(reason) && sideId !== side.id}>{side.label}</option>
          ))}
          <option value="">On its own</option>
        </select>
        {sideId && count > 1 && <span className="lopt-sym-order" data-no-drag>
          <button type="button" className="lyr-icon" aria-label={`Move ${nameOf(id)} earlier in ${symmetry.sides.find(side => side.id === sideId)?.label}`}
                  data-testid={`symmetry-up-${id}`} disabled={position <= 1} onClick={() => step(id, -1)}>&#8593;</button>
          <button type="button" className="lyr-icon" aria-label={`Move ${nameOf(id)} later in ${symmetry.sides.find(side => side.id === sideId)?.label}`}
                  data-testid={`symmetry-down-${id}`} disabled={position >= count} onClick={() => step(id, 1)}>&#8595;</button>
        </span>}
      </div>
    );
  };

  return (
    <dialog ref={dialogRef} className="lopt lopt-symmetry" data-placement="side" data-testid="symmetry-options-dialog" aria-labelledby="symopt-title"
            onClose={onClose} onCancel={() => { /* Escape closes it; the close event follows. */ }}
            onClick={event => { if (event.target === dialogRef.current) dialogRef.current.close(); }}>
      <div className="lopt-card">
        <h2 id="symopt-title" className="lopt-title">Symmetry options</h2>
        <div className="lopt-symmetry-body" ref={bodyRef}>
          <SymmetryControl symmetry={symmetry} problems={problems} guess={guess}
                           onChooseFold={fold => actionsRef?.current?.symmetry?.choose?.(fold)}/>
          {symmetry ? (
            <div className="lopt-sym-sides" data-testid="symmetry-sides">
              {symmetry.sides.map((side, index) => {
                const flipped = sideFlipped(symmetry, index);
                const turning = symmetry.sides.filter((_, at) => at % 2 === 1).map(item => item.label).join(' and ');
                return (
                  <section key={side.id} className="lopt-sym-side" style={{ '--side-tint': sideTint(index) }}
                           data-sym-group={side.id} data-drop={groupMark(side.id)} data-testid={`symmetry-side-${side.id}`}
                           aria-label={side.label}>
                    <div className="lopt-sym-head">
                      <span className="lopt-sym-name">{side.label}</span>
                      {index % 2 === 1 && <>
                        <span className="lopt-sym-state">{flipped ? 'Mirror image' : 'Same direction'}</span>
                        <button type="button" className="btn" data-testid={`symmetry-flip-${side.id}`} aria-label={`Flip ${turning}`}
                                title={`Turns ${turning} over, so it plays ${flipped ? 'the same way round as' : 'as a mirror image of'} ${symmetry.sides[0]?.label || 'Side 1'}.`}
                                onClick={() => { setError(edit.flip?.() || ''); refresh(); }}>Flip</button>
                      </>}
                    </div>
                    {side.stripIds.length
                      ? side.stripIds.map((id, at) => row(id, side.id, at + 1, side.stripIds.length))
                      : <p className="lopt-sym-empty">No strips yet. Drag one here, or use a strip's Side.</p>}
                  </section>
                );
              })}
              {(ownIds.length > 0 || drag) && (
                <section className="lopt-sym-side is-own" data-sym-group="" data-drop={groupMark(null)} data-testid="symmetry-side-own" aria-label="On its own">
                  <div className="lopt-sym-head"><span className="lopt-sym-name">On its own</span></div>
                  {ownIds.length
                    ? ownIds.map(id => row(id, null, 0, 0))
                    : <p className="lopt-sym-empty">Drop here to play on its own.</p>}
                </section>
              )}
            </div>
          ) : null}
          {error && <p className="lopt-error lopt-sym-error" role="alert" data-testid="symmetry-error">{error}</p>}
        </div>
        <div className="lopt-foot">
          <button type="button" className="btn primary" data-testid="symmetry-options-done" onClick={() => dialogRef.current?.close()}>Done</button>
        </div>
      </div>
      {drag && <div className={`lyr-ghost${drag.allowed ? '' : ' is-blocked'}`} style={{ left: drag.x, top: drag.y }} aria-hidden="true">{drag.label}</div>}
    </dialog>
  );
}
