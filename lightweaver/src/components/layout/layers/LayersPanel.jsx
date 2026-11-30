import { useEffect, useMemo, useRef, useState } from 'react';
import './layers-panel.css';
import { useProject } from '../../../state/ProjectContext.jsx';
import {
  activeGrouping, addGrouping, addLayer, canMoveNodes, findLayer, flattenGrouping, insertStripAfter, layerRef,
  mirrorChoices, moveNodes, removeGrouping, removeLayer, renameGrouping, renameLayer, seedGrouping, selectGrouping,
  setLayerMirror, stripIdsIn, stripRef, unsortedStripIds,
} from '../../../lib/groupings.js';
import { svgLayerStripId } from '../../../lib/svgLayerWiring.js';
import { schematicStripColor } from '../shared/gpioColors.js';
import { useGroupings } from '../hooks/useGroupings.js';
import { usePointerDrag } from './usePointerDrag.js';

// The Layers panel, laid out like Illustrator's.
//
// - Layers hold strips and other layers, to any depth. A layer opens and closes
//   with its arrow, hides with its eye, renames in place, and drags anywhere.
// - The order listed is the order it plays: a layer plays as one line through
//   everything inside it, top to bottom.
// - Mirror is a link: a layer can show what another layer shows. Choose the
//   source in the line that opens under the layer.
// - Strips are the physical truth (pin colour, pixel count, flip, split). Those
//   are the same in every grouping and go through the strip's own handlers.
// - The switch at the top picks which grouping is shown and played.

const Icon = {
  chevron: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m6 4 4 4-4 4"/></svg>,
  flip: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 5.5h10m-2.5-2.5 2.5 2.5-2.5 2.5M13.5 10.5h-10m2.5-2.5-2.5 2.5 2.5 2.5"/></svg>,
  split: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 8h4.5M9.5 8H14M9.5 3.5l-3 9"/></svg>,
  mirror: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2v12M5.500 5 2.500 8l3 3zM10.500 5l3 3-3 3z"/></svg>,
  plus: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg>,
  pencil: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m10 3.500 2.500 2.500L6 12.500l-3 .500.500-3zM9 4.500 11.500 7"/></svg>,
  eye: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.500 8S4 3.500 8 3.500 14.500 8 14.500 8 12 12.500 8 12.500 1.500 8 1.500 8z"/><circle cx="8" cy="8" r="2"/></svg>,
  eyeOff: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.500 8S4 3.500 8 3.500c.9 0 1.700.2 2.400.5M14.500 8s-2.500 4.500-6.500 4.500c-.9 0-1.700-.2-2.400-.5M2.500 2.500l11 11"/></svg>,
  trash: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.500 4.500h11M6 4.500V3h4v1.500M4 4.500l.6 8.500h6.800l.6-8.500M6.500 7v4M9.500 7v4"/></svg>,
  sublayer: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 2.500v7h3.500M6.500 9.500 5 8m1.500 1.500L5 11M9 7.500h4.500v5H9z"/></svg>,
};

function NameField({ value, label, onCommit, onDone }) {
  const [draft, setDraft] = useState(value);
  const ref = useRef(null);
  useEffect(() => { ref.current?.select(); }, []);
  const finish = save => {
    const clean = draft.trim();
    if (save && clean && clean !== value) onCommit(clean);
    onDone();
  };
  return <input ref={ref} className="lyr-name-field" value={draft} aria-label={label}
    onChange={event => setDraft(event.target.value)}
    onBlur={() => finish(true)}
    onClick={event => event.stopPropagation()}
    onDoubleClick={event => event.stopPropagation()}
    onKeyDown={event => {
      event.stopPropagation();
      if (event.key === 'Enter') { event.preventDefault(); finish(true); }
      if (event.key === 'Escape') { event.preventDefault(); finish(false); }
    }}/>;
}

