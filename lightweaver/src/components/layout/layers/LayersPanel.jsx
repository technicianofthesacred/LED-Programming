import { useEffect, useMemo, useRef, useState } from 'react';
import './layers-panel.css';
import { useProject } from '../../../state/ProjectContext.jsx';
import {
  DIVIDER, activeGrouping, addFolder, addGrouping, folderMirrors, insertStripAfter, looseStripIds, moveDivider, moveFolder, moveStrips,
  removeFolder, removeGrouping, renameGrouping, selectGrouping, updateFolder,
} from '../../../lib/groupings.js';
import { REAL_PATTERN_BY_ID } from '../../../v3/v3-data.js';
import { schematicStripColor } from '../shared/gpioColors.js';
import { useGroupings } from '../hooks/useGroupings.js';
import { usePointerDrag } from './usePointerDrag.js';

// The Layers panel: the piece's strips as layers, gathered into folders.
//
// - The switch at the top picks which GROUPING is shown and played. One at a time.
// - A folder plays as one line through its strips, top to bottom. Drag a strip
//   to reorder it, into another folder, or out to play on its own.
// - Each strip row carries its pin colour, pixel count, flip and split. Those
//   are facts about the strip, so they are the same in every grouping, and they
//   go through the strip's own existing handlers.
// - Mirror puts a divider in a folder: the strips above it play, and the
//   strips below it show the same thing, top to bottom. Drag the divider.

