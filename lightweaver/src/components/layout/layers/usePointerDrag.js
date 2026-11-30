import { useRef, useState } from 'react';

const DRAG_START_PX = 6;

// One pointer drag: lifts after a few pixels, asks `resolve` what is under the
// pointer, `allows` whether that is a real move, and hands the drop to `commit`
// on release. The click that ends a drag is swallowed.
export function usePointerDrag({ resolve, allows, commit, disabled = false }) {
  const [drag, setDrag] = useState(null); // { kind, ids, label, x, y, drop, allowed }
  const ref = useRef(null);
  const suppressClickRef = useRef(false);
  const live = useRef({});
  live.current = { resolve, allows, commit };
  const begin = (event, kind, ids, label) => {
    if (event.button !== 0 || disabled) return;
    if (event.target.closest?.('input, [data-no-drag]')) return;
    ref.current = { kind, ids, label, startX: event.clientX, startY: event.clientY, active: false, pointerId: event.pointerId, element: event.currentTarget };
  };
  const move = event => {
    const current = ref.current;
    if (!current || current.pointerId !== event.pointerId) return;
    if (!current.active) {
      if (Math.hypot(event.clientX - current.startX, event.clientY - current.startY) < DRAG_START_PX) return;
      current.active = true;
      try { current.element.setPointerCapture(event.pointerId); } catch { /* Pointer already gone. */ }
    }
    const drop = live.current.resolve(current.kind, current.ids, event.clientX, event.clientY);
    const allowed = Boolean(drop) && live.current.allows(current.kind, current.ids, drop);
    setDrag({ kind: current.kind, ids: current.ids, label: current.label, x: event.clientX, y: event.clientY, drop, allowed });
  };
  const end = (event, cancelled = false) => {
    const current = ref.current;
    if (!current || current.pointerId !== event.pointerId) return;
    ref.current = null;
    if (!current.active) return;
    suppressClickRef.current = true;
    window.setTimeout(() => { suppressClickRef.current = false; }, 0);
    if (!cancelled) {
      const drop = live.current.resolve(current.kind, current.ids, event.clientX, event.clientY);
      if (drop && live.current.allows(current.kind, current.ids, drop)) live.current.commit(current.kind, current.ids, drop);
    }
    setDrag(null);
  };
  const handlers = (kind, idsFor, label) => ({
    onPointerDown: event => begin(event, kind, typeof idsFor === 'function' ? idsFor() : idsFor, label),
    onPointerMove: move,
    onPointerUp: event => end(event),
    onPointerCancel: event => end(event, true),
  });
  return { drag, handlers, suppressClickRef };
}