function CountField({ strip, onCommit }) {
  const [draft, setDraft] = useState(null);
  useEffect(() => setDraft(null), [strip.id, strip.pixelCount]);
  const commit = () => {
    const count = Number(draft);
    setDraft(null);
    if (draft !== null && Number.isSafeInteger(count) && count >= 1 && count !== strip.pixelCount) onCommit(count);
  };
  return <input className="lyr-count" type="number" min="1" inputMode="numeric" value={draft ?? strip.pixelCount}
    aria-label={`${strip.name} pixels`} title="Pixels on this strip"
    onFocus={event => event.target.select()}
    onChange={event => setDraft(event.target.value)}
    onBlur={commit}
    onClick={event => event.stopPropagation()}
    onKeyDown={event => {
      event.stopPropagation();
      if (event.key === 'Enter') event.currentTarget.blur();
      if (event.key === 'Escape') { setDraft(null); event.currentTarget.blur(); }
    }}/>;
}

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

const isLayerRef = ref => ref.startsWith('layer:');
const idOfRef = ref => ref.slice(ref.indexOf(':') + 1);
const nodeRef = node => (node.stripId ? stripRef(node.stripId) : layerRef(node.id));

export function LayersPanel({ state, actionsRef }) {
  const { projectId, selectStrips } = useProject();
  const {
    strips, gpioColors, hidden, setHidden, layers: vectorLayers, selStripId, selectedStripIds, selectStrip, toggleStripSel, renameStrip,
  } = state;
  const [groupings, update] = useGroupings(projectId, strips);
  const grouping = activeGrouping(groupings);
  const stripById = useMemo(() => new Map(strips.map(strip => [strip.id, strip])), [strips]);
  // Strips not in a layer are listed in wire order, pin by pin.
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
  const [mirrorOpen, setMirrorOpen] = useState(() => new Set());
  const [message, setMessage] = useState('');
  const key = closedKey(projectId, grouping.id);
  const [closedStore, setClosedStore] = useState(() => ({ key, set: readClosed(key) }));
  const closed = closedStore.key === key ? closedStore.set : readClosed(key);
  const setClosedIds = change => {
    const next = change(closed);
    writeClosed(key, next);
    setClosedStore({ key, set: next });
  };
  const panelRef = useRef(null);
  const focusAfterRef = useRef(null);
  const seededFor = useRef(new Set());
  const actions = () => actionsRef?.current || {};

  // The tree, flattened once: where each node sits, and which rows show.
  const rows = useMemo(() => flattenGrouping(grouping), [grouping]);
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

  // Position numbers inside a layer that mirrors another, in the accent colour.
  const mirrorOrder = useMemo(() => {
    const map = new Map();
    for (const row of rows) {
      if (row.type !== 'layer' || !row.layer.mirrorOf) continue;
      stripIdsIn(row.layer).forEach((id, index) => map.set(id, index + 1));
    }
    return map;
  }, [rows]);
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

  const splitStrip = stripId => {
    const made = actions().split?.(stripId);
    if (!made) { setMessage(actions().splitReason?.(stripId) || 'This strip could not be split.'); return; }
    setMessage('');
    update(current => insertStripAfter(current, stripId, made));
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

  const seedByPin = () => {
    const buckets = (gpioColors?.groups || [])
      .map(group => ({ name: `GPIO ${group.output.pin}`, stripIds: group.strips.filter(Boolean).map(strip => strip.id) }))
      .filter(bucket => bucket.stripIds.length);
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
    return {
      className: `lyr-row${selected ? ' is-selected' : ''}${isHidden ? ' is-hidden' : ''}${lifted ? ' is-lifted' : ''}`,
      role: 'treeitem', 'aria-level': depth + 1, 'aria-selected': selected, 'aria-expanded': expanded,
      tabIndex: 0, 'data-layer-ref': ref, 'data-drop': mark,
      style: { '--depth': depth, ...(markDepth != null ? { '--drop-depth': markDepth } : {}) },
      ...handlers('node', dragIdsFor(ref), name),
    };
  };

  const stripRow = (strip, depth) => {
    const ref = stripRef(strip.id);
    const selected = stripIsSelected(strip.id);
    const isHidden = Boolean(hidden?.[strip.id]);
    const flip = actions().flipInfo?.(strip.id) || { flipped: false, reason: '' };
    const pin = pinOf.get(strip.id);
    const isRenaming = renaming?.kind === 'strip' && renaming.id === strip.id;
    const order = mirrorOrder.get(strip.id);
    const splitReason = actions().splitReason?.(strip.id);
    const pick = event => {
      if (suppressClickRef.current) return;
      selectStripRow(strip.id, event.shiftKey || event.metaKey || event.ctrlKey);
    };
    return (
      <div key={ref} {...rowProps(ref, depth, strip.name, selected, isHidden)}
           data-testid={`layer-strip-${strip.id}`} aria-keyshortcuts="F2 Alt+ArrowUp Alt+ArrowDown"
           onClick={pick}
           onKeyDown={event => {
             if (event.target !== event.currentTarget) return;
             if (event.key === 'F2') { event.preventDefault(); setRenaming({ kind: 'strip', id: strip.id }); }
             else if (event.altKey && event.key === 'ArrowUp') { event.preventDefault(); nudge(ref, -1); }
             else if (event.altKey && event.key === 'ArrowDown') { event.preventDefault(); nudge(ref, 1); }
             else if (event.key === 'ArrowUp') { event.preventDefault(); focusSibling(event, -1); }
             else if (event.key === 'ArrowDown') { event.preventDefault(); focusSibling(event, 1); }
             else if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); pick(event); }
           }}>
        <button type="button" className="lyr-eye" data-no-drag data-testid={`layer-eye-${strip.id}`}
                aria-label={`${isHidden ? 'Show' : 'Hide'} ${strip.name}`} title={isHidden ? 'Show this strip' : 'Hide this strip'}
                onClick={event => { event.stopPropagation(); setHidden(current => ({ ...current, [strip.id]: !current[strip.id] })); }}>
          {isHidden ? Icon.eyeOff : Icon.eye}
        </button>
        <span className="lyr-bar" style={{ background: schematicStripColor(strip, gpioColors) }} aria-hidden="true"/>
        <span className="lyr-indent" aria-hidden="true"/>
        <span className="lyr-arrow-gap" aria-hidden="true"/>
        {isRenaming
          ? <NameField value={strip.name} label={`New name for ${strip.name}`}
                       onCommit={name => renameStrip(strip.id, name)} onDone={() => setRenaming(null)}/>
          : <span className="lyr-name" title={`${strip.name}. Drag to move. Double-click to rename.`}
                  onDoubleClick={() => setRenaming({ kind: 'strip', id: strip.id })}>{strip.name}</span>}
        <span className="lyr-right">
          {order != null && <span className="lyr-order" title="Position in the mirrored line">{order}</span>}
          <span className="lyr-pin" title={pin == null ? 'Not on an output yet' : `GPIO ${pin}`}>{pin ?? '–'}</span>
          <CountField strip={strip} onCommit={count => setMessage(actions().setCount?.(strip.id, count) || '')}/>
          <button type="button" className="lyr-icon" data-no-drag aria-pressed={flip.flipped} disabled={Boolean(flip.reason)}
                  aria-label={`Flip ${strip.name}`} data-testid={`layer-flip-${strip.id}`}
                  title={flip.reason || (flip.flipped ? 'Flipped: fed from the far end. Press to flip back.' : 'Flip: feed this strip from its other end')}
                  onClick={event => { event.stopPropagation(); actions().flip?.(strip.id); }}>{Icon.flip}</button>
          <button type="button" className="lyr-icon" data-no-drag aria-label={`Split ${strip.name} in two`}
                  data-testid={`layer-split-${strip.id}`}
                  title={splitReason || 'Split in two: makes a second strip from the far half'}
                  disabled={Boolean(splitReason)}
                  onClick={event => { event.stopPropagation(); splitStrip(strip.id); }}>{Icon.split}</button>
        </span>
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
    const barColor = !ids.length ? 'var(--border)' : pins.size === 1 && pinOf.has(ids[0]) && firstStrip ? schematicStripColor(firstStrip, gpioColors) : 'var(--text-lo)';
    const pixels = ids.reduce((sum, id) => sum + (Number(stripById.get(id)?.pixelCount) || 0), 0);
    const source = layer.mirrorOf ? findLayer(grouping, layer.mirrorOf) : null;
    const isRenaming = renaming?.kind === 'layer' && renaming.id === layer.id;
    const pick = event => {
      if (suppressClickRef.current) return;
      selectLayer(layer.id, event.shiftKey || event.metaKey || event.ctrlKey);
    };
    const choices = mirrorOpen.has(layer.id) ? mirrorChoices(grouping, layer.id) : [];
    return (
      <div key={ref} className="lyr-node">
        <div {...rowProps(ref, depth, layer.name, selected, allHidden, open)}
             data-testid={`layer-row-${layer.id}`} aria-keyshortcuts="F2 Delete Alt+ArrowUp Alt+ArrowDown"
             onClick={pick}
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
               else if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); pick(event); }
             }}>
          <button type="button" className="lyr-eye" data-no-drag data-testid={`layer-eye-${layer.id}`}
                  aria-label={`${allHidden ? 'Show' : 'Hide'} ${layer.name}`} title={allHidden ? 'Show everything in this layer' : 'Hide everything in this layer'}
                  onClick={event => {
                    event.stopPropagation();
                    setHidden(current => { const next = { ...current }; for (const id of ids) next[id] = !allHidden; return next; });
                  }}>
            {allHidden ? Icon.eyeOff : Icon.eye}
          </button>
          <span className="lyr-bar" style={{ background: barColor }} aria-hidden="true"/>
          <span className="lyr-indent" aria-hidden="true"/>
          <button type="button" className="lyr-arrow" data-no-drag data-testid={`layer-arrow-${layer.id}`} tabIndex={-1}
                  aria-label={`${open ? 'Close' : 'Open'} ${layer.name}`} title={open ? 'Close this layer' : 'Open this layer'}
                  onClick={event => { event.stopPropagation(); toggleOpen(layer.id); }}>{Icon.chevron}</button>
          {isRenaming
            ? <NameField value={layer.name} label={`New name for ${layer.name}`}
                         onCommit={name => update(current => renameLayer(current, grouping.id, layer.id, name))} onDone={() => setRenaming(null)}/>
            : <span className="lyr-name lyr-layer-name" title={`${layer.name}: plays top to bottom as one line. Drag to move. Double-click to rename.`}
                    onDoubleClick={() => setRenaming({ kind: 'layer', id: layer.id })}>{layer.name}</span>}
          <span className="lyr-right">
            {source && <span className="lyr-mirrors" title={`Shows what ${source.name} shows`}>mirrors {source.name}</span>}
            <span className="lyr-total" title="Pixels in this layer">{pixels} px</span>
            <button type="button" className="lyr-mirror" data-no-drag aria-pressed={Boolean(layer.mirrorOf)} aria-expanded={mirrorOpen.has(layer.id)}
                    data-testid={`layer-mirror-${layer.id}`}
                    title={layer.mirrorOf ? 'This layer mirrors another. Press to change or remove it.' : 'Mirror: show what another layer shows'}
                    onClick={event => {
                      event.stopPropagation();
                      setMirrorOpen(current => { const next = new Set(current); if (next.has(layer.id)) next.delete(layer.id); else next.add(layer.id); return next; });
                    }}>
              {Icon.mirror}<span>Mirror</span>
            </button>
          </span>
        </div>
        {mirrorOpen.has(layer.id) && (
          <div className="lyr-mirror-line" data-layer-inert>
            <label htmlFor={`lyr-mirror-select-${layer.id}`}>Mirrors</label>
            <select id={`lyr-mirror-select-${layer.id}`} data-testid={`layer-mirror-select-${layer.id}`} value={layer.mirrorOf || ''}
                    onChange={event => update(current => setLayerMirror(current, grouping.id, layer.id, event.target.value || null))}>
              <option value="">None</option>
              {choices.map(choice => <option key={choice.id} value={choice.id}>{layerPath(choice.id)}</option>)}
            </select>
          </div>
        )}
      </div>
    );
  };

  const hasLayers = grouping.layers.length > 0;
  const onlyOneLayer = liveLayerSel.length === 1;

  return (
    <section ref={panelRef} className={`lyr${drag ? ' is-dragging' : ''}`} data-testid="layers-panel" aria-label="Layers">
      <div className="lyr-groupings" role="group" aria-label="Grouping">
        {groupings.groupings.map(item => (renaming?.kind === 'grouping' && renaming.id === item.id
          ? <NameField key={item.id} value={item.name} label={`New name for ${item.name}`}
                       onCommit={name => update(current => renameGrouping(current, item.id, name))} onDone={() => setRenaming(null)}/>
          : <button key={item.id} type="button" className="lyr-grouping" aria-pressed={item.id === grouping.id}
                    data-testid={`grouping-${item.id}`}
                    title={item.id === grouping.id ? `${item.name}. Double-click to rename.` : `Show and play ${item.name}`}
                    onClick={() => update(current => selectGrouping(current, item.id))}
                    onDoubleClick={() => setRenaming({ kind: 'grouping', id: item.id })}>{item.name}</button>))}
        <button type="button" className="lyr-grouping lyr-grouping-add" data-testid="grouping-add"
                aria-label="New grouping" title="New grouping, starting as a copy of this one"
                onClick={() => update(current => {
                  // A new grouping asks for its name straight away.
                  const next = addGrouping(current);
                  setRenaming({ kind: 'grouping', id: next.activeId });
                  return next;
                })}>{Icon.plus}</button>
        <button type="button" className="lyr-icon" data-testid="grouping-rename" aria-label={`Rename the grouping ${grouping.name}`}
                title={`Rename "${grouping.name}"`}
                onClick={() => setRenaming({ kind: 'grouping', id: grouping.id })}>{Icon.pencil}</button>
        {groupings.groupings.length > 1 && <button type="button" className="lyr-grouping-remove" data-testid="grouping-remove"
                title={`Delete the grouping ${grouping.name}. The strips are not touched.`}
                onClick={() => { if (window.confirm(`Delete the grouping "${grouping.name}"? The strips themselves stay.`)) update(current => removeGrouping(current, grouping.id)); }}>
          Delete
        </button>}
      </div>

      {message && <p className="lyr-message" role="alert">{message}</p>}

      <div className="lyr-scroll">
        {hasLayers && <div className="lyr-tree" role="tree" aria-label="Layers" aria-multiselectable="true">
          {visible.map(row => (row.type === 'layer' ? layerRow(row, row.depth) : (() => {
            const strip = stripById.get(row.stripId);
            return strip ? stripRow(strip, row.depth) : null;
          })()))}
        </div>}

        {(unsorted.length > 0 || hasLayers) && (
          <div className="lyr-unsorted" data-layer-unsorted data-drop={drag?.allowed && drag.drop?.kind === 'unsorted' ? 'into' : undefined}>
            {!hasLayers && unsorted.length > 0 && (
              <div className="lyr-help">
                <p>Put strips into layers to play them as one line.</p>
                <div>
                  <button type="button" className="btn" data-testid="layer-seed-pins" onClick={seedByPin}>One layer per GPIO pin</button>
                  <button type="button" className="btn" onClick={newLayer}>New layer</button>
                </div>
              </div>
            )}
            <div className="lyr-section-head">
              <span>{hasLayers ? 'Not in a layer' : 'Strips'} · {unsorted.length}</span>
            </div>
            {unsorted.length
              ? <div role="tree" aria-label="Strips not in a layer" aria-multiselectable="true">{unsorted.map(strip => stripRow(strip, 0))}</div>
              : <p className="lyr-empty">Every strip is in a layer. Drag one here to take it out.</p>}
          </div>
        )}
        <div className="lyr-tail" data-layer-tail data-drop={drag?.allowed && drag.drop?.kind === 'tail' ? 'tail' : undefined}/>
      </div>

      <div className="lyr-foot">
        <button type="button" className="btn" data-layer-new data-testid="layer-new"
                data-drop={drag?.allowed && drag.drop?.kind === 'new' || undefined} onClick={newLayer}>
          {Icon.plus}New layer
        </button>
        <button type="button" className="btn" data-testid="layer-new-sublayer" disabled={!onlyOneLayer}
                title={onlyOneLayer ? 'Add a layer inside the selected layer' : 'Select one layer to add a sublayer inside it'}
                onClick={newSublayer}>{Icon.sublayer}New sublayer</button>
        <button type="button" className="lyr-icon lyr-trash" data-testid="layer-delete" disabled={!liveLayerSel.length}
                aria-label="Delete selected layers" title={liveLayerSel.length ? 'Delete the selected layers. Their strips stay, outside any layer.' : 'Select a layer to delete it'}
                onClick={() => deleteLayers(liveLayerSel)}>{Icon.trash}</button>
        <span className="lyr-foot-hint">Order listed is the order it plays.</span>
      </div>

      {drag && <div className={`lyr-ghost${drag.allowed ? '' : ' is-blocked'}`} style={{ left: drag.x, top: drag.y }} aria-hidden="true">
        {drag.label}{drag.ids.length > 1 ? ` +${drag.ids.length - 1}` : ''}
      </div>}
    </section>
  );
}