const Icon = {
  chevron: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m6 4 4 4-4 4"/></svg>,
  flip: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 5.5h10m-2.5-2.5 2.5 2.5-2.5 2.5M13.5 10.5h-10m2.5-2.5-2.5 2.5 2.5 2.5"/></svg>,
  split: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 8h4.5M9.5 8H14M9.5 3.5l-3 9"/></svg>,
  mirror: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2v12M5.500 5 2.500 8l3 3zM10.500 5l3 3-3 3z"/></svg>,
  close: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8m0-8-8 8"/></svg>,
  plus: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg>,
  pencil: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m10 3.500 2.500 2.500L6 12.500l-3 .500.500-3zM9 4.500 11.500 7"/></svg>,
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

export function LayersPanel({ state, actionsRef }) {
  const { projectId, sectionTargets } = useProject();
  const {
    strips, gpioColors, hidden, selStripId, selectedStripIds, selectStrip, toggleStripSel, renameStrip,
  } = state;
  const [groupings, update] = useGroupings(projectId, strips);
  const grouping = activeGrouping(groupings);
  const stripById = useMemo(() => new Map(strips.map(strip => [strip.id, strip])), [strips]);
  // Strips on their own are listed in wire order, pin by pin.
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
  const loose = looseStripIds(grouping, wireOrder).map(id => stripById.get(id)).filter(Boolean);
  const selectedIds = useMemo(() => new Set([...(selectedStripIds || []), selStripId].filter(Boolean)), [selectedStripIds, selStripId]);
  const patternOf = stripId => {
    const target = (sectionTargets || []).find(item => item.kind === 'section' && item.stripId === stripId);
    const id = target?.look?.patternId;
    return id ? (REAL_PATTERN_BY_ID.get(id)?.label || id) : '';
  };

  const [closed, setClosed] = useState(() => new Set());
  const [renaming, setRenaming] = useState(null); // { kind: 'strip' | 'folder' | 'grouping', id }
  const [message, setMessage] = useState('');
  const panelRef = useRef(null);
  const actions = () => actionsRef?.current || {};

  const folderOf = stripId => grouping.folders.find(folder => folder.stripIds.includes(stripId)) || null;

  const { drag, handlers, suppressClickRef } = usePointerDrag({
    disabled: Boolean(renaming),
    resolve: (kind, ids, x, y) => {
      const element = document.elementFromPoint(x, y);
      if (!element || !panelRef.current?.contains(element)) return null;
      const below = box => y > box.top + box.height / 2;
      if (kind === 'folder') {
        const folder = element.closest('[data-layer-folder-block]');
        if (!folder) return null;
        return { type: 'folder', folderId: folder.dataset.layerFolderBlock, after: below(folder.getBoundingClientRect()) };
      }
      const below2 = box => y > box.top + box.height / 2;
      if (kind === 'divider') {
        const target = element.closest('[data-layer-strip]');
        if (!target || target.dataset.layerIn !== ids[0]) return null;
        return { type: 'strip', stripId: target.dataset.layerStrip, folderId: ids[0], after: below2(target.getBoundingClientRect()) };
      }
      if (element.closest('[data-layer-new]')) return { type: 'new' };
      const divider = element.closest('[data-layer-divider]');
      if (divider) return { type: 'divider', folderId: divider.dataset.layerDivider, after: below2(divider.getBoundingClientRect()) };
      const row = element.closest('[data-layer-strip]');
      if (row) {
        return { type: 'strip', stripId: row.dataset.layerStrip, folderId: row.dataset.layerIn || null, after: below(row.getBoundingClientRect()) };
      }
      const head = element.closest('[data-layer-folder]');
      if (head) return { type: 'into', folderId: head.dataset.layerFolder };
      const empty = element.closest('[data-layer-folder-block]');
      if (empty) return { type: 'into', folderId: empty.dataset.layerFolderBlock };
      if (element.closest('[data-layer-loose]')) return { type: 'loose' };
      return null;
    },
    allows: (kind, ids, drop) => {
      if (kind === 'folder') return drop.folderId !== ids[0];
      if (kind === 'divider' || drop.type === 'divider') return true;
      if (drop.type === 'strip') return !ids.includes(drop.stripId) && Boolean(drop.folderId || ids.some(id => folderOf(id)));
      if (drop.type === 'loose') return ids.some(id => folderOf(id));
      if (drop.type === 'into') return !ids.every(id => folderOf(id)?.id === drop.folderId) || ids.length > 0;
      return true;
    },
    commit: (kind, ids, drop) => {
      if (kind === 'folder') {
        const index = grouping.folders.findIndex(folder => folder.id === drop.folderId);
        const before = drop.after ? grouping.folders.filter(folder => folder.id !== ids[0])[
          grouping.folders.filter(folder => folder.id !== ids[0]).findIndex(folder => folder.id === drop.folderId) + 1]?.id ?? null
          : grouping.folders[index].id;
        update(current => moveFolder(current, grouping.id, ids[0], before));
        return;
      }
      if (kind === 'divider') {
        const folder = grouping.folders.find(item => item.id === ids[0]);
        const before = drop.after ? folder.stripIds[folder.stripIds.indexOf(drop.stripId) + 1] ?? null : drop.stripId;
        update(current => moveDivider(current, grouping.id, ids[0], before));
        return;
      }
      if (drop.type === 'divider') {
        // Onto the divider: its top half is the end of the strips above, its bottom half the start of those below.
        const folder = grouping.folders.find(item => item.id === drop.folderId);
        const firstBelow = folder.stripIds.slice(folder.mirrorAt).find(id => !ids.includes(id)) ?? null;
        update(current => moveStrips(current, grouping.id, ids, drop.folderId, drop.after ? firstBelow : DIVIDER));
        return;
      }
      if (drop.type === 'new') {
        update(current => {
          const made = addFolder(current, grouping.id, { stripIds: ids });
          setRenaming({ kind: 'folder', id: made.folderId });
          return made.state;
        });
        return;
      }
      if (drop.type === 'loose' || (drop.type === 'strip' && !drop.folderId)) {
        update(current => moveStrips(current, grouping.id, ids, null));
        return;
      }
      if (drop.type === 'into') {
        setClosed(current => { const next = new Set(current); next.delete(drop.folderId); return next; });
        update(current => moveStrips(current, grouping.id, ids, drop.folderId));
        return;
      }
      const folder = grouping.folders.find(item => item.id === drop.folderId);
      const rest = folder.stripIds.filter(id => !ids.includes(id));
      const before = drop.after ? rest[rest.indexOf(drop.stripId) + 1] ?? null : drop.stripId;
      update(current => moveStrips(current, grouping.id, ids, drop.folderId, before));
    },
  });

  const dragIdsFor = stripId => () => (selectedIds.has(stripId) && selectedIds.size > 1
    ? [...grouping.folders.flatMap(folder => folder.stripIds), ...loose.map(strip => strip.id)].filter(id => selectedIds.has(id))
    : [stripId]);

  const nudge = (folder, stripId, direction) => {
    const index = folder.stripIds.indexOf(stripId);
    const swap = folder.stripIds[index + direction];
    if (!swap) return;
    const before = direction < 0 ? swap : folder.stripIds[index + 2] ?? null;
    update(current => moveStrips(current, grouping.id, [stripId], folder.id, before));
  };

  const splitStrip = stripId => {
    const made = actions().split?.(stripId);
    if (!made) { setMessage(actions().splitReason?.(stripId) || 'This strip could not be split.'); return; }
    setMessage('');
    update(current => insertStripAfter(current, stripId, made));
  };

  const newFolder = () => {
    const picked = [...selectedIds].filter(id => stripById.has(id));
    update(current => {
      const made = addFolder(current, grouping.id, { stripIds: picked });
      setRenaming({ kind: 'folder', id: made.folderId });
      return made.state;
    });
  };

  const dropMark = (type, id) => (drag?.allowed && drag.drop?.type === type
    && (type === 'strip' ? drag.drop.stripId : drag.drop.folderId) === id ? (drag.drop.after ? 'after' : 'before') : undefined);

  const dividerRow = folder => (
    <li key="divider" className={`lyr-divider${folderMirrors(folder) ? '' : ' is-idle'}${drag?.kind === 'divider' && drag.ids[0] === folder.id ? ' is-lifted' : ''}`}
        data-layer-divider={folder.id} data-testid={`layer-divider-${folder.id}`}
        data-drop={drag?.allowed && drag.drop?.type === 'divider' && drag.drop.folderId === folder.id ? (drag.drop.after ? 'after' : 'before') : undefined}
        title="Mirror divider. Strips above play; strips below show the same thing, top to bottom. Drag to move it."
        {...handlers('divider', [folder.id], 'Mirror divider')}>
      {Icon.mirror}<span>{folderMirrors(folder) ? 'Mirror: above plays on below' : 'Mirror: put strips on both sides'}</span>
    </li>
  );

  const stripRow = (strip, folder, position, copy = false) => {
    const selected = selectedIds.has(strip.id);
    const flip = actions().flipInfo?.(strip.id) || { flipped: false, reason: '' };
    const pin = pinOf.get(strip.id);
    const isRenaming = renaming?.kind === 'strip' && renaming.id === strip.id;
    return (
      <li key={strip.id} className={`lyr-strip${copy ? ' is-copy' : ''}${selected ? ' is-selected' : ''}${drag?.kind === 'strip' && drag.ids.includes(strip.id) ? ' is-lifted' : ''}${hidden?.[strip.id] ? ' is-hidden' : ''}`}
          data-layer-strip={strip.id} data-layer-in={folder?.id || ''} data-drop={dropMark('strip', strip.id)}
          data-testid={`layer-strip-${strip.id}`}
          style={{ '--pin': schematicStripColor(strip, gpioColors) }}
          {...handlers('strip', dragIdsFor(strip.id), strip.name)}
          onClick={event => {
            if (suppressClickRef.current) return;
            if (event.shiftKey || event.metaKey || event.ctrlKey) toggleStripSel(strip.id);
            else selectStrip(strip.id);
          }}>
        <span className="lyr-order" aria-hidden="true">{position || ''}</span>
        <span className="lyr-pin" title={pin == null ? 'Not on an output yet' : `GPIO ${pin}`}><i aria-hidden="true"/>{pin ?? '–'}</span>
        {isRenaming
          ? <NameField value={strip.name} label={`New name for ${strip.name}`}
                       onCommit={name => renameStrip(strip.id, name)} onDone={() => setRenaming(null)}/>
          : <button type="button" className="lyr-name" aria-pressed={selected}
                    aria-keyshortcuts={folder ? 'Alt+ArrowUp Alt+ArrowDown F2' : 'F2'}
                    title={`${strip.name}${folder ? ` · number ${position} in ${folder.name}` : ' · plays on its own'}. Drag to move. Double-click to rename.`}
                    onDoubleClick={() => setRenaming({ kind: 'strip', id: strip.id })}
                    onKeyDown={event => {
                      if (event.key === 'F2') { event.preventDefault(); setRenaming({ kind: 'strip', id: strip.id }); }
                      if (folder && event.altKey && event.key === 'ArrowUp') { event.preventDefault(); nudge(folder, strip.id, -1); }
                      if (folder && event.altKey && event.key === 'ArrowDown') { event.preventDefault(); nudge(folder, strip.id, 1); }
                    }}>{strip.name}</button>}
        <CountField strip={strip} onCommit={count => setMessage(actions().setCount?.(strip.id, count) || '')}/>
        <button type="button" className="lyr-icon" data-no-drag aria-pressed={flip.flipped} disabled={Boolean(flip.reason)}
                aria-label={`Flip ${strip.name}`} data-testid={`layer-flip-${strip.id}`}
                title={flip.reason || (flip.flipped ? 'Flipped: fed from the far end. Press to flip back.' : 'Flip: feed this strip from its other end')}
                onClick={event => { event.stopPropagation(); actions().flip?.(strip.id); }}>{Icon.flip}</button>
        <button type="button" className="lyr-icon" data-no-drag aria-label={`Split ${strip.name} in two`}
                data-testid={`layer-split-${strip.id}`}
                title={actions().splitReason?.(strip.id) || 'Split in two: makes a second strip from the far half'}
                disabled={Boolean(actions().splitReason?.(strip.id))}
                onClick={event => { event.stopPropagation(); splitStrip(strip.id); }}>{Icon.split}</button>
      </li>
    );
  };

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
        {grouping.folders.map(folder => {
          const members = folder.stripIds.map(id => stripById.get(id)).filter(Boolean);
          const leds = members.reduce((sum, strip) => sum + (Number(strip.pixelCount) || 0), 0);
          const open = !closed.has(folder.id);
          const plays = members.length ? patternOf(members[0].id) : '';
          const isRenaming = renaming?.kind === 'folder' && renaming.id === folder.id;
          const intoHere = drag?.allowed && drag.drop?.type === 'into' && drag.drop.folderId === folder.id;
          return (
            <div key={folder.id} className={`lyr-folder${drag?.kind === 'folder' && drag.ids[0] === folder.id ? ' is-lifted' : ''}${folderMirrors(folder) ? ' is-mirror' : ''}`}
                 data-layer-folder-block={folder.id} data-drop={dropMark('folder', folder.id)} data-into={intoHere || undefined}
                 data-testid={`layer-folder-${folder.id}`}>
              <div className="lyr-folder-head" data-layer-folder={folder.id} {...handlers('folder', [folder.id], folder.name)}>
                <button type="button" className="lyr-icon lyr-chevron" data-no-drag aria-expanded={open}
                        aria-label={`${open ? 'Close' : 'Open'} ${folder.name}`}
                        onClick={() => setClosed(current => { const next = new Set(current); if (open) next.add(folder.id); else next.delete(folder.id); return next; })}>
                  {Icon.chevron}
                </button>
                {isRenaming
                  ? <NameField value={folder.name} label={`New name for ${folder.name}`}
                               onCommit={name => update(current => updateFolder(current, grouping.id, folder.id, { name }))}
                               onDone={() => setRenaming(null)}/>
                  : <button type="button" className="lyr-name lyr-folder-name"
                            title={`${folder.name}: plays top to bottom as one line${plays ? `, with ${plays}` : ''}. Drag to move. Double-click to rename.`}
                            onDoubleClick={() => setRenaming({ kind: 'folder', id: folder.id })}
                            onKeyDown={event => { if (event.key === 'F2') { event.preventDefault(); setRenaming({ kind: 'folder', id: folder.id }); } }}>
                      {folder.name}
                    </button>}
                <span className="lyr-folder-meta">{plays && <em>{plays}</em>}<span title="Pixels in this folder">{leds} px</span></span>
                <button type="button" className="lyr-mirror" data-no-drag aria-pressed={folder.mirrorAt != null}
                        data-testid={`layer-mirror-${folder.id}`}
                        title={folder.mirrorAt != null ? 'Mirror is on. Drag the divider: strips above it play, strips below show the same. Press to remove it.' : 'Mirror: add a divider. Strips above it play, strips below it show the same thing.'}
                        onClick={() => update(current => updateFolder(current, grouping.id, folder.id, { mirror: folder.mirrorAt == null }))}>
                  {Icon.mirror}<span>Mirror</span>
                </button>
                <button type="button" className="lyr-icon" data-no-drag aria-label={`Remove the folder ${folder.name}`}
                        title="Remove this folder. Its strips go back to playing on their own."
                        onClick={() => update(current => removeFolder(current, grouping.id, folder.id))}>{Icon.close}</button>
              </div>
              {open && (members.length
                ? <ol className="lyr-rows">{members.flatMap((strip, index) => {
                    const at = folder.mirrorAt;
                    const row = stripRow(strip, folder, at != null && index >= at ? index - at + 1 : index + 1, at != null && index >= at);
                    return at === index ? [dividerRow(folder), row] : [row];
                  })}{folder.mirrorAt === members.length && dividerRow(folder)}</ol>
                : <p className="lyr-empty">Drag strips here. They play top to bottom.</p>)}
            </div>
          );
        })}

        <div className="lyr-loose" data-layer-loose data-drop={drag?.allowed && (drag.drop?.type === 'loose' || (drag.drop?.type === 'strip' && !drag.drop.folderId)) || undefined}>
          <div className="lyr-loose-head">
            <span>{grouping.folders.length ? 'On their own' : 'Strips'} · {loose.length}</span>
            <span className="lyr-pixels-head">pixels</span>
          </div>
          {loose.length
            ? <ol className="lyr-rows">{loose.map(strip => stripRow(strip, null, 0))}</ol>
            : <p className="lyr-empty">Every strip is in a folder. Drag one here to let it play on its own.</p>}
        </div>
      </div>

      <div className="lyr-foot">
        <button type="button" className="btn" data-layer-new data-testid="layer-new-folder"
                data-drop={drag?.allowed && drag.drop?.type === 'new' || undefined} onClick={newFolder}>
          {Icon.plus}New folder{selectedIds.size > 1 ? ` from ${selectedIds.size}` : ''}
        </button>
        <span className="lyr-foot-hint">Folder order is play order.</span>
      </div>

      {drag && <div className={`lyr-ghost${drag.allowed ? '' : ' is-blocked'}`} style={{ left: drag.x, top: drag.y }} aria-hidden="true">
        {drag.label}{drag.ids.length > 1 ? ` +${drag.ids.length - 1}` : ''}
      </div>}
    </section>
  );
}
