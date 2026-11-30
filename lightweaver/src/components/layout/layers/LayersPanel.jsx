import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import './layers-panel.css';
import { useProject } from '../../../state/ProjectContext.jsx';
import {
  activeGrouping, addBlankGrouping, addGrouping, insertStripAfter, addLayer, canMirror, canMoveNodes, findLayer, flattenGrouping, layerRef, setLayerMirror,
  duplicateLayer, moveNodes, playsOwnLook, removeGrouping, removeLayer, renameGrouping, renameLayer, seedGrouping,
  resolveGrouping, selectGrouping, setLayerLook, setLayerLookOn, setStripLook, stripIdsIn, stripLookOf, stripRef, swatchOf, unsortedStripIds,
} from '../../../lib/groupings.js';
import { REAL_PATTERN_BY_ID } from '../../../v3/v3-data.js';
import { svgLayerStripId } from '../../../lib/svgLayerWiring.js';
import { schematicStripColor } from '../shared/gpioColors.js';
import { useGroupings } from '../hooks/useGroupings.js';
import { arrangeTints } from './layerTints.js';
import { usePointerDrag } from './usePointerDrag.js';
import { PatternPanel, patternGradient, useRecentPatterns } from './PatternPanel.jsx';
import { LayerOptions } from './LayerOptions.jsx';
import { SwatchOptions } from './SwatchOptions.jsx';
import { LedTotal, NameField, WiringPanel, useTimedMessage } from './WiringPanel.jsx';

// The Layers panel, laid out like Illustrator's.
//
// - Layers hold strips and other layers, to any depth. A layer opens and closes
//   with its arrow, hides with its eye, renames in place, and drags anywhere.
// - The order listed is the order it plays: a layer plays as one line through
//   everything inside it, top to bottom.
// - Mirror is a link: a layer can show what another layer shows. Choose the
//   source in the options dialog.
// - Strips are the physical truth (pin colour, pixel count, flip, split). Those
//   are the same in every grouping. Rows show only the pin tab, the name and the
//   pixel count; every other action lives in the options dialog (double-click).
// - The switch at the top picks which grouping is shown and played.

const Icon = {
  chevron: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m6 4 4 4-4 4"/></svg>,
  flip: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 5.5h10m-2.5-2.5 2.5 2.5-2.5 2.5M13.5 10.5h-10m2.5-2.5-2.5 2.5 2.5 2.5"/></svg>,
  mirror: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2v12M5.500 5 2.500 8l3 3zM10.500 5l3 3-3 3z"/></svg>,
  plus: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg>,
  more: <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.500" cy="8" r="0.800"/><circle cx="8" cy="8" r="0.800"/><circle cx="12.500" cy="8" r="0.800"/></svg>,
  eye: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.500 8S4 3.500 8 3.500 14.500 8 14.500 8 12 12.500 8 12.500 1.500 8 1.500 8z"/><circle cx="8" cy="8" r="2"/></svg>,
  eyeOff: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.500 8S4 3.500 8 3.500c.9 0 1.700.2 2.400.5M14.500 8s-2.500 4.500-6.500 4.500c-.9 0-1.700-.2-2.400-.5M2.500 2.500l11 11"/></svg>,
  trash: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.500 4.500h11M6 4.500V3h4v1.500M4 4.500l.6 8.500h6.800l.6-8.500M6.500 7v4M9.500 7v4"/></svg>,
  duplicate: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.500 5.500h7v8h-7zM3.500 10.500v-8h7"/></svg>,
  sublayer: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 2.500v7h3.500M6.500 9.500 5 8m1.500 1.500L5 11M9 7.500h4.500v5H9z"/></svg>,
};

const closedKey = (projectId, groupingId) => `lw_layout_layers_closed:${String(projectId || 'default')}:${groupingId}`;
function readClosed(key) {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(key) || '[]');
    return new Set(Array.isArray(parsed) ? parsed : []);
  } catch { return new Set(); }
}
function writeClosed(key, set) {
  try { window.localStorage.setItem(key, JSON.stringify([...set])); } catch { /* Kept in memory for this visit. */ }
}

const LAYERS_COLLAPSED_KEY = 'lw_layout_layers_panel_collapsed';
function readLayersCollapsed() {
  try { return window.localStorage.getItem(LAYERS_COLLAPSED_KEY) === '1'; } catch { return false; }
}
function writeLayersCollapsed(value) {
  try { window.localStorage.setItem(LAYERS_COLLAPSED_KEY, value ? '1' : '0'); } catch { /* Kept in memory for this visit. */ }
}

// Arrangement tabs: each keeps at least this width, and the overflow button has a fixed width (see layers-panel.css).
const TAB_MIN_PX = 64;
const OVERFLOW_PX = 30;

// Wiring and Arrange are two modes of the same panel. LayoutScreen owns the
// switch, the mode and the lock (it lives in the side column's top row) and
// hands them down.
export const LayersLockIcon = <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.500" y="7" width="9" height="6.500" rx="1"/><path d="M5.500 7V5a2.500 2.500 0 0 1 5 0v2"/></svg>;

const SWATCH_DRAG_PX = 6;
const LANDED_MS = 520;

const isLayerRef = ref => ref.startsWith('layer:');
const idOfRef = ref => ref.slice(ref.indexOf(':') + 1);
const nodeRef = node => (node.stripId ? stripRef(node.stripId) : layerRef(node.id));

