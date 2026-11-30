import { useEffect, useRef, useState } from 'react';

const DRAG_START_PX = 6;
const HOVER_OPEN_MS = 600;
const EDGE_PX = 24;
const SCROLL_MAX_PX = 14;

// The nearest ancestor that really scrolls (the tree box, or the column around it).
function scrollParentOf(element) {
  for (let node = element; node && node !== document.body; node = node.parentElement) {
    const overflow = window.getComputedStyle(node).overflowY;
    if ((overflow === 'auto' || overflow === 'scroll') && node.scrollHeight > node.clientHeight) return node;
  }
  return null;
}

// One pointer drag: lifts after a few pixels, asks `resolve` what is under the
// pointer, `allows` whether that is a real move, and hands the drop to `commit`
// on release. The click that ends a drag is swallowed.
//
// Like Illustrator's Layers panel:
// - `mods` ({ alt }) tells `allows` and `commit` whether Option/Alt is held.
// - `hoverKey(drop)` names something worth opening; holding the pointer there for
//   600ms calls `onHoverOpen(key)`.
// - Escape cancels the drag and changes nothing.
// - Within 24px of the top or bottom of the scrolling box, the box scrolls.
export function usePointerDrag({ resolve, allows, commit, hoverKey, onHoverOpen, getScroller, disabled = false }) {
  const [drag, setDrag] = useState(null); // { kind, ids, label, x, y, drop, allowed, alt }
  const ref = useRef(null);
  const suppressClickRef = useRef(false);
  const live = useRef({});
  live.current = { resolve, allows, commit, hoverKey, onHoverOpen, getScroller };
  const hover = useRef({ key: null, timer: 0 });
  const dragging = Boolean(drag);

  const clearHover = () => {
    window.clearTimeout(hover.current.timer);
    hover.current = { key: null, timer: 0 };
  };

  // Works out what is under the pointer now and publishes it.
  const refresh = current => {
    const mods = { alt: current.alt };
    const drop = live.current.resolve(current.kind, current.ids, current.x, current.y);
    const allowed = Boolean(drop) && live.current.allows(current.kind, current.ids, drop, mods);
    setDrag({ kind: current.kind, ids: current.ids, label: current.label, x: current.x, y: current.y, drop, allowed, alt: current.alt });
    const key = drop && live.current.hoverKey ? live.current.hoverKey(drop) : null;
    if (key !== hover.current.key) {
      clearHover();
      if (key) {
        hover.current = {
          key,
          timer: window.setTimeout(() => {
            hover.current.timer = 0;
            live.current.onHoverOpen?.(key);
          }, HOVER_OPEN_MS),
        };
      }
    }
  };

  const begin = (event, kind, ids, label) => {
    if (event.button !== 0 || disabled || !ids.length) return;
    if (event.target.closest?.('input, [data-no-drag]')) return;
    ref.current = {
      kind, ids, label, startX: event.clientX, startY: event.clientY, x: event.clientX, y: event.clientY,
      active: false, cancelled: false, alt: event.altKey, scroller: null, pointerId: event.pointerId, element: event.currentTarget,
    };
  };
  const move = event => {
    const current = ref.current;
    if (!current || current.pointerId !== event.pointerId || current.cancelled) return;
    if (!current.active) {
      if (Math.hypot(event.clientX - current.startX, event.clientY - current.startY) < DRAG_START_PX) return;
      current.active = true;
      current.scroller = scrollParentOf(live.current.getScroller?.());
      try { current.element.setPointerCapture(event.pointerId); } catch { /* Pointer already gone. */ }
    }
    current.x = event.clientX;
    current.y = event.clientY;
    current.alt = event.altKey;
    refresh(current);
  };
  const end = (event, cancelled = false) => {
    const current = ref.current;
    if (!current || current.pointerId !== event.pointerId) return;
    ref.current = null;
    clearHover();
    if (!current.active) return;
    suppressClickRef.current = true;
    window.setTimeout(() => { suppressClickRef.current = false; }, 0);
    if (!cancelled && !current.cancelled) {
      const mods = { alt: event.altKey };
      const drop = live.current.resolve(current.kind, current.ids, event.clientX, event.clientY);
      if (drop && live.current.allows(current.kind, current.ids, drop, mods)) live.current.commit(current.kind, current.ids, drop, mods);
    }
    setDrag(null);
  };

  // While a row is held: Escape cancels, Alt shows the duplicate badge, the box scrolls at its edges.
  useEffect(() => {
    if (!dragging) return undefined;
    const onKey = event => {
      const current = ref.current;
      if (!current?.active || current.cancelled) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        current.cancelled = true;
        clearHover();
        setDrag(null);
      } else if (event.key === 'Alt') {
        current.alt = event.type === 'keydown';
        refresh(current);
      }
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('keyup', onKey, true);
    let frame = 0;
    const tick = () => {
      frame = window.requestAnimationFrame(tick);
      const current = ref.current;
      const scroller = current?.scroller;
      if (!current?.active || current.cancelled || !scroller) return;
      const box = scroller.getBoundingClientRect();
      if (current.x < box.left - EDGE_PX || current.x > box.right + EDGE_PX) return;
      const top = Math.max(box.top, 0);
      const bottom = Math.min(box.bottom, window.innerHeight);
      let step = 0;
      if (current.y < top + EDGE_PX) step = -SCROLL_MAX_PX * Math.min(1, (top + EDGE_PX - current.y) / EDGE_PX);
      else if (current.y > bottom - EDGE_PX) step = SCROLL_MAX_PX * Math.min(1, (current.y - (bottom - EDGE_PX)) / EDGE_PX);
      if (!step) return;
      const before = scroller.scrollTop;
      scroller.scrollTop = before + (step < 0 ? Math.min(step, -1) : Math.max(step, 1));
      // The rows moved under a still pointer, so what is under it changes.
      if (scroller.scrollTop !== before) refresh(current);
    };
    frame = window.requestAnimationFrame(tick);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('keyup', onKey, true);
      window.cancelAnimationFrame(frame);
    };
  }, [dragging]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => () => window.clearTimeout(hover.current.timer), []);

  const handlers = (kind, idsFor, label) => ({
    onPointerDown: event => begin(event, kind, typeof idsFor === 'function' ? idsFor() : idsFor, label),
    onPointerMove: move,
    onPointerUp: event => end(event),
    onPointerCancel: event => end(event, true),
  });
  return { drag, handlers, suppressClickRef };
}
