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

export function LayoutSectionBoard({ state }) {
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
  const [drag, setDrag] = useState(null);         // { kind, ids, label, x, y, drop, allowed }
  const dragRef = useRef(null);
  const suppressClickRef = useRef(false);
  const boardRef = useRef(null);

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

  const beginPointer = (event, kind, id, label) => {
    if (event.button !== 0 || renaming) return;
    let ids = [id];
    if (kind === 'cell') {
      const row = groups.flatMap(group => group.rows).find(item => item.id === id);
      if (row?.stripId && selectedIds.has(row.stripId) && selectedRows.length > 1) ids = selectedRows.map(entry => entry.row.id);
    }
    dragRef.current = { kind, ids, label, startX: event.clientX, startY: event.clientY, active: false, pointerId: event.pointerId, element: event.currentTarget };
  };
  const movePointer = event => {
    const current = dragRef.current;
    if (!current || current.pointerId !== event.pointerId) return;
    if (!current.active) {
      if (Math.hypot(event.clientX - current.startX, event.clientY - current.startY) < DRAG_START_PX) return;
      current.active = true;
      try { current.element.setPointerCapture(event.pointerId); } catch { /* Pointer already gone. */ }
    }
    const drop = resolveDrop(current.kind, current.ids, event.clientX, event.clientY);
    const allowed = Boolean(applyDrop(current.kind, current.ids, drop));
    setDrag({ kind: current.kind, ids: current.ids, label: current.label, x: event.clientX, y: event.clientY, drop, allowed });
  };
  const endPointer = (event, cancelled = false) => {
    const current = dragRef.current;
    if (!current || current.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (!current.active) return;
    suppressClickRef.current = true;
    window.setTimeout(() => { suppressClickRef.current = false; }, 0);
    if (!cancelled) {
      const drop = resolveDrop(current.kind, current.ids, event.clientX, event.clientY);
      const next = applyDrop(current.kind, current.ids, drop);
      if (commit(next) && drop?.type === 'new') {
        const made = next[next.length - 1];
        setRenaming({ kind: 'group', id: made.id });
      }
    }
    setDrag(null);
  };
  const pointerHandlers = (kind, id, label) => ({
    onPointerDown: event => beginPointer(event, kind, id, label),
    onPointerMove: movePointer,
    onPointerUp: event => endPointer(event),
    onPointerCancel: event => endPointer(event, true),
  });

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
    <section ref={boardRef} className={`lsb${drag ? ' is-dragging' : ''}`} data-scale={scale} data-testid="layout-section-board" aria-label="Sections">
      <header className="lsb-head">
        <h2>Sections</h2>
        <span className="lsb-count">{sectionCount} on this piece{groupCount ? ` · ${groupCount} ${groupCount === 1 ? 'group' : 'groups'}` : ''}</span>
        <span className="lsb-hint" id="lsb-help">{drag?.kind === 'cell' ? 'Drop on a section, a group name, or New group.' : 'Drag to reorder or regroup. Double-click a name to rename.'}</span>
        <div className="lsb-actions">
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
      <div className="lsb-groups" data-board-end>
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
      </div>
      {drag && <div className={`lsb-ghost${drag.allowed ? '' : ' is-blocked'}`} style={{ left: drag.x, top: drag.y }} aria-hidden="true">
        {drag.label}{drag.ids.length > 1 ? ` +${drag.ids.length - 1}` : ''}
      </div>}
    </section>
  );
}
