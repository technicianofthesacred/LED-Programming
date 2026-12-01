import { useEffect, useRef, useState, useLayoutEffect } from 'react';

const DRAG_START_PX = 6;
const HOVER_OPEN_MS = 600;
const EDGE_PX = 24;
const SCROLL_MAX_PX = 14;
const HOLD_MS = 350;
const HOLD_SLOP_PX = 8;

// A finger or pen picks a row up by pressing and holding, because a plain drag is a scroll.
// startTouchHold arms that for one pointerdown. Within 8px for 350ms calls `onHold`; moving
// further first abandons the hold (the list scrolls natively). From the moment it holds, the
// element takes no touch-action and touchmove is cancelled so nothing scrolls under the
// finger, the context menu and text selection are blocked, and the element is marked
// data-held. `stop()` undoes all of it and is safe to call any number of times.
// Returns null for a mouse, a second finger, or a press that starts on a control.
export function startTouchHold(event, onHold, holdMs = HOLD_MS) {
  if (event.pointerType === 'mouse' || event.isPrimary === false) return null;
  if (event.target.closest?.('input, [data-no-drag]')) return null;
  const element = event.currentTarget;
  const hold = { held: false, moved: false, abandoned: false, startX: event.clientX, startY: event.clientY, timer: 0 };
  const stopScroll = touchEvent => { if (touchEvent.cancelable) touchEvent.preventDefault(); };
  const stopMenu = menuEvent => { menuEvent.preventDefault(); menuEvent.stopPropagation(); };
  let previousTouchAction = null;
  window.addEventListener('contextmenu', stopMenu, true);
  hold.timer = window.setTimeout(() => {
    hold.timer = 0;
    hold.held = true;
    if (element?.isConnected) {
      element.dataset.held = 'true';
      previousTouchAction = element.style.touchAction;
      element.style.touchAction = 'none';
    }
    document.addEventListener('touchmove', stopScroll, { passive: false, capture: true });
    try { navigator.vibrate?.(8); } catch { /* No haptics here. */ }
    onHold();
  }, holdMs);
  // Where is the finger now: 'pending' (still deciding), 'abandoned' (it is a scroll) or 'held'.
  hold.track = (x, y) => {
    const far = Math.hypot(x - hold.startX, y - hold.startY) > HOLD_SLOP_PX;
    if (!hold.held) {
      if (!far) return 'pending';
      hold.abandoned = true;
      hold.stop();
      return 'abandoned';
    }
    if (far) hold.moved = true;
    return 'held';
  };
  hold.stop = () => {
    window.clearTimeout(hold.timer);
    hold.timer = 0;
    window.removeEventListener('contextmenu', stopMenu, true);
    document.removeEventListener('touchmove', stopScroll, { capture: true });
    if (element) {
      delete element.dataset.held;
      if (previousTouchAction !== null) element.style.touchAction = previousTouchAction;
      previousTouchAction = null;
    }
  };
  return hold;
}

