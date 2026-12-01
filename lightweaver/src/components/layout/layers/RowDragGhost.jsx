// The whole dragged row, following the pointer: a copy of the row as it was when it lifted, the
// same width and height, held by the same spot the pointer grabbed. Several rows show the first
// with a count. A drag with no picture of its row (the row left the page) shows the text label.
export function RowDragGhost({ drag, children = null }) {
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
  return (
    <div className={`lyr-row-ghost${drag.allowed ? '' : ' is-blocked'}`} data-testid="row-drag-ghost" aria-hidden="true"
         style={{ left: drag.x - origin.offsetX, top: drag.y - origin.offsetY, width: origin.width, height: origin.height }}>
      <div className="lyr-row-ghost-body" dangerouslySetInnerHTML={{ __html: origin.html }}/>
      {many && <span className="lyr-row-ghost-count" data-testid="row-drag-count">{drag.ids.length}</span>}
      {children}
    </div>
  );
}
