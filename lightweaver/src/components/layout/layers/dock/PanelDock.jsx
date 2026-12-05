import {
  Children, createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
} from 'react';
import './panel-dock.css';
import {
  DOCKED_MIN_H, FLOAT_MAX_W, FLOAT_MIN_H, FLOAT_MIN_W,
  clampFloating, dockedOrder, floatPanel, insertionIndex, moveDocked, readDock, resetDock, setHeight, writeDock,
 DOCKED_DEFAULT_H } from './panelDock.js';

// An Illustrator-style dock for the Layout side panel. Panels reorder by their
// title bars, tear off to float over the canvas, and fold and resize. The
// children of a panel are never unmounted or moved to a portal: a floating
// panel is the same element, switched to position: fixed.

const NARROW_QUERY = '(max-width: 600px)';
const NO_DRAG = 'button, input, select, textarea, [role="button"], [data-dock-nodrag]';
const DRAG_START_PX = 5;
const KEY_STEP = 16;
const GHOST_MAX_W = 280;
const FLOAT_LAYERS_H = 420;

const DockContext = createContext(null);
const PanelContext = createContext(null);

function useNarrow() {
  const subscribe = useCallback(listener => {
    if (typeof window.matchMedia !== 'function') return () => {};
    const query = window.matchMedia(NARROW_QUERY);
    query.addEventListener?.('change', listener);
    return () => query.removeEventListener?.('change', listener);
  }, []);
  return useSyncExternalStore(subscribe, () => (typeof window.matchMedia === 'function' && window.matchMedia(NARROW_QUERY).matches), () => false);
}

// What a drag in progress shows (the ghost and the insertion line) lives
// outside React state of the dock, so a pointer move never re-renders panels.
function createOverlayStore() {
  let snapshot = null;
  const listeners = new Set();
  return {
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    get: () => snapshot,
    set: next => { snapshot = next; listeners.forEach(listener => listener()); },
  };
}

function viewport() { return { width: window.innerWidth, height: window.innerHeight }; }

