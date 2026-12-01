// The whole dragged row, following the pointer: a copy of the row as it was when it lifted, the
// same width and height, held by the same spot the pointer grabbed. While the pointer is over the
// list it keeps to the list's column and only moves up and down, like a card being re-ordered;
// carried off the list (onto the artwork, say) it follows the pointer freely. `slot` is where it
// will land, drawn in the gap the other rows open. Several rows show the first with a count. A
// drag with no picture of its row (the row left the page) shows the text label.
const COLUMN_REACH_PX = 28;

export function RowDragGhost({ drag, slot = null, children = null }) {
  const origin = drag?.origin;
  const many = drag.ids.length > 1;
  if (!origin) {
    return (
      <div className={`lyr-ghost${drag.allowed ? '' : ' is-blocked'}`} style={{ left: drag.x, top: drag.y }} aria-hidden="true">
        {drag.label}{many ? ` +${drag.ids.length - 1}` : ''}
        {children}
      </div>
    );
  }
  const inColumn = Number.isFinite(origin.left) && drag.x >= origin.left - COLUMN_REACH_PX && drag.x <= origin.left + origin.width + COLUMN_REACH_PX;
  const left = inColumn ? origin.left : drag.x - origin.offsetX;
  return (
    <>
      {slot && drag.allowed && (
        <div className="lyr-drop-slot" data-testid="row-drop-slot" aria-hidden="true"
             style={{ left: slot.left, top: slot.top, width: slot.width, height: slot.height }}/>
      )}
      <div className={`lyr-row-ghost${drag.allowed ? '' : ' is-blocked'}${inColumn ? ' is-in-column' : ''}`} data-testid="row-drag-ghost" aria-hidden="true"
           style={{ left, top: drag.y - origin.offsetY, width: origin.width, height: origin.height }}>
        <div className="lyr-row-ghost-body" dangerouslySetInnerHTML={{ __html: origin.html }}/>
        {many && <span className="lyr-row-ghost-count" data-testid="row-drag-count">{drag.ids.length}</span>}
        {children}
      </div>
    </>
  );
}
