import { useEffect, useRef } from 'react';
import { PlacedLookControl } from '../modes/PlacedLookControl.jsx';

// Placed look options: the same modal box as Swatch options, opened by Edit in
// the Pattern panel or a double-click on a placed swatch. The body is the whole
// placed look control, unchanged, so the dials, Save as a look and Show it on
// the lights are the ones the Advanced inspector has. The box sits at the right,
// over the side panel, with no dimming, so the artwork stays in view while the
// dials turn. Done and Escape close it.
// With `overlay` ({ look, onChange, title }) the box edits that overlay's
// picture instead of the placed look try-out.
export function PlacedOptions({ strips, hidden, symmetry, compiledWiring, artworkCentre, onClose, overlay = null }) {
  const dialogRef = useRef(null);

  // Open modally once, on mount; the native dialog handles Escape and focus.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => { if (dialog?.open) dialog.close(); };
  }, []);

  return (
    <dialog ref={dialogRef} className="lopt lopt-placed" data-placement="side" data-testid="placed-options-dialog" aria-labelledby="plopt-title"
            onClose={onClose} onCancel={() => { /* Escape closes it; the close event follows. */ }}
            onClick={event => { if (event.target === dialogRef.current) dialogRef.current.close(); }}>
      <div className="lopt-card">
        <h2 id="plopt-title" className="lopt-title">{overlay?.title || 'Placed look options'}</h2>
        <div className="lopt-placed-body">
          <PlacedLookControl strips={strips} hidden={hidden} symmetry={symmetry} compiledWiring={compiledWiring} artworkCentre={artworkCentre}
                             overlay={overlay}/>
        </div>
        <div className="lopt-foot">
          <button type="button" className="btn primary" data-testid="placed-options-done" onClick={() => dialogRef.current?.close()}>Done</button>
        </div>
      </div>
    </dialog>
  );
}