export function PanelDock({ children }) {
  const dockRef = useRef(null);
  const [state, setState] = useState(() => clampFloating(readDock(), viewport()));
  const stateRef = useRef(state);
  const narrow = useNarrow();
  const overlay = useMemo(createOverlayStore, []);

  const commit = useCallback(updater => {
    const next = typeof updater === 'function' ? updater(stateRef.current) : updater;
    if (next === stateRef.current) return;
    stateRef.current = next;
    setState(next);
    writeDock(next);
  }, []);

  useEffect(() => {
    const onResize = () => commit(current => clampFloating(current, viewport()));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [commit]);

  const shown = narrow ? { ...state, floating: {} } : state;
  const value = useMemo(() => ({ state: shown, stateRef, commit, dockRef, overlay, narrow }), [shown, commit, overlay, narrow]);

  const panels = Children.toArray(children).filter(child => child?.props?.id);
  const rank = id => { const at = shown.order.indexOf(id); return at < 0 ? 99 : at; };
  const docked = panels.filter(child => !shown.floating[child.props.id]).sort((a, b) => rank(a.props.id) - rank(b.props.id));
  const floating = panels.filter(child => shown.floating[child.props.id]).sort((a, b) => rank(a.props.id) - rank(b.props.id));

  return (
    <DockContext.Provider value={value}>
      <div className="dock" ref={dockRef} data-testid="panel-dock">
        {docked}
        {floating}
      </div>
      <DragOverlay store={overlay}/>
    </DockContext.Provider>
  );
}

function DragOverlay({ store }) {
  const drag = useSyncExternalStore(store.subscribe, store.get, store.get);
  if (!drag) return null;
  return (
    <>
      {drag.line && <div className="dock-line" data-testid="dock-insertion-line" aria-hidden="true"
                         style={{ left: drag.line.left, top: drag.line.top - 1, width: drag.line.width }}/>}
      {drag.ghost && <div className="dock-ghost" data-testid="dock-ghost" aria-hidden="true"
                          style={{ left: drag.ghost.x, top: drag.ghost.y, width: drag.ghost.w }}>{drag.title}</div>}
    </>
  );
}

const MenuGlyph = <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4.500h10M3 8h10M3 11.500h10"/></svg>;

export function DockPanel({ id, title, resize = true, children }) {
  const dock = useContext(DockContext);
  const wrapRef = useRef(null);
  const suppressClick = useRef(false);
  const { state, stateRef, commit, dockRef, overlay, narrow } = dock;
  const rect = state.floating[id] || null;
  const floating = Boolean(rect);
  // Unsized panels still hold one height (the default), so a click that fills one moves nothing.
  const height = state.heights[id] ?? (narrow ? null : DOCKED_DEFAULT_H[id] ?? null);
  const layersDocked = !state.floating.layers;
  const layersAt = state.order.indexOf('layers');
  const myAt = state.order.indexOf(id);
  const edge = layersDocked && myAt > layersAt ? 'top' : 'bottom';
  const isFiller = id === 'layers' && !floating;
  const sized = floating ? rect.h != null : (!isFiller && height != null);
  const showHandle = !floating && !narrow && resize !== false && !isFiller;

  const style = floating
    ? { left: rect.x, top: rect.y, width: rect.w, height: rect.h ?? undefined }
    : (!isFiller && height != null ? { flex: `0 0 ${height}px` } : undefined);

  // The panel's slot among the docked ones, for the insertion line and release.
  const dropAt = (clientY, others) => insertionIndex(clientY, others.map(el => { const box = el.getBoundingClientRect(); return box.top + box.height / 2; }));

  const onPointerDown = event => {
    if (narrow || event.button !== 0 || !event.isPrimary) return;
    const wrap = wrapRef.current;
    const bar = event.target.closest?.('.pnl-bar');
    if (!wrap || !bar || !wrap.contains(bar) || event.target.closest(NO_DRAG)) return;
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startY = event.clientY;
    const box = wrap.getBoundingClientRect();
    const grab = { x: startX - box.left, y: startY - box.top };
    const wasFloating = floating;
    const origin = rect;
    let dragging = false;
    let target = null; // { inDock, index, noChange }

    const aim = (x, y) => {
      const dockEl = dockRef.current;
      const dockBox = dockEl.getBoundingClientRect();
      const inDock = x >= dockBox.left - 24 && x <= dockBox.right + 24 && y >= dockBox.top && y <= dockBox.bottom;
      if (!inDock) return { inDock: false, dockBox };
      const others = [...dockEl.querySelectorAll('[data-dock-panel]:not([data-floating])')].filter(el => el !== wrap);
      const index = dropAt(y, others);
      const currentIndex = wasFloating ? -1 : dockedOrder(stateRef.current).indexOf(id);
      const noChange = !wasFloating && index === currentIndex;
      let lineTop = null;
      if (others.length) lineTop = index < others.length ? others[index].getBoundingClientRect().top : others[others.length - 1].getBoundingClientRect().bottom;
      else lineTop = dockBox.top;
      return { inDock: true, index, noChange, dockBox, line: noChange ? null : { left: dockBox.left, width: dockBox.width, top: lineTop } };
    };

    const finish = () => {
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', cancel, true);
      window.removeEventListener('keydown', key, true);
      if (!dragging) return;
      delete wrap.dataset.dragging;
      document.body.classList.remove('is-dock-dragging');
      overlay.set(null);
      try { bar.releasePointerCapture(pointerId); } catch { /* Already released. */ }
      suppressClick.current = true;
      setTimeout(() => { suppressClick.current = false; }, 60);
    };
    const restore = () => {
      if (wasFloating && origin) { wrap.style.left = `${origin.x}px`; wrap.style.top = `${origin.y}px`; }
    };
    function move(ev) {
      if (ev.pointerId !== pointerId) return;
      if (!dragging) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < DRAG_START_PX) return;
        dragging = true;
        wrap.dataset.dragging = 'true';
        document.body.classList.add('is-dock-dragging');
        try { bar.setPointerCapture(pointerId); } catch { /* The pointer is already gone. */ }
      }
      ev.preventDefault();
      target = aim(ev.clientX, ev.clientY);
      if (wasFloating) {
        wrap.style.left = `${ev.clientX - grab.x}px`;
        wrap.style.top = `${ev.clientY - grab.y}px`;
      }
      overlay.set({
        title,
        line: target.line || null,
        ghost: wasFloating ? null : { x: ev.clientX - grab.x, y: ev.clientY - grab.y, w: Math.min(box.width, GHOST_MAX_W) },
      });
    }
    function up(ev) {
      if (ev.pointerId !== pointerId) return;
      const wasDragging = dragging;
      const landing = wasDragging ? aim(ev.clientX, ev.clientY) : null;
      finish();
      if (!wasDragging) return;
      if (landing.inDock) {
        if (!landing.noChange) commit(current => moveDocked(current, id, landing.index));
        else restore();
        return;
      }
      const x = ev.clientX - grab.x;
      const y = ev.clientY - grab.y;
      commit(current => clampFloating(floatPanel(current, id, wasFloating
        ? { x, y, w: origin.w, h: origin.h }
        : { x, y, w: landing.dockBox.width, h: id === 'layers' ? FLOAT_LAYERS_H : null }), viewport()));
    }
    function cancel(ev) {
      if (ev.pointerId !== pointerId) return;
      finish();
      restore();
    }
    function key(ev) {
      if (ev.key !== 'Escape' || !dragging) return;
      ev.preventDefault();
      ev.stopPropagation();
      finish();
      restore();
    }
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', cancel, true);
    window.addEventListener('keydown', key, true);
  };

  // Resizing a docked panel with its edge handle. The live size is written
  // straight to the element; the state takes it when the drag ends.
  const resizeBounds = () => {
    const dockHeight = dockRef.current?.getBoundingClientRect().height || 600;
    return { min: DOCKED_MIN_H, max: Math.max(DOCKED_MIN_H, dockHeight - 120) };
  };
  const applyHeight = (wrap, px) => { wrap.style.flex = `0 0 ${px}px`; };
  const sizeFromHandle = (startHeight, delta) => {
    const { min, max } = resizeBounds();
    return Math.round(Math.min(max, Math.max(min, startHeight + (edge === 'top' ? -delta : delta))));
  };
  const handleDown = event => {
    if (event.button !== 0) return;
    const wrap = wrapRef.current;
    const handle = event.currentTarget;
    const startY = event.clientY;
    const startHeight = wrap.getBoundingClientRect().height;
    let latest = startHeight;
    try { handle.setPointerCapture(event.pointerId); } catch { /* The pointer is already gone. */ }
    handle.dataset.active = 'true';
    document.body.classList.add('is-dock-resizing');
    const move = ev => { latest = sizeFromHandle(startHeight, ev.clientY - startY); applyHeight(wrap, latest); wrap.dataset.sized = 'true'; };
    const done = ev => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', done);
      handle.removeEventListener('pointercancel', done);
      delete handle.dataset.active;
      document.body.classList.remove('is-dock-resizing');
      try { handle.releasePointerCapture(ev.pointerId); } catch { /* Already released. */ }
      if (latest !== startHeight) commit(current => setHeight(current, id, latest));
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', done);
    handle.addEventListener('pointercancel', done);
  };
  const handleKey = event => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const current = wrapRef.current.getBoundingClientRect().height;
    const growing = edge === 'top' ? event.key === 'ArrowUp' : event.key === 'ArrowDown';
    const { min, max } = resizeBounds();
    commit(s => setHeight(s, id, Math.min(max, Math.max(min, current + (growing ? KEY_STEP : -KEY_STEP)))));
  };

  const cornerDown = event => {
    if (event.button !== 0) return;
    const wrap = wrapRef.current;
    const corner = event.currentTarget;
    const box = wrap.getBoundingClientRect();
    const startX = event.clientX;
    const startY = event.clientY;
    let w = box.width;
    let h = box.height;
    try { corner.setPointerCapture(event.pointerId); } catch { /* The pointer is already gone. */ }
    const move = ev => {
      w = Math.min(FLOAT_MAX_W, Math.max(FLOAT_MIN_W, box.width + ev.clientX - startX));
      h = Math.min(window.innerHeight - box.top - 4, Math.max(FLOAT_MIN_H, box.height + ev.clientY - startY));
      wrap.style.width = `${w}px`;
      wrap.style.height = `${h}px`;
    };
    const done = ev => {
      corner.removeEventListener('pointermove', move);
      corner.removeEventListener('pointerup', done);
      corner.removeEventListener('pointercancel', done);
      try { corner.releasePointerCapture(ev.pointerId); } catch { /* Already released. */ }
      commit(current => floatPanel(current, id, { x: box.left, y: box.top, w, h }));
    };
    corner.addEventListener('pointermove', move);
    corner.addEventListener('pointerup', done);
    corner.addEventListener('pointercancel', done);
  };
  const cornerKey = event => {
    const arrows = { ArrowLeft: [-KEY_STEP, 0], ArrowRight: [KEY_STEP, 0], ArrowUp: [0, -KEY_STEP], ArrowDown: [0, KEY_STEP] };
    const step = arrows[event.key];
    if (!step || !rect) return;
    event.preventDefault();
    const box = wrapRef.current.getBoundingClientRect();
    commit(current => clampFloating(floatPanel(current, id, { x: rect.x, y: rect.y, w: box.width + step[0], h: box.height + step[1] }), viewport()));
  };

  // A drag ends in a click on the bar; that click must not fold the panel.
  const swallowClick = event => {
    if (!suppressClick.current) return;
    event.stopPropagation();
    event.preventDefault();
  };

  // A panel that was left sized beyond what the dock can now hold gives way.
  useLayoutEffect(() => {
    if (floating || isFiller || height == null) return;
    const { max } = resizeBounds();
    if (height > max) commit(current => setHeight(current, id, max));
  }); // eslint-disable-line react-hooks/exhaustive-deps

  const panelValue = useMemo(() => ({ id, title, floating, wrapRef }), [id, title, floating]);

  return (
    <PanelContext.Provider value={panelValue}>
      <div ref={wrapRef} className="dock-panel" data-dock-panel={id} data-testid={`dock-panel-${id}`}
           data-floating={floating ? 'true' : undefined} data-sized={sized ? 'true' : undefined}
           style={style} onPointerDown={onPointerDown} onClickCapture={swallowClick}>
        {children}
        {showHandle && <div className="dock-resize" data-edge={edge} data-testid={`dock-resize-${id}`} role="separator" aria-orientation="horizontal" tabIndex={0}
                            aria-label={`Resize the ${title} panel`} title="Drag to resize. Double-click to reset."
                            onPointerDown={handleDown} onKeyDown={handleKey}
                            onDoubleClick={() => commit(current => setHeight(current, id, null))}><span aria-hidden="true"/></div>}
        {floating && <div className="dock-corner" data-testid={`dock-corner-${id}`} role="separator" tabIndex={0} aria-label={`Resize the floating ${title} panel`}
                          title="Drag to resize" onPointerDown={cornerDown} onKeyDown={cornerKey}/>}
      </div>
    </PanelContext.Provider>
  );
}

