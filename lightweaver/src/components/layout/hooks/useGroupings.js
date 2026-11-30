import { useCallback, useEffect, useMemo, useState } from 'react';
import { normalizeGroupings } from '../../../lib/groupings.js';

// Where a piece's groupings are kept for now: beside the project in this
// browser. The record is the one lib/groupings.js defines, so moving it into
// the project document (and on to the card) changes this file only.
const storageName = projectId => `lw_layout_groupings_v1:${String(projectId || 'default')}`;
const CHANGE_EVENT = 'lw-layout-groupings';

function read(projectId) {
  try { return JSON.parse(window.localStorage.getItem(storageName(projectId)) || 'null'); } catch { return null; }
}

export function useGroupings(projectId, strips) {
  const [raw, setRaw] = useState(() => read(projectId));
  useEffect(() => {
    const refresh = () => setRaw(read(projectId));
    const onChange = event => { if (event.detail?.projectId === String(projectId || 'default')) refresh(); };
    const onStorage = event => { if (event.key === storageName(projectId)) refresh(); };
    refresh();
    window.addEventListener(CHANGE_EVENT, onChange);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(CHANGE_EVENT, onChange);
      window.removeEventListener('storage', onStorage);
    };
  }, [projectId]);
  // Strips that no longer exist fall out of their folders here, on read.
  const stripList = strips.map(strip => strip.id).join('|');
  const state = useMemo(() => normalizeGroupings(raw, strips), [raw, stripList]); // eslint-disable-line react-hooks/exhaustive-deps
  const update = useCallback(change => {
    const current = normalizeGroupings(read(projectId));
    const next = typeof change === 'function' ? change(current) : change;
    if (!next || next === current) return;
    try { window.localStorage.setItem(storageName(projectId), JSON.stringify(next)); } catch { /* Kept in memory for this visit. */ }
    setRaw(next);
    window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: { projectId: String(projectId || 'default') } }));
  }, [projectId]);
  return [state, update];
}
