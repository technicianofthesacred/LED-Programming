import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import './layout-section-board.css';
import { useProject } from '../../../state/ProjectContext.jsx';
import { deriveSectionPresentationRows } from '../../../lib/sectionPresentation.js';
import { groupSectionRows, sectionRegisterScale } from '../../../lib/sectionHierarchy.js';
import {
  dissolveSectionGroup, moveSectionGroup, moveSectionRows, orderSectionRows,
  readSectionDisplayOrder, readSectionGroups, sectionArrangementRecord,
  subscribeSectionOrganisation, writeSectionDisplayOrder, writeSectionGroups,
} from '../../../lib/sectionOrganisation.js';
import { REAL_PATTERN_BY_ID } from '../../../v3/v3-data.js';
import { schematicStripColor } from '../shared/gpioColors.js';

// The piece's sections, organised: the same groups, names and order Patterns
// shows, laid out under the artwork. Drag a section to reorder it or to move it
// into another group; drag a group by its name; double-click a name to rename.
// Arranging here never touches wiring or what the card plays (the physical
// wire order is edited in the inspector, as before).

const DRAG_START_PX = 6;
const VIEW_KEY = 'lw_layout_board_view';

// One pointer drag for both views: lifts after a few pixels, asks `resolve`
// what is under the pointer, `allows` whether that is a real move, and hands
// the drop to `commit` on release. The click that ends a drag is swallowed.
function usePointerDrag({ resolve, allows, commit, disabled = false }) {
  const [drag, setDrag] = useState(null); // { kind, ids, label, x, y, drop, allowed }
  const ref = useRef(null);
  const suppressClickRef = useRef(false);
  const live = useRef({});
  live.current = { resolve, allows, commit };
  const begin = (event, kind, ids, label) => {
    if (event.button !== 0 || disabled) return;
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

function DragGhost({ drag }) {
  if (!drag) return null;
  return <div className={`lsb-ghost${drag.allowed ? '' : ' is-blocked'}`} style={{ left: drag.x, top: drag.y }} aria-hidden="true">
    {drag.label}{drag.ids.length > 1 ? ` +${drag.ids.length - 1}` : ''}
  </div>;
}

// The wiring view: one row per output pin, its strips in the order the data
// reaches them. Dragging along a row changes the wire order; dragging to
// another pin moves the strip to that output. Both go through the inspector's
// own handlers, so every existing check still decides what is allowed.
function WiringRows({ state, wiringActionsRef, boardRef, selectedIds, onMessage }) {
  const { wiring } = useProject();
  const { strips, gpioColors, hidden, selectStrip, toggleStripSel, sectionFamilies } = state;
  const stripById = useMemo(() => new Map(strips.map(strip => [strip.id, strip])), [strips]);
  const outputs = gpioColors?.groups || [];
  const pinOf = stripId => outputs.find(group => group.strips.some(strip => strip?.id === stripId))?.output.pin;
  const actions = () => wiringActionsRef?.current || null;
  const usedPins = new Set(outputs.map(group => group.output.pin));
  const anyStripId = outputs[0]?.strips[0]?.id;
  const choices = anyStripId && actions()?.gpioChoicesForStrip ? actions().gpioChoicesForStrip(anyStripId) : [];
  const freePins = choices.filter(choice => !usedPins.has(choice.pin) && !choice.reason);
  const blockedFree = choices.find(choice => !usedPins.has(choice.pin) && /^Limit of/.test(choice.reason || ''));
  const locked = Boolean(wiring?.locked);
  const partName = strip => {
    const family = (sectionFamilies || []).find(item => item.memberIds?.includes(strip.id));
    return family ? `${family.parentName} / ${strip.name}` : strip.name;
  };

  const { drag, handlers, suppressClickRef } = usePointerDrag({
    resolve: (kind, ids, x, y) => {
      const element = document.elementFromPoint(x, y);
      if (!element || !boardRef.current?.contains(element)) return null;
      const cell = element.closest('[data-wire-strip]');
      if (cell) {
        const box = cell.getBoundingClientRect();
        return { type: 'strip', stripId: cell.dataset.wireStrip, pin: Number(cell.dataset.wirePin), place: x > box.left + box.width / 2 ? 'after' : 'before' };
      }
      const row = element.closest('[data-wire-pin-drop]');
      return row ? { type: 'pin', pin: Number(row.dataset.wirePinDrop) } : null;
    },
    allows: (kind, ids, drop) => {
      const from = pinOf(ids[0]);
      if (drop.type === 'strip' && drop.stripId === ids[0]) return false;
      if (drop.pin === from) return drop.type === 'strip' && !locked;
      const choice = actions()?.gpioChoicesForStrip?.(ids[0])?.find(item => item.pin === drop.pin);
      return Boolean(choice) && !choice.reason;
    },
    commit: (kind, ids, drop) => {
      const api = actions();
      if (!api) return;
      if (drop.pin === pinOf(ids[0])) {
        api.moveStripsInGpioOrder(ids, drop.stripId, drop.place);
        onMessage('');
        return;
      }
      onMessage(api.assignStripGpio(ids[0], drop.pin) || '');
    },
  });

  const dropOnStrip = stripId => drag?.allowed && drag.drop?.type === 'strip' && drag.drop.stripId === stripId
    && drag.drop.pin === pinOf(drag.ids[0]) ? drag.drop.place : undefined;
  const dropOnPin = pin => drag?.allowed && drag.drop?.pin === pin && pin !== pinOf(drag.ids[0]);
  let position = 0;

  return <>
    <div className={`lsb-groups lsb-wire${drag ? ' is-dragging' : ''}`}>
      {outputs.map(group => {
        const leds = group.strips.reduce((sum, strip) => sum + (Number(strip?.pixelCount) || 0), 0);
        return (
          <div key={group.output.id} className="lsb-group" data-source="output" role="group"
               aria-label={`GPIO ${group.output.pin}`} data-wire-pin-drop={group.output.pin}
               data-drop={dropOnPin(group.output.pin) || undefined} style={{ '--cell': group.color }}>
            <span className="lsb-group-label lsb-pin-label" title={actions()?.pinPlace?.(group.output.pin) || `GPIO ${group.output.pin}`}>
              <b>GPIO {group.output.pin}</b><small>{leds}</small>
            </span>
            <div className="lsb-cells">
              {group.strips.filter(Boolean).map(strip => {
                position += 1;
                const selected = selectedIds.has(strip.id);
                return (
                  <div key={strip.id} className={`lsb-cell${selected ? ' is-selected' : ''}${drag?.ids.includes(strip.id) ? ' is-lifted' : ''}${hidden?.[strip.id] ? ' is-hidden' : ''}`}
                       style={{ '--cell': schematicStripColor(strip, gpioColors) }}
                       data-wire-strip={strip.id} data-wire-pin={group.output.pin} data-drop={dropOnStrip(strip.id)}>
                    <button type="button" className="lsb-cell-body" data-testid={`wiring-board-cell-${strip.id}`}
                            aria-pressed={selected}
                            title={`${partName(strip)} · GPIO ${group.output.pin} · ${strip.pixelCount} LEDs · number ${position} on the wire`}
                            {...handlers('strip', [strip.id], strip.name)}
                            onClick={event => {
                              if (suppressClickRef.current) return;
                              if (event.shiftKey || event.metaKey || event.ctrlKey) toggleStripSel(strip.id);
                              else selectStrip(strip.id);
                            }}>
                      <strong>{strip.name}</strong>
                      <span className="lsb-cell-meta"><span>{position}</span><span>{strip.pixelCount}</span></span>
                    </button>
                  </div>
                );
              })}
              {group.linkedStrips?.filter(Boolean).map(strip => (
                <div key={`linked-${strip.id}`} className="lsb-cell is-linked" style={{ '--cell': 'var(--text-lo)' }}
                     title={`${strip.name} continues onto this output. Its runs are edited in Specs, Advanced mapping.`}>
                  <span className="lsb-cell-body"><strong>{strip.name}</strong><span className="lsb-cell-meta"><span>continues</span></span></span>
                </div>
              ))}
            </div>
          </div>
        );
      })}
      {freePins.length > 0 && <div className="lsb-free-pins" role="group" aria-label="Free output pins">
        <span className="lsb-free-k">Free pins</span>
        {freePins.map(choice => <span key={choice.pin} className="lsb-free-pin" data-wire-pin-drop={choice.pin}
                                      data-testid={`wiring-board-free-pin-${choice.pin}`}
                                      data-drop={dropOnPin(choice.pin) || undefined}
                                      title={`Drag a section here to move it to GPIO ${choice.pin}${choice.note ? ` (${choice.note})` : ''}`}>
          {choice.pin}
        </span>)}
      </div>}
      {!freePins.length && blockedFree && <p className="lsb-wire-note">{blockedFree.reason}. Every output this card has is in use.</p>}
    </div>
    <DragGhost drag={drag}/>
  </>;
}

function NameField({ value, label, onCommit, onDone }) {
  const [draft, setDraft] = useState(value);
  const ref = useRef(null);
  useEffect(() => { ref.current?.select(); }, []);
  const finish = save => {
    const clean = draft.trim();
    if (save && clean && clean !== value) onCommit(clean);
    onDone();
  };
  return <input ref={ref} className="lsb-name-field" value={draft} aria-label={label}
    onChange={event => setDraft(event.target.value)}
    onBlur={() => finish(true)}
    onPointerDown={event => event.stopPropagation()}
    onClick={event => event.stopPropagation()}
    onKeyDown={event => {
      event.stopPropagation();
      if (event.key === 'Enter') { event.preventDefault(); finish(true); }
      if (event.key === 'Escape') { event.preventDefault(); finish(false); }
    }}/>;
}

export function LayoutSectionBoard({ state, wiringActionsRef }) {
  const { sectionTargets, compiledWiring, projectId, setSectionFamilies } = useProject();
  const {
    strips, sectionFamilies, layerGroups, gpioColors, hidden,
    selStripId, selectedStripIds, selectStrip, toggleStripSel, renameStrip, pushLayoutHistory,
  } = state;

  const [saved, setSaved] = useState(() => ({ order: readSectionDisplayOrder(projectId), groups: readSectionGroups(projectId) }));
  useEffect(() => {
    const refresh = () => setSaved({ order: readSectionDisplayOrder(projectId), groups: readSectionGroups(projectId) });
    refresh();
    return subscribeSectionOrganisation(projectId, refresh);
  }, [projectId]);

  const stripById = useMemo(() => new Map(strips.map(strip => [strip.id, strip])), [strips]);
  // The pin each strip is assigned to in the wiring plan. A plan that does not
  // compile yet (too many zones, say) still knows which output a strip is on.
  const plannedPins = useMemo(() => {
    const pins = new Map();
    for (const group of gpioColors?.groups || []) {
      for (const strip of [...group.strips, ...(group.linkedStrips || [])]) {
        if (!strip) continue;
        const list = pins.get(strip.id) || [];
        if (!list.includes(group.output.pin)) list.push(group.output.pin);
        pins.set(strip.id, list);
      }
    }
    return pins;
  }, [gpioColors]);
  const groups = useMemo(() => {
    const targets = sectionTargets || [];
    const stripOfTarget = new Map(targets.map(target => [target.id, target.stripId || '']));
    const rows = deriveSectionPresentationRows({
      targets,
      compiledWiring,
      patternNameFor: id => REAL_PATTERN_BY_ID.get(id)?.label || id,
    })
      .filter(row => targets.find(target => target.id === row.id)?.kind === 'section')
      .map(row => ({ ...row, stripId: stripOfTarget.get(row.id) || '' }));
    return groupSectionRows({
      rows: orderSectionRows(rows, saved.order),
      targets, sectionFamilies, layerGroups, namedGroups: saved.groups,
    });
  }, [sectionTargets, compiledWiring, sectionFamilies, layerGroups, saved]);

  const sectionCount = groups.reduce((sum, group) => sum + group.rows.length, 0);
  const groupCount = groups.filter(group => group.kind === 'family').length;
  const scale = sectionRegisterScale(groups);

  const commit = useCallback(next => {
    if (!next) return false;
    const record = sectionArrangementRecord(next);
    writeSectionDisplayOrder(projectId, record.order);
    writeSectionGroups(projectId, record.groups);
    return true;
  }, [projectId]);

  const selectedIds = useMemo(() => new Set([...(selectedStripIds || []), selStripId].filter(Boolean)), [selectedStripIds, selStripId]);
  const selectedRows = groups.flatMap(group => group.rows.filter(row => row.stripId && selectedIds.has(row.stripId))
    .map(row => ({ row, group })));
  const groupable = selectedRows.filter(entry => entry.group.source !== 'strip');
  const selectedNamedGroup = selectedRows.find(entry => entry.group.source === 'named')?.group || null;

  const [renaming, setRenaming] = useState(null); // { kind: 'row' | 'group', id }
  const boardRef = useRef(null);
  const [view, setViewState] = useState(() => {
    try { return window.sessionStorage.getItem(VIEW_KEY) === 'wiring' ? 'wiring' : 'groups'; } catch { return 'groups'; }
  });
  const setView = next => {
    setViewState(next);
    try { window.sessionStorage.setItem(VIEW_KEY, next); } catch { /* Optional. */ }
  };
  const [wireMessage, setWireMessage] = useState('');
  const { wiring } = useProject();

  const resolveDrop = (kind, ids, x, y) => {
    const element = document.elementFromPoint(x, y);
    if (!element || !boardRef.current?.contains(element)) return null;
    if (kind === 'group') {
      const groupElement = element.closest('[data-board-group]');
      if (!groupElement) return element.closest('[data-board-end]') ? { type: 'group-end' } : null;
      const box = groupElement.getBoundingClientRect();
      const after = y > box.top + box.height / 2;
      return { type: 'group-before', groupId: groupElement.dataset.boardGroup, after };
    }
    if (element.closest('[data-board-new]')) return { type: 'new' };
    const cell = element.closest('[data-board-row]');
    if (cell) {
      const box = cell.getBoundingClientRect();
      return { type: 'cell', rowId: cell.dataset.boardRow, place: x > box.left + box.width / 2 ? 'after' : 'before' };
    }
    const label = element.closest('[data-board-label]');
    if (label) return { type: 'group', groupId: label.dataset.boardLabel };
    return null;
  };

  const applyDrop = (kind, ids, drop) => {
    if (!drop) return null;
    if (kind === 'group') {
      if (drop.type === 'group-end') return moveSectionGroup(groups, ids[0], null);
      const index = groups.findIndex(group => group.id === drop.groupId);
      const before = drop.after ? groups[index + 1]?.id ?? null : drop.groupId;
      return before === ids[0] ? null : moveSectionGroup(groups, ids[0], before);
    }
    return moveSectionRows(groups, ids, drop);
  };

  const { drag, handlers, suppressClickRef } = usePointerDrag({
    resolve: resolveDrop,
    allows: (kind, ids, drop) => Boolean(applyDrop(kind, ids, drop)),
    commit: (kind, ids, drop) => {
      const next = applyDrop(kind, ids, drop);
      if (commit(next) && drop.type === 'new') setRenaming({ kind: 'group', id: next[next.length - 1].id });
    },
    disabled: Boolean(renaming),
  });
  const pointerHandlers = (kind, id, label) => handlers(kind, () => {
    if (kind !== 'cell') return [id];
    const row = groups.flatMap(group => group.rows).find(item => item.id === id);
    return row?.stripId && selectedIds.has(row.stripId) && selectedRows.length > 1 ? selectedRows.map(entry => entry.row.id) : [id];
  }, label);

  const nudgeRow = (group, row, direction) => {
    const index = group.rows.indexOf(row);
    const neighbour = group.rows[index + direction];
    if (neighbour) {
      commit(moveSectionRows(groups, [row.id], { type: 'cell', rowId: neighbour.id, place: direction > 0 ? 'after' : 'before' }));
      return;
    }
    // At the edge of its group: a section standing alone trades places with the group beside it.
    if (group.source !== 'single') return;
    const groupIndex = groups.indexOf(group);
    const beside = groups[groupIndex + direction];
    if (!beside) return;
    commit(moveSectionGroup(groups, group.id, direction > 0 ? groups[groupIndex + 2]?.id ?? null : beside.id));
  };
  const nudgeGroup = (group, direction) => {
    const index = groups.indexOf(group);
    if (!groups[index + direction]) return;
    commit(moveSectionGroup(groups, group.id, direction > 0 ? groups[index + 2]?.id ?? null : groups[index - 1].id));
  };

  const renameGroup = (group, name) => {
    if (group.source === 'named') {
      commit(groups.map(item => item === group ? { ...item, label: name } : item));
      return;
    }
    pushLayoutHistory?.();
    setSectionFamilies(current => (current || []).map(family => family.id === group.sourceId ? { ...family, parentName: name } : family));
  };

  const groupSelected = () => {
    const next = moveSectionRows(groups, groupable.map(entry => entry.row.id), { type: 'new' });
    if (commit(next)) setRenaming({ kind: 'group', id: next[next.length - 1].id });
  };

  const dropOn = (type, key) => drag?.allowed && drag.drop?.type === type
    && (drag.drop.rowId ?? drag.drop.groupId ?? '') === (key ?? '');

  if (!sectionCount) return null;

  return (
    <section ref={boardRef} className={`lsb${drag ? ' is-dragging' : ''}`} data-scale={scale} data-view={view} data-testid="layout-section-board" aria-label="Sections">
      <header className="lsb-head">
        <h2>Sections</h2>
        <span className="lsb-count">{sectionCount} on this piece{groupCount ? ` · ${groupCount} ${groupCount === 1 ? 'group' : 'groups'}` : ''}</span>
        <div className="lsb-view" role="group" aria-label="Board view">
          <button type="button" aria-pressed={view === 'groups'} data-testid="section-board-view-groups" onClick={() => setView('groups')}
                  title="Groups, names and the order sections are shown in. Shared with Patterns.">Groups</button>
          <button type="button" aria-pressed={view === 'wiring'} data-testid="section-board-view-wiring" onClick={() => setView('wiring')}
                  title="Which output pin each section is on, and the order the data reaches them.">Wiring</button>
        </div>
        <span className="lsb-hint" id="lsb-help">{view === 'wiring'
          ? (wiring?.locked ? 'Wiring is verified. Moving a section to another pin reopens it; reorder along a wire after unlocking in Specs.' : 'Drag along a pin to change wire order. Drag to another pin to move outputs.')
          : drag?.kind === 'cell' ? 'Drop on a section, a group name, or New group.' : 'Drag to reorder or regroup. Double-click a name to rename.'}</span>
        {view === 'wiring' && wireMessage && <span className="lsb-error" role="alert" data-testid="wiring-board-error">{wireMessage}</span>}
        <div className="lsb-actions" hidden={view !== 'groups'}>
          {/* Also where a dragged section is set down to start a group: the
              board itself never grows a slot mid-drag, so nothing shifts under the hand. */}
          <button type="button" className="btn" data-testid="section-board-group" disabled={!groupable.length && !drag}
                  data-board-new data-drop={drag?.kind === 'cell' && drag.drop?.type === 'new' && drag.allowed || undefined}
                  title={groupable.length ? 'Gather the selected sections under one name' : 'Select one or more sections first (Shift-click to add)'}
                  onClick={groupSelected}>
            New group{groupable.length > 1 ? ` from ${groupable.length}` : ''}
          </button>
          <button type="button" className="btn" data-testid="section-board-ungroup" disabled={!selectedNamedGroup}
                  title={selectedNamedGroup ? `Let the sections in ${selectedNamedGroup.label} stand alone again` : 'Select a section in a group you made'}
                  onClick={() => commit(dissolveSectionGroup(groups, selectedNamedGroup.id))}>
            Ungroup
          </button>
        </div>
      </header>
      {view === 'wiring' && <WiringRows state={state} wiringActionsRef={wiringActionsRef} boardRef={boardRef}
                                        selectedIds={selectedIds} onMessage={setWireMessage}/>}
      {view === 'groups' && <div className="lsb-groups" data-board-end>
        {groups.map(group => {
          const grouped = group.kind === 'family';
          const groupDragging = drag?.kind === 'group' && drag.ids[0] === group.id;
          const groupDrop = drag?.kind === 'group' && drag.allowed && drag.drop?.groupId === group.id
            ? (drag.drop.after ? 'after' : 'before') : undefined;
          return (
            <div key={group.id} className={`lsb-group${groupDragging ? ' is-lifted' : ''}`} role="group" aria-label={group.label}
                 data-board-group={group.id} data-source={group.source} data-size={group.rows.length}
                 data-group-drop={groupDrop}>
              {grouped && (renaming?.kind === 'group' && renaming.id === group.id
                ? <span className="lsb-group-label is-renaming">
                    <NameField value={group.label} label={`New name for ${group.label}`}
                               onCommit={name => renameGroup(group, name)} onDone={() => setRenaming(null)}/>
                  </span>
                : <button type="button" className="lsb-group-label" data-board-label={group.id}
                          data-testid={`section-board-group-${group.sourceId}`}
                          data-drop={dropOn('group', group.id) || undefined}
                          aria-describedby="lsb-help"
                          aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown F2"
                          title={`${group.label} · ${group.rows.length} sections${group.source === 'strip' ? ' on one divided strip' : ''}. Drag to move the group.`}
                          {...pointerHandlers('group', group.id, group.label)}
                          onDoubleClick={() => setRenaming({ kind: 'group', id: group.id })}
                          onKeyDown={event => {
                            if (event.key === 'F2') { event.preventDefault(); setRenaming({ kind: 'group', id: group.id }); }
                            if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowLeft')) { event.preventDefault(); nudgeGroup(group, -1); }
                            if (event.altKey && (event.key === 'ArrowDown' || event.key === 'ArrowRight')) { event.preventDefault(); nudgeGroup(group, 1); }
                          }}>
                    <b>{group.label}</b><small>{group.rows.length}</small>
                  </button>)}
              <div className="lsb-cells">
                {group.rows.map(row => {
                  const strip = stripById.get(row.stripId);
                  const selected = Boolean(row.stripId) && selectedIds.has(row.stripId);
                  const lifted = drag?.kind === 'cell' && drag.ids.includes(row.id);
                  const cellDrop = dropOn('cell', row.id) ? drag.drop.place : undefined;
                  const name = grouped ? row.shortLabel : row.label;
                  const pinList = row.pins.length ? row.pins : plannedPins.get(row.stripId) || [];
                  const pins = pinList.length ? pinList.map(pin => `GPIO ${pin}`).join(' + ') : 'No output';
                  const isRenaming = renaming?.kind === 'row' && renaming.id === row.id;
                  return (
                    <div key={row.id} className={`lsb-cell${selected ? ' is-selected' : ''}${lifted ? ' is-lifted' : ''}${strip && hidden?.[strip.id] ? ' is-hidden' : ''}`}
                         style={{ '--cell': strip ? schematicStripColor(strip, gpioColors) : 'var(--text-lo)' }}
                         data-board-row={row.id} data-drop={cellDrop}>
                      {isRenaming
                        ? <span className="lsb-cell-body">
                            <NameField value={strip?.name || row.label} label={`New name for ${row.label}`}
                                       onCommit={value => renameStrip(row.stripId, value)} onDone={() => setRenaming(null)}/>
                          </span>
                        : <button type="button" className="lsb-cell-body" data-testid={`section-board-cell-${row.id}`}
                                  aria-pressed={selected} aria-describedby="lsb-help"
                                  aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight F2"
                                  title={`${row.label} · ${pins} · ${row.pixelCount} LEDs · ${row.lookLabel || 'No pattern'}`}
                                  {...pointerHandlers('cell', row.id, row.label)}
                                  onClick={event => {
                                    if (suppressClickRef.current || !row.stripId) return;
                                    if (event.shiftKey || event.metaKey || event.ctrlKey) toggleStripSel(row.stripId);
                                    else selectStrip(row.stripId);
                                  }}
                                  onDoubleClick={() => { if (strip) setRenaming({ kind: 'row', id: row.id }); }}
                                  onKeyDown={event => {
                                    if (event.key === 'F2' && strip) { event.preventDefault(); setRenaming({ kind: 'row', id: row.id }); }
                                    if (event.altKey && (event.key === 'ArrowLeft' || event.key === 'ArrowUp')) { event.preventDefault(); nudgeRow(group, row, -1); }
                                    if (event.altKey && (event.key === 'ArrowRight' || event.key === 'ArrowDown')) { event.preventDefault(); nudgeRow(group, row, 1); }
                                  }}>
                            <strong>{name}</strong>
                            <span className="lsb-cell-meta"><span>{pinList.length ? pinList.join('+') : '–'}</span><span>{row.pixelCount}</span></span>
                          </button>}
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>}
      <DragGhost drag={drag}/>
    </section>
  );
}