// The panel-menu button at the end of a title bar: float or dock the panel, or
// reset the dock. Reordering is by dragging only. Outside a DockPanel it draws nothing.
export function DockBarTools() {
  const panel = useContext(PanelContext);
  const dock = useContext(DockContext);
  const [menu, setMenu] = useState(null); // { left, top } while open
  const buttonRef = useRef(null);
  const listRef = useRef(null);
  const close = useCallback((refocus = false) => {
    setMenu(null);
    if (refocus) buttonRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!menu) return undefined;
    const onDown = event => {
      if (listRef.current?.contains(event.target) || buttonRef.current?.contains(event.target)) return;
      close();
    };
    window.addEventListener('pointerdown', onDown, true);
    listRef.current?.querySelector('[role="menuitem"]:not([aria-disabled="true"])')?.focus();
    return () => window.removeEventListener('pointerdown', onDown, true);
  }, [menu, close]);

  if (!panel || !dock) return null;
  const { id, title, floating, wrapRef } = panel;
  const { state, commit, dockRef, narrow } = dock;
  
  const open = () => {
    const box = buttonRef.current.getBoundingClientRect();
    setMenu({ left: Math.max(4, Math.min(box.right - 170, window.innerWidth - 178)), top: box.bottom + 2 });
  };
  const items = [];
  if (!narrow) {
    items.push(floating
      ? { key: 'dock', label: 'Dock panel', run: () => commit(current => moveDocked(current, id, dockedOrder(current).length)) }
      : { key: 'float', label: 'Float panel', run: () => {
        const box = wrapRef.current.getBoundingClientRect();
        const dockBox = dockRef.current.getBoundingClientRect();
        const left = box.left - dockBox.width - 12;
        const x = left >= 8 ? left : box.right + 12;
        commit(current => clampFloating(floatPanel(current, id, { x, y: Math.max(8, box.top), w: dockBox.width, h: id === 'layers' ? FLOAT_LAYERS_H : null }), viewport()));
      } });
  }
  items.push({ key: 'reset', label: 'Reset all panels', run: () => commit(resetDock()) });

  const onKeyDown = event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); return; }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const buttons = [...listRef.current.querySelectorAll('[role="menuitem"]:not([aria-disabled="true"])')];
    if (!buttons.length) return;
    const now = buttons.indexOf(document.activeElement);
    const next = event.key === 'ArrowDown' ? (now + 1) % buttons.length : (now - 1 + buttons.length) % buttons.length;
    buttons[next].focus();
  };

  return (
    <>
      <button ref={buttonRef} type="button" className="dock-menu-btn" data-testid={`dock-menu-${id}`} aria-haspopup="menu" aria-expanded={menu ? 'true' : 'false'}
              aria-label={`${title} panel menu`} title="Panel menu"
              onClick={() => (menu ? close() : open())} onDoubleClick={event => event.stopPropagation()}>{MenuGlyph}</button>
      {menu && (
        <div ref={listRef} className="arr-menu dock-menu" role="menu" aria-label={`${title} panel`} data-testid={`dock-menu-list-${id}`}
             style={{ left: menu.left, top: menu.top }} onKeyDown={onKeyDown}>
          {items.map(item => (
            <button key={item.key} type="button" role="menuitem" className="arr-item" data-testid={`dock-menu-${item.key}-${id}`}
                    aria-disabled={item.disabled || undefined} tabIndex={-1}
                    onClick={() => { if (item.disabled) return; close(true); item.run(); }}>{item.label}</button>
          ))}
        </div>
      )}
    </>
  );
}