export function LayersPanel({ state, actionsRef, mode, wiringLocked, onLockWiring, onUnlockWiring, onPatternDrop, onPatternLanded }) {
  const { projectId, selectStrips, sectionTargets } = useProject();
  const {
    strips, gpioColors, hidden, setHidden, layers: vectorLayers, selStripId, selectedStripIds, selectStrip, toggleStripSel, renameStrip,
    previewPlaying, togglePreviewPlaying, enableLightPreview,
  } = state;
  const [groupings, update] = useGroupings(projectId, strips);
  const grouping = activeGrouping(groupings);
  // Looks are stored as swatch ids. Everything that reads a look reads this copy, where each one is resolved.
  const resolved = useMemo(() => resolveGrouping(groupings, grouping), [groupings, grouping]);
  const stripById = useMemo(() => new Map(strips.map(strip => [strip.id, strip])), [strips]);
  // Loose strips (in no layer) are listed in wire order, pin by pin.
  const wireOrder = useMemo(() => {
    const ordered = (gpioColors?.groups || []).flatMap(group => group.strips).filter(Boolean);
    const seen = new Set(ordered.map(strip => strip.id));
    return [...ordered, ...strips.filter(strip => !seen.has(strip.id))];
  }, [gpioColors, strips]);
  const pinOf = useMemo(() => {
    const pins = new Map();
    for (const group of gpioColors?.groups || []) for (const strip of group.strips) if (strip) pins.set(strip.id, group.output.pin);
    return pins;
  }, [gpioColors]);
  const unsorted = unsortedStripIds(grouping, wireOrder).map(id => stripById.get(id)).filter(Boolean);
  const selectedIds = useMemo(() => new Set([...(selectedStripIds || []), selStripId].filter(Boolean)), [selectedStripIds, selStripId]);

  const [layerSel, setLayerSel] = useState(() => new Set());
  const [renaming, setRenaming] = useState(null); // { kind: 'strip' | 'layer' | 'grouping', id }
  const [optionsTarget, setOptionsTarget] = useState(null); // { kind: 'layer' | 'strip', id }
  const [editingSwatch, setEditingSwatch] = useState(null); // a swatch id while Swatch options is open
  const key = closedKey(projectId, grouping.id);
  const [closedStore, setClosedStore] = useState(() => ({ key, set: readClosed(key) }));
  const closed = closedStore.key === key ? closedStore.set : readClosed(key);
  const setClosedIds = change => {
    const next = change(closed);
    writeClosed(key, next);
    setClosedStore({ key, set: next });
  };
  const [treeCollapsed, setTreeCollapsedState] = useState(readLayersCollapsed);
  const setTreeCollapsed = value => { setTreeCollapsedState(value); writeLayersCollapsed(value); };
  const [ledError, showLedError] = useTimedMessage();
  const panelRef = useRef(null);

  // Arrangement tabs. Every tab keeps at least TAB_MIN_PX; tabs that cannot fit go
  // into the overflow menu, from the end of the list, never the open one.
  const arrangements = groupings.groupings;
  const arrangementCount = arrangements.length;
  const openIndex = Math.max(0, arrangements.findIndex(item => item.id === grouping.id));
  const [hiddenCount, setHiddenCount] = useState(0);
  const [menu, setMenu] = useState(null); // null | 'more' | 'overflow'
  const tabsRef = useRef(null);
  const menuListRef = useRef(null);
  const tabFocusRef = useRef(null);
  const fitRef = useRef(null);
  const hiddenN = Math.min(hiddenCount, Math.max(0, arrangementCount - 1));
  const shownIndexes = useMemo(() => {
    const all = arrangements.map((_item, index) => index);
    if (!hiddenN) return all;
    const keep = arrangementCount - hiddenN;
    return openIndex < keep ? all.slice(0, keep) : [...all.slice(0, keep - 1), openIndex];
  }, [arrangements, arrangementCount, hiddenN, openIndex]);
  const hiddenArrangements = arrangements.filter((_item, index) => !shownIndexes.includes(index));
  const tabsKey = `${arrangements.map(item => `${item.id}:${item.name}`).join('|')}#${grouping.id}#${mode}#${treeCollapsed}`;
  fitRef.current = () => {
    const row = tabsRef.current;
    if (!row) return;
    const fixed = [...row.querySelectorAll('[data-arr-fixed]')].reduce((sum, element) => sum + element.offsetWidth, 0);
    const available = row.clientWidth - fixed;
    let next = 0;
    if (arrangementCount * TAB_MIN_PX > available) {
      next = arrangementCount - Math.max(1, Math.floor((available - OVERFLOW_PX) / TAB_MIN_PX));
    }
    next = Math.max(0, Math.min(next, arrangementCount - 1));
    setHiddenCount(current => (current === next ? current : next));
  };
  useLayoutEffect(() => { fitRef.current?.(); }, [tabsKey]);
  useEffect(() => {
    const row = tabsRef.current;
    if (!row || typeof ResizeObserver !== 'function') return undefined;
    const observer = new ResizeObserver(() => fitRef.current?.());
    observer.observe(row);
    return () => observer.disconnect();
  }, [mode, treeCollapsed]);
  useEffect(() => {
    const id = tabFocusRef.current;
    if (!id) return;
    tabFocusRef.current = null;
    panelRef.current?.querySelector(`[data-testid="grouping-${id}"]`)?.focus();
  });
  const openerOf = kind => panelRef.current?.querySelector(`[data-arr-menu-button="${kind}"]`);
  const closeMenu = returnFocus => {
    const kind = menu;
    setMenu(null);
    if (returnFocus && kind) openerOf(kind)?.focus();
  };
  useEffect(() => {
    if (!menu) return undefined;
    menuListRef.current?.querySelector('[role="menuitem"]')?.focus();
    const onDown = event => { if (!event.target.closest?.('[data-arr-menu]')) setMenu(null); };
    const onKey = event => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      setMenu(null);
      openerOf(menu)?.focus();
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    return () => { document.removeEventListener('pointerdown', onDown, true); document.removeEventListener('keydown', onKey, true); };
  }, [menu]); // eslint-disable-line react-hooks/exhaustive-deps
  const focusAfterRef = useRef(null);
  const focusSwatchAfter = useRef(null);
  // A pattern swatch dragged from the Pattern panel onto a row, and the rows whose pattern just landed.
  const [recent, pushRecent] = useRecentPatterns();
  const [swatchDrag, setSwatchDrag] = useState(null); // { swatchId, label, gradient, x, y, rowRef, effective, also }
  const [landed, setLanded] = useState({}); // ref -> { phase, gradient }, for LANDED_MS
  const swatchPending = useRef(null);
  const swatchSuppressClick = useRef(false);
  const landTimers = useRef(new Map());
  const swatchDragging = Boolean(swatchDrag);
  const landToken = useRef(0);
  // Tell the canvas which strips a held swatch would change, so it can draw a halo on them.
  const hoverKey = swatchDrag?.stripIds?.length ? `${swatchDrag.gradient || ''}|${swatchDrag.stripIds.join(',')}` : '';
  useEffect(() => {
    onPatternDrop?.(hoverKey ? { hoverStripIds: swatchDrag.stripIds, gradient: swatchDrag.gradient || '' } : null);
  }, [hoverKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => { onPatternDrop?.(null); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const timers = landTimers.current;
    return () => { timers.forEach(timer => window.clearTimeout(timer)); timers.clear(); };
  }, []);
  // Escape puts a lifted swatch back.
  useEffect(() => {
    if (!swatchDragging) return undefined;
    const onKey = event => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      if (swatchPending.current) swatchPending.current.cancelled = true;
      setSwatchDrag(null);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [swatchDragging]);
  const seededFor = useRef(new Set());
  const actions = () => actionsRef?.current || {};

  // The tree, flattened once: where each node sits, and which rows show.
  const rows = useMemo(() => flattenGrouping(grouping), [grouping]);
  const tints = useMemo(() => arrangeTints(grouping, strips), [grouping, strips]);
  const info = useMemo(() => {
    const map = new Map();
    for (const row of rows) map.set(row.type === 'layer' ? layerRef(row.layer.id) : stripRef(row.stripId), { parentId: row.parentId ?? null, depth: row.depth, row });
    for (const strip of unsorted) map.set(stripRef(strip.id), { parentId: null, depth: 0, unsorted: true });
    return map;
  }, [rows, unsorted]);
  const visible = useMemo(() => {
    const shown = [];
    let hideBelow = null;
    for (const row of rows) {
      if (hideBelow !== null && row.depth > hideBelow) continue;
      hideBelow = null;
      shown.push(row);
      if (row.type === 'layer' && closed.has(row.layer.id)) hideBelow = row.depth;
    }
    return shown;
  }, [rows, closed]);
  const rowRef = row => (row.type === 'layer' ? layerRef(row.layer.id) : stripRef(row.stripId));
  const orderedRefs = useMemo(() => [...rows.map(rowRef), ...unsorted.map(strip => stripRef(strip.id))], [rows, unsorted]);

  const layerPath = layerId => {
    const names = [];
    for (let id = layerId; id; id = info.get(layerRef(id))?.parentId) names.unshift(findLayer(grouping, id)?.name || '');
    return names.join(' / ');
  };
  const childRefs = parentId => (parentId ? findLayer(grouping, parentId)?.children : grouping.layers)?.map(nodeRef) ?? [];
  const ancestorLayerIds = ref => {
    const out = [];
    for (let id = info.get(ref)?.parentId; id; id = info.get(layerRef(id))?.parentId) out.push(id);
    return out;
  };
  const layerIdsInside = layerId => {
    const out = [];
    const walk = layer => { for (const child of layer.children) if (!child.stripId) { out.push(child.id); walk(child); } };
    const layer = findLayer(grouping, layerId);
    if (layer) walk(layer);
    return out;
  };

  const liveLayerSel = useMemo(() => [...layerSel].filter(id => findLayer(grouping, id)), [layerSel, grouping]); // eslint-disable-line react-hooks/exhaustive-deps
  const stripIsSelected = id => selectedIds.has(id) && !ancestorLayerIds(stripRef(id)).some(ancestor => layerSel.has(ancestor));
  // Everything selected, without a strip that is already inside a selected layer.
  const selectionRefs = () => orderedRefs.filter(ref => (isLayerRef(ref) ? liveLayerSel.includes(idOfRef(ref)) : stripIsSelected(idOfRef(ref))));
  const dragIdsFor = ref => () => {
    const selection = selectionRefs();
    return selection.includes(ref) && selection.length > 1 ? selection : [ref];
  };

  // Imported artwork makes layers: one per vector layer, once.
  useEffect(() => {
    if (grouping.layers.length || grouping.seeded || !strips.length || seededFor.current.has(grouping.id)) return;
    const vectorOf = strip => svgLayerStripId(strip) ?? strip.sourceLayerId ?? null;
    if (!strips.some(vectorOf)) return;
    const buckets = (vectorLayers || [])
      .map(vector => ({ name: vector.name, stripIds: wireOrder.filter(strip => vectorOf(strip) === vector.layerId).map(strip => strip.id) }))
      .filter(bucket => bucket.stripIds.length);
    if (!buckets.length) return;
    seededFor.current.add(grouping.id);
    update(current => seedGrouping(current, grouping.id, buckets));
  }, [grouping.id, grouping.layers.length, grouping.seeded, strips, vectorLayers, wireOrder]); // eslint-disable-line react-hooks/exhaustive-deps

  // Escape or Done in Swatch options hands focus back to the swatch that was edited.
  useEffect(() => {
    const id = focusSwatchAfter.current;
    if (!id || editingSwatch) return;
    focusSwatchAfter.current = null;
    panelRef.current?.querySelector(`[data-swatch-id="${id}"]`)?.focus();
  });

  useEffect(() => {
    const ref = focusAfterRef.current;
    if (!ref) return;
    focusAfterRef.current = null;
    panelRef.current?.querySelector(`[data-layer-ref="${ref}"]`)?.focus();
  });

  const openLayer = layerId => { if (closed.has(layerId)) setClosedIds(current => { const next = new Set(current); next.delete(layerId); return next; }); };

  const { drag, handlers, suppressClickRef } = usePointerDrag({
    disabled: Boolean(renaming),
    resolve: (kind, refs, x, y) => {
      const element = document.elementFromPoint(x, y);
      if (!element || !panelRef.current?.contains(element)) return null;
      if (element.closest('[data-layer-new]')) return { kind: 'new' };
      if (element.closest('[data-layer-unsorted]')) return { kind: 'unsorted' };
      if (element.closest('[data-layer-inert]')) return null;
      const rowElement = element.closest('[data-layer-ref]');
      if (rowElement) {
        const ref = rowElement.dataset.layerRef;
        const node = info.get(ref);
        if (!node) return null;
        const box = rowElement.getBoundingClientRect();
        const fraction = (y - box.top) / (box.height || 1);
        const layer = isLayerRef(ref);
        const mode = layer ? (fraction < 0.3 ? 'before' : fraction > 0.7 ? 'after' : 'into') : (fraction < 0.5 ? 'before' : 'after');
        if (mode === 'into') return { kind: 'move', parentId: idOfRef(ref), beforeRef: null, targetRef: ref, lineRef: ref, mode, depth: node.depth + 1 };
        if (mode === 'before') return { kind: 'move', parentId: node.parentId, beforeRef: ref, targetRef: ref, lineRef: ref, mode, depth: node.depth };
        const siblings = childRefs(node.parentId);
        const next = siblings.slice(siblings.indexOf(ref) + 1).find(sibling => !refs.includes(sibling)) ?? null;
        // After an open layer means after everything inside it: draw the line under its last visible row.
        let lineRef = ref;
        const at = visible.findIndex(row => rowRef(row) === ref);
        if (layer && at >= 0) {
          let last = at;
          while (visible[last + 1] && visible[last + 1].depth > node.depth) last += 1;
          lineRef = rowRef(visible[last]);
        }
        return { kind: 'move', parentId: node.parentId, beforeRef: next, targetRef: ref, lineRef, mode, depth: node.depth };
      }
      if (element.closest('[data-layer-tail]') || element.closest('.lyr-scroll')) return { kind: 'tail' };
      return null;
    },
    allows: (kind, refs, drop) => {
      const allStrips = refs.every(ref => !isLayerRef(ref));
      if (drop.kind === 'new') return allStrips;
      if (drop.kind === 'unsorted') return allStrips && canMoveNodes(grouping, refs, { parentId: null, beforeRef: null });
      if (drop.kind === 'tail') return refs.every(isLayerRef) && canMoveNodes(grouping, refs, { parentId: null, beforeRef: null });
      if (refs.includes(drop.targetRef)) return false;
      if (drop.parentId == null && !refs.every(isLayerRef)) return false;
      if (drop.parentId != null) {
        const parents = [drop.parentId, ...ancestorLayerIds(layerRef(drop.parentId))];
        if (refs.some(ref => isLayerRef(ref) && parents.includes(idOfRef(ref)))) return false;
      }
      return canMoveNodes(grouping, refs, { parentId: drop.parentId, beforeRef: drop.beforeRef });
    },
    commit: (kind, refs, drop) => {
      if (drop.kind === 'new') {
        update(current => {
          const made = addLayer(current, grouping.id, { refs });
          if (made.layerId) setRenaming({ kind: 'layer', id: made.layerId });
          return made.state;
        });
        return;
      }
      if (drop.kind === 'unsorted') { update(current => moveNodes(current, grouping.id, refs, { parentId: null, beforeRef: null })); return; }
      if (drop.kind === 'tail') { update(current => moveNodes(current, grouping.id, refs, { parentId: null, beforeRef: null })); return; }
      if (drop.parentId) openLayer(drop.parentId);
      update(current => moveNodes(current, grouping.id, refs, { parentId: drop.parentId, beforeRef: drop.beforeRef }));
    },
  });

  const nudge = (ref, direction) => {
    const node = info.get(ref);
    if (!node || node.unsorted) return;
    const siblings = childRefs(node.parentId);
    const index = siblings.indexOf(ref);
    if (index < 0 || !siblings[index + direction]) return;
    const beforeRef = direction < 0 ? siblings[index - 1] : siblings[index + 2] ?? null;
    focusAfterRef.current = ref;
    update(current => moveNodes(current, grouping.id, [ref], { parentId: node.parentId, beforeRef }));
  };

  // Selecting a layer selects its strips on the canvas too.
  const selectLayer = (layerId, additive) => {
    const next = additive ? new Set(liveLayerSel) : new Set();
    if (additive && next.has(layerId)) next.delete(layerId); else next.add(layerId);
    setLayerSel(next);
    const ids = new Set();
    for (const id of next) { const layer = findLayer(grouping, id); if (layer) for (const stripId of stripIdsIn(layer)) ids.add(stripId); }
    selectStrips?.([...ids]);
  };
  const selectStripRow = (stripId, additive) => {
    setLayerSel(new Set());
    if (additive) toggleStripSel(stripId); else selectStrip(stripId);
  };

  const deleteLayers = ids => {
    const doomed = ids.filter(id => !ancestorLayerIds(layerRef(id)).some(ancestor => ids.includes(ancestor)));
    if (!doomed.length) return;
    update(current => doomed.reduce((next, id) => removeLayer(next, grouping.id, id), current));
    setLayerSel(new Set());
  };

  const newLayer = () => {
    const picked = selectionRefs();
    let parentId = null;
    let beforeRef = null;
    if (picked.length) {
      const first = info.get(picked[0]);
      parentId = first?.unsorted ? null : first?.parentId ?? null;
      if (first && !first.unsorted) {
        const siblings = childRefs(parentId);
        beforeRef = siblings.slice(siblings.indexOf(picked[0]) + 1).find(sibling => !picked.includes(sibling)) ?? null;
      }
    }
    update(current => {
      const made = addLayer(current, grouping.id, { parentId, refs: picked, beforeRef });
      if (made.layerId) { setRenaming({ kind: 'layer', id: made.layerId }); setLayerSel(new Set([made.layerId])); }
      return made.state;
    });
    if (parentId) openLayer(parentId);
  };
  const newSublayer = () => {
    if (liveLayerSel.length !== 1) return;
    const parentId = liveLayerSel[0];
    openLayer(parentId);
    update(current => {
      const made = addLayer(current, grouping.id, { parentId });
      if (made.layerId) setRenaming({ kind: 'layer', id: made.layerId });
      return made.state;
    });
  };

  const pinBuckets = () => (gpioColors?.groups || [])
    .map(group => ({ name: `GPIO ${group.output.pin}`, stripIds: group.strips.filter(Boolean).map(strip => strip.id) }))
    .filter(bucket => bucket.stripIds.length);
  const seedByPin = () => {
    const buckets = pinBuckets();
    if (buckets.length) update(current => seedGrouping(current, grouping.id, buckets));
  };

  const toggleOpen = layerId => setClosedIds(current => { const next = new Set(current); if (next.has(layerId)) next.delete(layerId); else next.add(layerId); return next; });

  const dropAttr = ref => {
    if (!drag?.allowed || drag.drop?.kind !== 'move') return undefined;
    if (drag.drop.mode === 'into') return drag.drop.targetRef === ref ? 'into' : undefined;
    return drag.drop.lineRef === ref ? drag.drop.mode : undefined;
  };
  const dropDepth = ref => (drag?.allowed && drag.drop?.kind === 'move' && drag.drop.mode !== 'into' && drag.drop.lineRef === ref ? drag.drop.depth : undefined);

  const focusSibling = (event, step) => {
    const all = [...(panelRef.current?.querySelectorAll('[data-layer-ref]') || [])];
    all[all.indexOf(event.currentTarget) + step]?.focus();
  };

  const rowProps = (ref, depth, name, selected, isHidden, expanded) => {
    const lifted = drag?.ids.includes(ref);
    const mark = dropAttr(ref);
    const markDepth = dropDepth(ref);
    const pointedAt = swatchDrag?.rowRef === ref;
    const alsoChanges = !pointedAt && swatchDrag?.also.includes(ref);
    const landing = landed[ref];
    return {
      className: `lyr-row${selected ? ' is-selected' : ''}${isHidden ? ' is-hidden' : ''}${lifted ? ' is-lifted' : ''}`,
      role: 'treeitem', 'aria-level': depth + 1, 'aria-selected': selected, 'aria-expanded': expanded,
      tabIndex: 0, 'data-layer-ref': ref, 'data-drop': mark,
      'data-pattern-drop': pointedAt ? 'true' : undefined,
      'data-pattern-drop-also': alsoChanges ? 'true' : undefined,
      'data-pattern-landed': landing?.phase,
      style: {
        '--depth': depth,
        ...(markDepth != null ? { '--drop-depth': markDepth } : {}),
        ...(pointedAt ? { '--ptn-drop': swatchDrag.gradient } : {}),
        ...(landing ? { '--landed': landing.gradient } : {}),
      },
      ...handlers('node', dragIdsFor(ref), name),
    };
  };

  // Double-click anywhere on a row but its name opens the options dialog.
  const openOptionsFromRow = (kind, id) => event => {
    if (event.target.closest?.('button, input, select, textarea, [data-no-drag]')) return;
    setOptionsTarget({ kind, id });
  };
  const closeOptions = () => {
    setOptionsTarget(current => {
      if (current) focusAfterRef.current = current.kind === 'layer' ? layerRef(current.id) : stripRef(current.id);
      return null;
    });
  };

  // Layer options hands over to Swatch options: the first closes, so two modals never stack.
  const editSwatchFromOptions = swatchId => { setOptionsTarget(null); setEditingSwatch(swatchId); };
  const closeSwatchOptions = () => {
    setEditingSwatch(current => {
      if (current) focusSwatchAfter.current = current;
      return null;
    });
  };

  const rowTitle = name => `${name}. Double-click for options.`;
  const mirroredBy = useMemo(() => {
    const map = new Map();
    for (const row of rows) {
      if (row.type !== 'layer' || !row.layer.mirrorOf) continue;
      map.set(row.layer.mirrorOf, [...(map.get(row.layer.mirrorOf) || []), row.layer]);
    }
    return map;
  }, [rows]);

  // The layer a row really takes its pattern from when it sits in a mirror layer (at any
  // depth, or is one), following the links to the end. Null when no mirror is involved.
  const mirrorSourceOfRef = ref => {
    const chainFor = from => (isLayerRef(from) ? [idOfRef(from), ...ancestorLayerIds(from)] : ancestorLayerIds(from));
    let source = null;
    let chain = chainFor(ref);
    for (let hop = 0; hop < 6; hop += 1) {
      const mirrorId = [...chain].reverse().find(id => findLayer(grouping, id)?.mirrorOf);
      const next = mirrorId ? findLayer(grouping, findLayer(grouping, mirrorId).mirrorOf) : null;
      if (!next || next.id === source?.id) break;
      source = next;
      chain = chainFor(layerRef(next.id));
    }
    return source;
  };
  // Where a pattern dropped on this row really goes: a layer or a strip.
  const effectiveTargetOf = ref => {
    if (!info.get(ref)) return null;
    const source = mirrorSourceOfRef(ref);
    if (source) return { kind: 'layer', id: source.id };
    return isLayerRef(ref) ? { kind: 'layer', id: idOfRef(ref) } : { kind: 'strip', id: idOfRef(ref) };
  };
  // The rows that show the result: the target, and every layer mirroring it.
  const landingRefsOf = effective => (effective.kind === 'layer'
    ? [layerRef(effective.id), ...(mirroredBy.get(effective.id) || []).map(copy => layerRef(copy.id))]
    : [stripRef(effective.id)]);
  const patternNowOn = effective => {
    if (effective.kind === 'layer') {
      const layer = findLayer(grouping, effective.id);
      return layer && playsOwnLook(layer) ? layer.look.swatchId : null;
    }
    return stripLookOf(grouping, effective.id)?.swatchId ?? null;
  };

  // A swatch is drawn with its base pattern's gradient.
  const gradientOfSwatch = swatchId => patternGradient(REAL_PATTERN_BY_ID.get(swatchOf(groupings, swatchId)?.patternId));

  // Plays the landing animation on these rows. A second landing on the same row
  // swaps the animation name (a / b), so it restarts even inside the first one.
  const land = (refs, swatchId) => {
    const gradient = gradientOfSwatch(swatchId);
    if (!gradient) return;
    setLanded(current => {
      const next = { ...current };
      for (const ref of refs) next[ref] = { phase: current[ref]?.phase === 'a' ? 'b' : 'a', gradient };
      return next;
    });
    for (const ref of refs) {
      window.clearTimeout(landTimers.current.get(ref));
      landTimers.current.set(ref, window.setTimeout(() => {
        landTimers.current.delete(ref);
        setLanded(current => {
          if (!(ref in current)) return current;
          const { [ref]: _done, ...rest } = current;
          return rest;
        });
      }, LANDED_MS));
    }
  };

  // Every strip a pattern applied to this target shows on: the strip itself, or the
  // layer's strips and those of every layer mirroring it.
  const stripIdsOfEffective = effective => {
    if (effective.kind !== 'layer') return [effective.id];
    const ids = new Set();
    for (const layerId of [effective.id, ...(mirroredBy.get(effective.id) || []).map(copy => copy.id)]) {
      const layer = findLayer(grouping, layerId);
      if (layer) for (const id of stripIdsIn(layer)) ids.add(id);
    }
    return [...ids];
  };
  // After a pattern is applied: the run along its strips on the canvas, and the
  // light preview switched on and playing so the owner sees it move on the artwork.
  const landOnCanvas = (effective, swatchId) => {
    const gradient = gradientOfSwatch(swatchId) || '';
    landToken.current += 1;
    onPatternLanded?.({ stripIds: stripIdsOfEffective(effective), gradient, token: landToken.current });
    if (previewPlaying) return;
    const reduced = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    // The toggle turns the light on and plays it. Reduced motion gets the light, and Play stays the owner's.
    if (reduced) enableLightPreview?.(); else togglePreviewPlaying?.();
  };

  // The swatch click path: the Pattern panel has applied it to the target it shows.
  const patternClicked = swatchId => {
    const effective = patternTarget.kind === 'layer'
      ? { kind: 'layer', id: patternTarget.layer.id }
      : patternTarget.kind === 'none' ? null
        : patternTarget.mirrorSource ? { kind: 'layer', id: patternTarget.mirrorSource.id } : { kind: 'strip', id: patternTarget.stripId };
    pushRecent(swatchId);
    if (effective && patternNowOn(effective) !== swatchId) land(landingRefsOf(effective), swatchId);
    if (effective) landOnCanvas(effective, swatchId);
  };

  // A swatch dropped on a row: its id goes to the effective target as the look (a
  // custom swatch plays its variant), and the effect is switched on.
  const dropPattern = (effective, swatchId) => {
    const was = patternNowOn(effective);
    update(current => {
      const group = current.groupings.find(item => item.id === grouping.id);
      if (!group) return current;
      if (effective.kind === 'layer') {
        const layer = findLayer(group, effective.id);
        if (!layer) return current;
        return setLayerLookOn(setLayerLook(current, group.id, layer.id, swatchId), group.id, layer.id, true);
      }
      return setStripLook(current, group.id, effective.id, swatchId);
    });
    pushRecent(swatchId);
    if (was !== swatchId) land(landingRefsOf(effective), swatchId);
    landOnCanvas(effective, swatchId);
    if (effective.kind === 'layer') selectLayer(effective.id, false); else selectStripRow(effective.id, false);
  };

  // The strip under the pointer when it is on the canvas: the strip's wide hit path,
  // its name callout, or one of its LED dots (their test id carries the strip id).
  const canvasStripIdAt = element => {
    const fromPath = element.closest('[data-strip-path]')?.dataset.stripPath || element.closest('[data-strip-callout]')?.dataset.stripCallout;
    if (fromPath && stripById.has(fromPath)) return fromPath;
    const led = element.closest('[data-testid^="strip-led-"]')?.dataset.testid;
    const fromLed = led ? led.slice('strip-led-'.length).replace(/-\d+$/, '') : null;
    return fromLed && stripById.has(fromLed) ? fromLed : null;
  };
  // What is under the pointer: a row in the panel, or a strip on the canvas. A canvas
  // strip counts exactly as its row would.
  const resolveSwatchRow = (x, y) => {
    const element = document.elementFromPoint(x, y);
    if (!element) return null;
    let ref = null;
    if (panelRef.current?.contains(element)) {
      ref = element.closest('[data-layer-ref]')?.dataset.layerRef ?? null;
    } else {
      const stripId = canvasStripIdAt(element);
      ref = stripId ? stripRef(stripId) : null;
    }
    const effective = ref ? effectiveTargetOf(ref) : null;
    if (!effective) return null;
    const also = effective.kind === 'layer' ? landingRefsOf(effective).filter(other => other !== ref) : [];
    return { rowRef: ref, effective, also, stripIds: stripIdsOfEffective(effective) };
  };
  const endSwatchDrag = (event, cancelled) => {
    const current = swatchPending.current;
    if (!current || current.pointerId !== event.pointerId) return;
    swatchPending.current = null;
    if (!current.active) return;
    swatchSuppressClick.current = true;
    window.setTimeout(() => { swatchSuppressClick.current = false; }, 0);
    setSwatchDrag(null);
    if (cancelled || current.cancelled) return;
    const hit = resolveSwatchRow(event.clientX, event.clientY);
    if (hit) dropPattern(hit.effective, current.swatchId);
  };
  const swatchHandlers = (swatchId, label) => ({
    onPointerDown: event => {
      if (event.button !== 0) return;
      swatchPending.current = { swatchId, label, startX: event.clientX, startY: event.clientY, active: false, cancelled: false, pointerId: event.pointerId, element: event.currentTarget };
    },
    onPointerMove: event => {
      const current = swatchPending.current;
      if (!current || current.pointerId !== event.pointerId || current.cancelled) return;
      if (!current.active) {
        if (Math.hypot(event.clientX - current.startX, event.clientY - current.startY) < SWATCH_DRAG_PX) return;
        current.active = true;
        try { current.element.setPointerCapture(event.pointerId); } catch { /* Pointer already gone. */ }
      }
      const hit = resolveSwatchRow(event.clientX, event.clientY);
      setSwatchDrag({
        swatchId: current.swatchId, label: current.label, gradient: gradientOfSwatch(current.swatchId),
        x: event.clientX, y: event.clientY, rowRef: hit?.rowRef ?? null, effective: hit?.effective ?? null, also: hit?.also ?? [], stripIds: hit?.stripIds ?? [],
      });
    },
    onPointerUp: event => endSwatchDrag(event, false),
    onPointerCancel: event => endSwatchDrag(event, true),
  });

  // What each row is actually playing, and where that comes from: its own
  // pattern, the layer above that plays it, or the layer it mirrors.
  const effects = useMemo(() => {
    const map = new Map();
    const sectionPattern = stripId => (sectionTargets || []).find(item => item.kind === 'section' && item.stripId === stripId)?.look?.patternId || '';
    const mirrors = [];
    const walk = (layer, inherited) => {
      let own = inherited;
      if (layer.mirrorOf) { own = null; mirrors.push(layer); }
      else if (playsOwnLook(layer)) own = { patternId: layer.look.patternId, from: layer.name, ownerId: layer.id };
      else if (!inherited) {
        // A top layer with no pattern of its own plays what its first strip already had.
        const first = stripIdsIn(layer)[0];
        own = first ? { patternId: sectionPattern(first), from: layer.name, ownerId: layer.id } : null;
      }
      map.set(layerRef(layer.id), own ? { ...own, own: own.ownerId === layer.id } : null);
      for (const node of layer.children) {
        if (node.stripId) {
          // A strip with a pattern of its own plays it itself, whatever its layer plays.
          const strip = stripLookOf(resolved, node.stripId);
          map.set(stripRef(node.stripId), strip ? { patternId: strip.patternId, from: '', own: true } : own ? { ...own, own: false } : null);
        } else walk(node, own);
      }
    };
    resolved.layers.forEach(layer => walk(layer, null));
    for (const layer of mirrors) {
      const source = findLayer(resolved, layer.mirrorOf);
      const shown = source ? map.get(layerRef(source.id)) : null;
      const effect = shown ? { patternId: shown.patternId, from: source.name, own: false, mirror: true } : null;
      const fill = node => {
        if (node.stripId) map.set(stripRef(node.stripId), effect);
        else { map.set(layerRef(node.id), effect); node.children.forEach(fill); }
      };
      fill(layer);
    }
    for (const strip of strips) {
      if (map.has(stripRef(strip.id))) continue;
      const own = stripLookOf(resolved, strip.id);
      map.set(stripRef(strip.id), { patternId: own ? own.patternId : sectionPattern(strip.id), from: '', own: true });
    }
    return map;
  }, [resolved, strips, sectionTargets]);

  // The pixel amount, then the swatch of the pattern playing there as the last thing in the row.
  const pixelCell = (id, count, selected, ref) => {
    const effect = effects.get(ref);
    const pattern = effect?.patternId ? REAL_PATTERN_BY_ID.get(effect.patternId) : null;
    const label = pattern ? `Plays ${pattern.label}${effect.mirror ? `, mirroring ${effect.from}` : effect.own || !effect.from ? '' : `, from ${effect.from}`}` : 'No pattern yet';
    return <>
      <span className={`lyr-pixels${selected ? ' is-selected' : ''}`} data-testid={`layer-pixels-${id}`}>{count}</span>
      <span className={`lyr-fx${pattern ? '' : ' is-empty'}${effect?.own ? ' is-own' : ''}`} title={label}
            data-testid={`layer-effect-${id}`} data-pattern={pattern ? effect.patternId : undefined}
            style={pattern ? { background: patternGradient(pattern) } : undefined}/>
      <span className={`lyr-target${selected ? ' is-on' : ''}`} data-testid={`layer-target-${id}`} title="Select" aria-hidden="true"><i/></span>
    </>;
  };

  const stripRow = (strip, depth) => {
    const ref = stripRef(strip.id);
    const selected = stripIsSelected(strip.id);
    const isHidden = Boolean(hidden?.[strip.id]);
    const flip = actions().flipInfo?.(strip.id) || { flipped: false, reason: '' };
    const pin = pinOf.get(strip.id);
    const isRenaming = renaming?.kind === 'strip' && renaming.id === strip.id;
    const pick = event => {
      if (suppressClickRef.current) return;
      selectStripRow(strip.id, event.shiftKey || event.metaKey || event.ctrlKey);
    };
    return (
      <div key={ref} {...rowProps(ref, depth, strip.name, selected, isHidden)}
           title={rowTitle(strip.name)}
           data-testid={`layer-strip-${strip.id}`} aria-keyshortcuts="F2 Enter Alt+ArrowUp Alt+ArrowDown"
           onClick={pick} onDoubleClick={openOptionsFromRow('strip', strip.id)}
           onKeyDown={event => {
             if (event.target !== event.currentTarget) return;
             if (event.key === 'F2') { event.preventDefault(); setRenaming({ kind: 'strip', id: strip.id }); }
             else if (event.altKey && event.key === 'ArrowUp') { event.preventDefault(); nudge(ref, -1); }
             else if (event.altKey && event.key === 'ArrowDown') { event.preventDefault(); nudge(ref, 1); }
             else if (event.key === 'ArrowUp') { event.preventDefault(); focusSibling(event, -1); }
             else if (event.key === 'ArrowDown') { event.preventDefault(); focusSibling(event, 1); }
             else if (event.key === ' ') { event.preventDefault(); pick(event); }
             else if (event.key === 'Enter') { event.preventDefault(); setOptionsTarget({ kind: 'strip', id: strip.id }); }
           }}>
        <span className="lyr-colorbar" style={{ background: tints.stripTints.get(strip.id) }} aria-hidden="true"/>
        <button type="button" className="lyr-eye" data-no-drag data-testid={`layer-eye-${strip.id}`}
                aria-label={`${isHidden ? 'Show' : 'Hide'} ${strip.name}`} title={isHidden ? 'Show this strip' : 'Hide this strip'}
                onClick={event => { event.stopPropagation(); setHidden(current => ({ ...current, [strip.id]: !current[strip.id] })); }}>
          {isHidden ? Icon.eyeOff : Icon.eye}
        </button>
        {pin == null
          ? <span className="lyr-tab is-mix" title="Not on an output yet" aria-hidden="true">-</span>
          : <span className="lyr-tab" style={{ background: schematicStripColor(strip, gpioColors) }} title={`GPIO ${pin}`} aria-hidden="true">{pin}</span>}
        <span className="lyr-indent" aria-hidden="true"/>
        <span className="lyr-arrow-gap" aria-hidden="true"/>
        {isRenaming
          ? <NameField value={strip.name} label={`New name for ${strip.name}`}
                       onCommit={name => renameStrip(strip.id, name)} onDone={() => setRenaming(null)}/>
          : <span className="lyr-name"
                  onDoubleClick={event => { event.stopPropagation(); setRenaming({ kind: 'strip', id: strip.id }); }}>{strip.name}</span>}
        {flip.flipped && <span className="lyr-mark" title="Reversed: fed from the far end">{Icon.flip}</span>}
        {pixelCell(strip.id, strip.pixelCount, selected, stripRef(strip.id))}
      </div>
    );
  };

  const layerRow = (row, depth) => {
    const { layer } = row;
    const ref = layerRef(layer.id);
    const selected = liveLayerSel.includes(layer.id);
    const open = !closed.has(layer.id);
    const ids = stripIdsIn(layer);
    const allHidden = ids.length > 0 && ids.every(id => hidden?.[id]);
    const pins = new Set(ids.map(id => pinOf.get(id)));
    const firstStrip = stripById.get(ids[0]);
    const onePin = ids.length > 0 && pins.size === 1 && pinOf.has(ids[0]) && firstStrip;
    const pixels = ids.reduce((sum, id) => sum + (Number(stripById.get(id)?.pixelCount) || 0), 0);
    const source = layer.mirrorOf ? findLayer(grouping, layer.mirrorOf) : null;
    // Both ends of a mirror link are marked, and selecting one lights up the other.
    const copies = mirroredBy.get(layer.id) || [];
    const partnerSelected = (source && liveLayerSel.includes(source.id)) || copies.some(copy => liveLayerSel.includes(copy.id));
    const isRenaming = renaming?.kind === 'layer' && renaming.id === layer.id;
    const pick = event => {
      if (suppressClickRef.current) return;
      selectLayer(layer.id, event.shiftKey || event.metaKey || event.ctrlKey);
    };
    return (
      <div key={ref} className="lyr-node">
        <div {...rowProps(ref, depth, layer.name, selected, allHidden, open)}
             data-mirror-link={source ? 'copy' : copies.length ? 'source' : undefined}
             data-mirror-partner={partnerSelected || undefined}
             title={rowTitle(layer.name)}
             data-testid={`layer-row-${layer.id}`} aria-keyshortcuts="F2 Enter Delete Alt+ArrowUp Alt+ArrowDown"
             onClick={pick} onDoubleClick={openOptionsFromRow('layer', layer.id)}
             onKeyDown={event => {
               if (event.target !== event.currentTarget) return;
               if (event.key === 'F2') { event.preventDefault(); setRenaming({ kind: 'layer', id: layer.id }); }
               else if (event.key === 'Delete' || event.key === 'Backspace') { event.preventDefault(); deleteLayers(selected ? liveLayerSel : [layer.id]); }
               else if (event.altKey && event.key === 'ArrowUp') { event.preventDefault(); nudge(ref, -1); }
               else if (event.altKey && event.key === 'ArrowDown') { event.preventDefault(); nudge(ref, 1); }
               else if (event.key === 'ArrowUp') { event.preventDefault(); focusSibling(event, -1); }
               else if (event.key === 'ArrowDown') { event.preventDefault(); focusSibling(event, 1); }
               else if (event.key === 'ArrowRight' && !open) { event.preventDefault(); toggleOpen(layer.id); }
               else if (event.key === 'ArrowLeft' && open) { event.preventDefault(); toggleOpen(layer.id); }
               else if (event.key === ' ') { event.preventDefault(); pick(event); }
               else if (event.key === 'Enter') { event.preventDefault(); setOptionsTarget({ kind: 'layer', id: layer.id }); }
             }}>
          <span className="lyr-colorbar" style={{ background: tints.layerTints.get(layer.id) }} aria-hidden="true"/>
          <button type="button" className="lyr-eye" data-no-drag data-testid={`layer-eye-${layer.id}`}
                  aria-label={`${allHidden ? 'Show' : 'Hide'} ${layer.name}`} title={allHidden ? 'Show everything in this layer' : 'Hide everything in this layer'}
                  onClick={event => {
                    event.stopPropagation();
                    setHidden(current => { const next = { ...current }; for (const id of ids) next[id] = !allHidden; return next; });
                  }}>
            {allHidden ? Icon.eyeOff : Icon.eye}
          </button>
          {!ids.length
            ? <span className="lyr-tab is-empty" title="No strips yet" aria-hidden="true"/>
            : onePin
              ? <span className="lyr-tab" style={{ background: schematicStripColor(firstStrip, gpioColors) }} title={`GPIO ${pinOf.get(ids[0])}`} aria-hidden="true">{pinOf.get(ids[0])}</span>
              : <span className="lyr-tab is-mix" title="Strips on several GPIOs" aria-hidden="true">mix</span>}
          <span className="lyr-indent" aria-hidden="true"/>
          <button type="button" className="lyr-arrow" data-no-drag data-testid={`layer-arrow-${layer.id}`} tabIndex={-1}
                  aria-label={`${open ? 'Close' : 'Open'} ${layer.name}`} title={open ? 'Close this layer' : 'Open this layer'}
                  onClick={event => { event.stopPropagation(); toggleOpen(layer.id); }}>{Icon.chevron}</button>
          {isRenaming
            ? <NameField value={layer.name} label={`New name for ${layer.name}`}
                         onCommit={name => update(current => renameLayer(current, grouping.id, layer.id, name))} onDone={() => setRenaming(null)}/>
            : <span className="lyr-name lyr-layer-name"
                    onDoubleClick={event => { event.stopPropagation(); setRenaming({ kind: 'layer', id: layer.id }); }}>{layer.name}</span>}
          {/* Marks, not buttons: a click in the middle of a row must select that row. */}
          {source && <span className="lyr-mark lyr-mark-mirror" data-testid={`layer-mirror-mark-${layer.id}`}
                           title={`Mirrors ${source.name}. To unlink, select this layer and press Mirror.`}>{Icon.mirror}<span>{source.name}</span></span>}
          {copies.length > 0 && <span className="lyr-mark lyr-mark-mirror is-source" data-testid={`layer-mirrored-by-${layer.id}`}
                           title={`Mirrored by ${copies.map(copy => copy.name).join(', ')}`}>{Icon.mirror}<span>{copies.map(copy => copy.name).join(', ')}</span></span>}
          {pixelCell(layer.id, pixels, selected, layerRef(layer.id))}
        </div>
      </div>
    );
  };

  // The Mirror button: with two layers selected, the lower one mirrors the
  // upper one. With one mirroring layer selected, it removes the link.
  const mirrorAction = (() => {
    const picked = rows.filter(row => row.type === 'layer' && liveLayerSel.includes(row.layer.id)).map(row => row.layer);
    if (picked.length === 1 && picked[0].mirrorOf) return { kind: 'remove', copy: picked[0] };
    if (picked.length !== 2) return null;
    const [source, copy] = picked;
    if (canMirror(grouping, copy.id, source.id)) return { kind: 'link', source, copy };
    if (canMirror(grouping, source.id, copy.id)) return { kind: 'link', source: copy, copy: source };
    return null;
  })();
  const hasLayers = grouping.layers.length > 0;
  const onlyOneLayer = liveLayerSel.length === 1;
  const layerCount = rows.filter(row => row.type === 'layer').length;

  // What the Pattern panel edits: one selected layer, or else one selected strip.
  // A strip inside a mirror layer cannot hold a pattern: it carries the layer it shows instead.
  const loneStripIds = [...selectedIds].filter(id => stripById.has(id) && stripIsSelected(id));
  let patternTarget = { kind: 'none' };
  if (liveLayerSel.length === 1 && loneStripIds.length === 0) {
    const layer = findLayer(resolved, liveLayerSel[0]);
    if (layer) {
      const parentId = info.get(layerRef(layer.id))?.parentId;
      patternTarget = { kind: 'layer', layer, path: layerPath(layer.id), parentName: parentId ? findLayer(grouping, parentId)?.name || '' : '' };
    }
  } else if (liveLayerSel.length === 0 && loneStripIds.length === 1) {
    const strip = stripById.get(loneStripIds[0]);
    const node = info.get(stripRef(strip.id));
    const owner = node && !node.unsorted && node.parentId ? findLayer(grouping, node.parentId) : null;
    const mirrorSource = mirrorSourceOfRef(stripRef(strip.id));
    const look = stripLookOf(resolved, strip.id);
    patternTarget = owner
      ? { kind: 'strip-in-layer', stripId: strip.id, stripName: strip.name, layerId: owner.id, layerName: owner.name, look, mirrorSource }
      : { kind: 'loose-strip', stripId: strip.id, stripName: strip.name, look, mirrorSource: null };
  }
  const selectNewLayer = layerId => { setLayerSel(new Set([layerId])); selectStrips?.([]); };
  const duplicateSelected = () => {
    if (liveLayerSel.length !== 1) return;
    update(current => {
      const made = duplicateLayer(current, grouping.id, liveLayerSel[0], { mirror: false });
      if (made.layerId) selectNewLayer(made.layerId);
      return made.state;
    });
  };

  // A new arrangement starts as a copy of the open one and asks for its name straight away.
  function duplicateArrangement() {
    setMenu(null);
    update(current => {
      const open = activeGrouping(current);
      const next = addGrouping(current, `${open.name} copy`);
      setRenaming({ kind: 'grouping', id: next.activeId });
      return next;
    });
  }

  // A new arrangement with one layer per GPIO pin, as one undo step. It is named By GPIO, then By GPIO 2, 3...
  function arrangementFromPins() {
    setMenu(null);
    const buckets = pinBuckets();
    update(current => {
      const taken = new Set(current.groupings.map(item => item.name));
      let name = 'By GPIO';
      for (let n = 2; taken.has(name); n += 1) name = `By GPIO ${n}`;
      const blank = addBlankGrouping(current, name);
      return seedGrouping(blank, blank.activeId, buckets);
    });
  }

  if (mode === 'wiring') {
    return (
      <section className="lyr lyr-shell" data-testid="layers-panel" aria-label="Layers">
        <WiringPanel state={state} actionsRef={actionsRef} locked={wiringLocked}
                     onLock={onLockWiring} onUnlock={onUnlockWiring}
                     onOpenOptions={stripId => setOptionsTarget({ kind: 'strip', id: stripId })}
                     onSplit={stripId => {
                       // Split where the wiring is set up; the new half stays beside its strip in every arrangement.
                       const made = actionsRef?.current?.split?.(stripId);
                       if (!made) return actionsRef?.current?.splitReason?.(stripId) || 'This strip could not be split.';
                       update(current => insertStripAfter(current, stripId, made));
                       // Keep the new half right after its strip on the wire, once the project knows it.
                       requestAnimationFrame(() => requestAnimationFrame(() => {
                         actionsRef?.current?.moveStripsInGpioOrder?.([made], stripId, 'after');
                       }));
                       return '';
                     }}/>
        {optionsTarget && (
          <LayerOptions groupings={groupings} resolved={resolved} onEditSwatch={editSwatchFromOptions}
                        target={optionsTarget} onClose={closeOptions} grouping={grouping} groupingId={grouping.id} update={update}
                        stripById={stripById} pinOf={pinOf} gpioColors={gpioColors} hidden={hidden} setHidden={setHidden} wiringLocked={wiringLocked}
                        actionsRef={actionsRef} renameStrip={renameStrip} layerPath={layerPath} onDuplicated={selectNewLayer}/>
        )}
        {editingSwatch && (
          <SwatchOptions groupings={groupings} update={update} swatchId={editingSwatch} onSwitch={setEditingSwatch} onClose={closeSwatchOptions}/>
        )}
      </section>
    );
  }

  return (
    <section ref={panelRef} className={`lyr${drag || swatchDrag ? ' is-dragging' : ''}`} data-testid="layers-panel" aria-label="Layers">
      <PatternPanel groupings={groupings} groupingId={grouping.id} target={patternTarget} update={update}
                    recent={recent} onPicked={patternClicked} onEditSwatch={setEditingSwatch}
                    swatchDrag={{ handlers: swatchHandlers, suppressClickRef: swatchSuppressClick, draggingId: swatchDrag?.swatchId }}/>

      <div className="pnl-bar" data-testid="layers-titlebar" title="Double-click to fold or unfold"
           onDoubleClick={() => setTreeCollapsed(!treeCollapsed)}>
        <button type="button" className="pnl-fold" data-testid="layers-fold" aria-expanded={!treeCollapsed} aria-controls="lyr-scroll"
                aria-label={treeCollapsed ? 'Open the Layers panel' : 'Fold the Layers panel away'} title={treeCollapsed ? 'Open the Layers panel' : 'Fold the Layers panel away'}
                onClick={() => setTreeCollapsed(!treeCollapsed)} onDoubleClick={event => event.stopPropagation()}>{Icon.chevron}</button>
        <span className="pnl-title">Layers</span>
        <span className="pnl-sub">{layerCount === 1 ? '1 layer' : `${layerCount} layers`}</span>
      </div>

      {!treeCollapsed && <div className="arr-wrap">
        <div className="arr-tabs" ref={tabsRef} data-testid="arrangement-tabs" role="tablist" aria-label="Arrangements">
          <div className="arr-strip">
            {shownIndexes.map(index => {
              const item = arrangements[index];
              const open = item.id === grouping.id;
              if (renaming?.kind === 'grouping' && renaming.id === item.id) {
                return <span key={item.id} className={`arr-tab arr-tab-edit${open ? ' is-open' : ''}`}>
                  <NameField value={item.name} label={`New name for ${item.name}`}
                             onCommit={name => update(current => renameGrouping(current, item.id, name))} onDone={() => setRenaming(null)}/>
                </span>;
              }
              return <button key={item.id} type="button" role="tab" className={`arr-tab${open ? ' is-open' : ''}`} aria-selected={open}
                             tabIndex={open ? 0 : -1} data-testid={`grouping-${item.id}`} title={item.name}
                             onClick={() => update(current => selectGrouping(current, item.id))}
                             onDoubleClick={() => setRenaming({ kind: 'grouping', id: item.id })}
                             onKeyDown={event => {
                               const at = shownIndexes.indexOf(index);
                               let target = null;
                               if (event.key === 'ArrowRight') target = arrangements[shownIndexes[(at + 1) % shownIndexes.length]];
                               else if (event.key === 'ArrowLeft') target = arrangements[shownIndexes[(at - 1 + shownIndexes.length) % shownIndexes.length]];
                               else if (event.key === 'Home') target = arrangements[shownIndexes[0]];
                               else if (event.key === 'End') target = arrangements[shownIndexes[shownIndexes.length - 1]];
                               if (!target) return;
                               event.preventDefault();
                               tabFocusRef.current = target.id;
                               update(current => selectGrouping(current, target.id));
                             }}>
                <span className="arr-tab-name">{item.name}</span>
              </button>;
            })}
          </div>
          <div className="arr-fixed">
            {hiddenN > 0 && <button type="button" className="arr-btn arr-overflow" data-testid="grouping-overflow" data-arr-menu data-arr-menu-button="overflow"
                                    aria-haspopup="menu" aria-expanded={menu === 'overflow'} aria-label={`${hiddenN} more arrangements`} title={`${hiddenN} more arrangements`}
                                    onClick={() => setMenu(menu === 'overflow' ? null : 'overflow')}>{'»'}{hiddenN}</button>}
            <button type="button" className="arr-btn" data-arr-fixed data-testid="grouping-add" aria-label="New arrangement"
                    title="New arrangement, a copy of this one" onClick={duplicateArrangement}>{Icon.plus}</button>
            <button type="button" className="arr-btn" data-arr-fixed data-arr-menu data-arr-menu-button="more" data-testid="grouping-menu"
                    aria-haspopup="menu" aria-expanded={menu === 'more'} aria-label="Arrangement actions" title="Arrangement actions"
                    onClick={() => setMenu(menu === 'more' ? null : 'more')}>{Icon.more}</button>
          </div>
        </div>
        {menu && <div className="arr-menu" ref={menuListRef} role="menu" data-arr-menu
                      data-testid={menu === 'more' ? 'grouping-menu-list' : 'grouping-overflow-list'}
                      aria-label={menu === 'more' ? 'Arrangement actions' : 'More arrangements'}
                      onKeyDown={event => {
                        const items = [...event.currentTarget.querySelectorAll('[role="menuitem"]')];
                        const at = items.indexOf(document.activeElement);
                        if (event.key === 'ArrowDown') { event.preventDefault(); items[(at + 1) % items.length]?.focus(); }
                        else if (event.key === 'ArrowUp') { event.preventDefault(); items[(at - 1 + items.length) % items.length]?.focus(); }
                        else if (event.key === 'Home') { event.preventDefault(); items[0]?.focus(); }
                        else if (event.key === 'End') { event.preventDefault(); items[items.length - 1]?.focus(); }
                        else if (event.key === 'Tab') setMenu(null);
                      }}>
          {menu === 'more' ? <>
            <button type="button" role="menuitem" className="arr-item" data-testid="grouping-duplicate" onClick={duplicateArrangement}>Duplicate "{grouping.name}"</button>
            <button type="button" role="menuitem" className="arr-item" data-testid="grouping-from-pins" onClick={arrangementFromPins}>New from GPIO pins</button>
            <button type="button" role="menuitem" className="arr-item" data-testid="grouping-rename-open"
                    onClick={() => { setMenu(null); setRenaming({ kind: 'grouping', id: grouping.id }); }}>Rename</button>
            <button type="button" role="menuitem" className="arr-item" data-testid="grouping-remove" aria-disabled={arrangementCount < 2 || undefined}
                    title={arrangementCount < 2 ? 'The last arrangement cannot be deleted' : `Delete "${grouping.name}". The strips are not touched.`}
                    onClick={() => {
                      if (arrangementCount < 2) return;
                      closeMenu(true);
                      if (window.confirm(`Delete the arrangement "${grouping.name}"? The strips themselves stay.`)) update(current => removeGrouping(current, grouping.id));
                    }}>Delete</button>
          </> : hiddenArrangements.map(item => (
            <button key={item.id} type="button" role="menuitem" className="arr-item" data-testid={`grouping-overflow-${item.id}`} title={item.name}
                    onClick={() => { setMenu(null); tabFocusRef.current = item.id; update(current => selectGrouping(current, item.id)); }}>{item.name}</button>
          ))}
        </div>}
      </div>}

      {!treeCollapsed && <div className="lyr-scroll" id="lyr-scroll">
        {hasLayers && <div className="lyr-tree" role="tree" aria-label="Layers" aria-multiselectable="true"
                                title="Order listed is the order it plays.">
          {visible.map(row => (row.type === 'layer' ? layerRow(row, row.depth) : (() => {
            const strip = stripById.get(row.stripId);
            return strip ? stripRow(strip, row.depth) : null;
          })()))}
        </div>}

        {unsorted.length > 0 && (
          <div className="lyr-unsorted" data-layer-unsorted data-drop={drag?.allowed && drag.drop?.kind === 'unsorted' ? 'into' : undefined}>
            {!hasLayers && (
              <div className="lyr-help">
                <div>
                  <button type="button" className="btn" data-testid="layer-seed-pins" onClick={seedByPin}>One layer per GPIO pin</button>
                  <button type="button" className="btn" onClick={newLayer}>New layer</button>
                </div>
              </div>
            )}
            <div className="lyr-section-head" title="Strips in no layer. Each plays on its own. Drag them into a layer to join it.">
              <span>{hasLayers ? 'Loose strips' : 'Strips'} · {unsorted.length}</span>
            </div>
            <div role="tree" aria-label="Loose strips" aria-multiselectable="true">{unsorted.map(strip => stripRow(strip, 0))}</div>
          </div>
        )}
        {unsorted.length === 0 && hasLayers && (
          <div className="lyr-unsorted lyr-unsorted-empty" data-layer-unsorted data-drop={drag?.allowed && drag.drop?.kind === 'unsorted' ? 'into' : undefined}>
            <span>Loose strips</span>
          </div>
        )}
        <div className="lyr-tail" data-layer-tail data-drop={drag?.allowed && drag.drop?.kind === 'tail' ? 'tail' : undefined}/>
      </div>}

      {ledError && <p className="lyr-foot-error" role="alert">{ledError}</p>}

      <div className="lyr-foot">
        <LedTotal state={state} testId="layer-total-leds" wrapTestId="layer-totals" onError={showLedError}/>
        <button type="button" className="lyr-icon" data-layer-new data-testid="layer-new" aria-label="New layer" title="New layer"
                data-drop={drag?.allowed && drag.drop?.kind === 'new' || undefined} onClick={newLayer}>{Icon.plus}</button>
        <button type="button" className="lyr-icon" data-testid="layer-new-sublayer" disabled={!onlyOneLayer}
                aria-label="New sublayer" title="New sublayer inside the selected layer"
                onClick={newSublayer}>{Icon.sublayer}</button>
        <button type="button" className="lyr-mirror-btn" data-testid="layer-mirror" disabled={!mirrorAction}
                aria-pressed={mirrorAction?.kind === 'remove'}
                title={mirrorAction?.kind === 'link' ? `Make ${mirrorAction.copy.name} mirror ${mirrorAction.source.name}: it will show the same thing, top to bottom`
                  : mirrorAction?.kind === 'remove' ? `${mirrorAction.copy.name} mirrors another layer. Press to remove the link.`
                  : 'Mirror: select two layers. The lower one will show what the upper one shows.'}
                onClick={() => update(current => setLayerMirror(current, grouping.id, mirrorAction.copy.id, mirrorAction.kind === 'link' ? mirrorAction.source.id : null))}>
          {Icon.mirror}<span>Mirror</span>
        </button>
        <button type="button" className="lyr-icon" data-testid="layer-duplicate" disabled={!onlyOneLayer}
                aria-label="Duplicate selected layer" title="Duplicate the selected layer (structure and patterns, not strips)"
                onClick={duplicateSelected}>{Icon.duplicate}</button>
        <button type="button" className="lyr-icon lyr-trash" data-testid="layer-delete" disabled={!liveLayerSel.length}
                aria-label="Delete selected layers" title="Delete the selected layers. Their strips go back to Loose strips."
                onClick={() => deleteLayers(liveLayerSel)}>{Icon.trash}</button>
      </div>

      {optionsTarget && (
        <LayerOptions groupings={groupings} resolved={resolved} onEditSwatch={editSwatchFromOptions}
                        target={optionsTarget} onClose={closeOptions} grouping={grouping} groupingId={grouping.id} update={update}
                      stripById={stripById} pinOf={pinOf} gpioColors={gpioColors} hidden={hidden} setHidden={setHidden} wiringLocked={wiringLocked}
                      actionsRef={actionsRef} renameStrip={renameStrip} layerPath={layerPath} onDuplicated={selectNewLayer}/>
      )}
      {editingSwatch && (
        <SwatchOptions groupings={groupings} update={update} swatchId={editingSwatch} onSwitch={setEditingSwatch} onClose={closeSwatchOptions}/>
      )}

      {swatchDrag && (() => {
        const pattern = REAL_PATTERN_BY_ID.get(swatchOf(groupings, swatchDrag.swatchId)?.patternId);
        return (
          <div className="ptn-ghost" data-testid="pattern-drag-ghost" style={{ left: swatchDrag.x + 10, top: swatchDrag.y + 10 }} aria-hidden="true">
            <span className="ptn-ghost-chip" style={pattern?.pal?.length ? { background: `linear-gradient(90deg, ${[...pattern.pal, ...pattern.pal].join(', ')})` } : undefined}/>
            <span className="ptn-ghost-name">{swatchDrag.label}</span>
          </div>
        );
      })()}

      {drag && <div className={`lyr-ghost${drag.allowed ? '' : ' is-blocked'}`} style={{ left: drag.x, top: drag.y }} aria-hidden="true">
        {drag.label}{drag.ids.length > 1 ? ` +${drag.ids.length - 1}` : ''}
      </div>}
    </section>
  );
}
