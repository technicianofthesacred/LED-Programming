import { useEffect, useRef } from 'react';
import { SymmetryControl } from '../modes/DrawModePanel.jsx';
import { useSymmetryReadout } from '../canvas/mirrorEcho.js';

// Symmetry options: the same side box as Placed look options, opened from the
// Symmetry button in the Arrange footer or the arrangement menu. The body is the
// Symmetry control the Advanced inspector used to carry, unchanged: the inspector
// still works out the problems and the best guess and still makes the choice
// (wiringActionsRef.current.symmetry.choose), so there is one set of rules.
// The lists of which strip is on which side stay in Advanced for now.
export function SymmetryOptions({ symmetry, actionsRef, onOpenAdvanced, onClose }) {
  const dialogRef = useRef(null);
  const { problems, guess } = useSymmetryReadout();

  // Open modally once, on mount; the native dialog handles Escape and focus.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => { if (dialog?.open) dialog.close(); };
  }, []);

  return (
    <dialog ref={dialogRef} className="lopt lopt-symmetry" data-placement="side" data-testid="symmetry-options-dialog" aria-labelledby="symopt-title"
            onClose={onClose} onCancel={() => { /* Escape closes it; the close event follows. */ }}
            onClick={event => { if (event.target === dialogRef.current) dialogRef.current.close(); }}>
      <div className="lopt-card">
        <h2 id="symopt-title" className="lopt-title">Symmetry options</h2>
        <div className="lopt-symmetry-body">
          <SymmetryControl symmetry={symmetry} problems={problems} guess={guess}
                           onChooseFold={fold => actionsRef?.current?.symmetry?.choose?.(fold)}/>
          <p className="lopt-symmetry-hint">
            Sides are shown on the artwork. To move a strip to another side, use Advanced for now.{' '}
            <button type="button" className="ptn-text-button" data-testid="symmetry-open-advanced"
                    onClick={() => { onOpenAdvanced?.(); dialogRef.current?.close(); }}>Open Advanced</button>
          </p>
        </div>
        <div className="lopt-foot">
          <button type="button" className="btn primary" data-testid="symmetry-options-done" onClick={() => dialogRef.current?.close()}>Done</button>
        </div>
      </div>
    </dialog>
  );
}