// A picture of the row being dragged, for a ghost that is the whole row: its markup with every
// identifier and hit-test attribute taken out (so tests and elementFromPoint never meet a second
// copy), and where the pointer sits inside it so the row does not jump when it lifts.
const GHOST_STRIP_ATTRIBUTES = /^(id|for|tabindex|data-testid|data-layer-.*|data-wire-.*|data-swipe-.*|data-drop|data-pattern.*|data-held|data-mirror-partner)$/;
export function captureRowOrigin(element, pointerX, pointerY) {
  if (!element?.isConnected || typeof element.cloneNode !== 'function') return null;
  const box = element.getBoundingClientRect();
  if (!(box.width > 0) || !(box.height > 0)) return null;
  const clone = element.cloneNode(true);
  for (const node of [clone, ...clone.querySelectorAll('*')]) {
    for (const name of [...node.getAttributeNames()]) if (GHOST_STRIP_ATTRIBUTES.test(name)) node.removeAttribute(name);
    node.classList?.remove('is-lifted');
    if (node.tagName === 'INPUT' || node.tagName === 'BUTTON' || node.tagName === 'SELECT') node.setAttribute('tabindex', '-1');
  }
  return {
    html: clone.outerHTML,
    left: box.left,
    width: box.width,
    height: box.height,
    offsetX: Math.max(0, Math.min(box.width, pointerX - box.left)),
    offsetY: Math.max(0, Math.min(box.height, pointerY - box.top)),
  };
}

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
// With a finger or pen the row is picked up by holding (see startTouchHold). A hold that is
// released without moving calls `onHoldRelease(element, event)` instead of dropping.
// `drag.origin` ({ html, width, height, offsetX, offsetY }) is a picture of the dragged row for a
// whole-row ghost, or null; callers that only want a text label can ignore it.
export function usePointerDrag({ resolve, allows, commit, hoverKey, onHoverOpen, onHoldRelease, getScroller, disabled = false }) {
  const [drag, setDrag] = useState(null); // { kind, ids, label, x, y, drop, allowed, alt }
  const ref = useRef(null);
  const suppressClickRef = useRef(false);
  const live = useRef({});
  live.current = { resolve, allows, commit, hoverKey, onHoverOpen, onHoldRelease, getScroller };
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
    setDrag({ kind: current.kind, ids: current.ids, label: current.label, x: current.x, y: current.y, drop, allowed, alt: current.alt, origin: current.origin || null });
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
    ref.current?.hold?.stop();
    const current = {
      kind, ids, label, startX: event.clientX, startY: event.clientY, x: event.clientX, y: event.clientY,
      active: false, cancelled: false, alt: event.altKey, scroller: null, pointerId: event.pointerId, element: event.currentTarget, hold: null, origin: null,
    };
    ref.current = current;
    // A finger lifts the row where it was held, once the hold completes.
    current.hold = startTouchHold(event, () => {
      if (ref.current !== current || current.cancelled) return;
      current.active = true;
      current.origin = captureRowOrigin(current.element, current.startX, current.startY);
      current.scroller = scrollParentOf(live.current.getScroller?.());
      try { current.element.setPointerCapture(current.pointerId); } catch { /* Pointer already gone. */ }
      refresh(current);
    });
  };
  const move = event => {
    const current = ref.current;
    if (!current || current.pointerId !== event.pointerId || current.cancelled) return;
    if (current.hold) {
      const state = current.hold.track(event.clientX, event.clientY);
      if (state === 'abandoned') { ref.current = null; return; }
      if (state === 'pending') return;
    }
    if (!current.active) {
      if (Math.hypot(event.clientX - current.startX, event.clientY - current.startY) < DRAG_START_PX) return;
      current.active = true;
      current.origin = captureRowOrigin(current.element, current.startX, current.startY);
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
    const hold = current.hold;
    hold?.stop();
    if (!current.active) return;
    suppressClickRef.current = true;
    window.setTimeout(() => { suppressClickRef.current = false; }, hold ? 120 : 0);
    // Held and lifted without moving: that opens the row's menu, it is not a drop.
    if (hold && !hold.moved) {
      setDrag(null);
      if (!cancelled && !current.cancelled) live.current.onHoldRelease?.(current.element, event);
      return;
    }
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

  useEffect(() => () => {
    window.clearTimeout(hover.current.timer);
    ref.current?.hold?.stop();
  }, []);

  const handlers = (kind, idsFor, label) => ({
    onPointerDown: event => begin(event, kind, typeof idsFor === 'function' ? idsFor() : idsFor, label),
    onPointerMove: move,
    onPointerUp: event => end(event),
    onPointerCancel: event => end(event, true),
  });
  return { drag, handlers, suppressClickRef };
}

// How far each row slides while a row is carried over the list, from the rows'
// heights alone: the rows after the carried ones close up, and the rows from the
// landing place on move down to open a gap for them. `rows` is the list in
// order, each { height, lifted, drop } with `drop` 'before' or 'after' on the
// one row the carried rows would land beside. Returns one shift per row, or
// null when there is no such landing place.
export function rowShifts(rows) {
  const target = rows.findIndex(row => row.drop === 'before' || row.drop === 'after');
  if (target < 0) return null;
  const insertAt = rows[target].drop === 'before' ? target : target + 1;
  const carried = rows.reduce((sum, row) => sum + (row.lifted ? row.height : 0), 0);
  let closed = 0;
  return rows.map((row, index) => {
    if (row.lifted) { closed += row.height; return 0; }
    return (index >= insertAt ? carried : 0) - closed;
  });
}

// Where the gap opens, for the same rows: the index the carried rows would be
// inserted at, how far the rows before it have closed up, and the gap's height.
export function rowGap(rows) {
  const target = rows.findIndex(row => row.drop === 'before' || row.drop === 'after');
  if (target < 0) return null;
  const insertAt = rows[target].drop === 'before' ? target : target + 1;
  let closed = 0;
  let height = 0;
  rows.forEach((row, index) => { if (row.lifted) { height += row.height; if (index < insertAt) closed += row.height; } });
  return { insertAt, offset: closed ? -closed : 0, height };
}

// While a row is carried, the rows it passes over slide apart to show where it
// will land, as a list in a drawing tool does. Only what is INSIDE each row
// slides (the row's own box stays where it is and its contents stop taking the
// pointer), so finding what is under the pointer is not disturbed by the motion
// and the landing place cannot flicker.
export function useRowShift(drag, getContainer) {
  // The landing slot on screen ({ left, top, width, height }), or null.
  const [slot, setSlot] = useState(null);
  const dropKey = drag ? `${drag.allowed ? 1 : 0}:${JSON.stringify(drag.drop ?? null)}:${(drag.ids || []).join(',')}` : '';
  useLayoutEffect(() => {
    const container = getContainer?.();
    if (!container) return undefined;
    const rows = [...container.querySelectorAll('.lyr-row')].filter(row => row.offsetParent !== null);
    const clear = () => rows.forEach(row => { row.style.removeProperty('--row-shift'); row.removeAttribute('data-row-carried'); });
    if (!drag) { clear(); setSlot(null); return undefined; }
    const shifts = drag.allowed ? rowShifts(rows.map(row => ({
      height: row.offsetHeight, lifted: row.classList.contains('is-lifted'), drop: row.getAttribute('data-drop'),
    }))) : null;
    const measured = rows.map(row => ({
      height: row.offsetHeight, lifted: row.classList.contains('is-lifted'), drop: row.getAttribute('data-drop'),
    }));
    const gap = shifts ? rowGap(measured) : null;
    if (gap && rows.length) {
      // Row boxes never move (only their contents slide), so their rects are the resting layout.
      const anchor = gap.insertAt < rows.length ? rows[gap.insertAt].getBoundingClientRect() : rows[rows.length - 1].getBoundingClientRect();
      const top = (gap.insertAt < rows.length ? anchor.top : anchor.bottom) + gap.offset;
      const next = { left: anchor.left, top, width: anchor.width, height: gap.height };
      setSlot(current => (current && current.left === next.left && current.top === next.top && current.width === next.width && current.height === next.height ? current : next));
    } else setSlot(null);
    rows.forEach((row, index) => {
      if (shifts && shifts[index]) row.style.setProperty('--row-shift', `${shifts[index]}px`);
      else row.style.removeProperty('--row-shift');
      if (shifts && row.classList.contains('is-lifted')) row.setAttribute('data-row-carried', '');
      else row.removeAttribute('data-row-carried');
    });
    return clear;
  }, [dropKey]); // eslint-disable-line react-hooks/exhaustive-deps
  return slot;
}
