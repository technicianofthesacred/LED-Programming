// Which arrangement each playlist entry plays on. An entry may carry
// `groupingId`; an entry without one plays on the first arrangement. These are
// pure helpers over a normalised groupings state (see groupings.js).

const arrangementIds = state => (Array.isArray(state?.groupings) ? state.groupings.map(grouping => grouping.id) : []);
const hasArrangement = (state, id) => typeof id === 'string' && arrangementIds(state).includes(id);

// The arrangement an entry plays on. A missing or dangling id resolves to the
// first arrangement; it never throws.
export function entryArrangementId(entry, groupingsState) {
  const id = entry?.groupingId;
  if (hasArrangement(groupingsState, id)) return id;
  return arrangementIds(groupingsState)[0] ?? null;
}

// How many entries name each arrangement on purpose. An entry with no id, or
// one naming an arrangement that no longer exists, counts for nothing.
export function arrangementUseCounts(playlist, groupingsState) {
  const counts = new Map();
  for (const entry of Array.isArray(playlist) ? playlist : []) {
    const id = entry?.groupingId;
    if (!hasArrangement(groupingsState, id)) continue;
    counts.set(id, (counts.get(id) || 0) + 1);
  }
  return counts;
}

// After an arrangement is deleted, its entries move to `fallbackId`. Returns the
// very same array when nothing used it.
// A comp entry IS its arrangement, so it goes with it instead of moving.
export function repointPlaylistArrangement(playlist, removedId, fallbackId) {
  const list = Array.isArray(playlist) ? playlist : [];
  if (!list.some(entry => entry?.groupingId === removedId)) return playlist;
  return list
    .filter(entry => !(entry?.type === 'comp' && entry.groupingId === removedId))
    .map(entry => (entry?.groupingId === removedId ? { ...entry, groupingId: fallbackId } : entry));
}

// A comp entry's label follows its arrangement's name. Same array when nothing
// changed.
export function renamePlaylistComps(playlist, groupingId, name) {
  const list = Array.isArray(playlist) ? playlist : [];
  const label = String(name || '').trim();
  if (!label || !list.some(entry => entry?.type === 'comp' && entry.groupingId === groupingId && entry.label !== label)) return playlist;
  return list.map(entry => (entry?.type === 'comp' && entry.groupingId === groupingId ? { ...entry, label } : entry));
}

// A new entry remembers the arrangement that is open, but only for a project
// that really stores arrangements and has more than one. Otherwise the entry is
// returned untouched, so a project that never used arrangements stays
// byte-identical.
export function stampArrangement(entry, groupingsState, storedGroupings) {
  if (!entry || storedGroupings == null) return entry;
  if (!Array.isArray(groupingsState?.groupings) || groupingsState.groupings.length < 2) return entry;
  const open = hasArrangement(groupingsState, groupingsState.activeId) ? groupingsState.activeId : groupingsState.groupings[0].id;
  return { ...entry, groupingId: open };
}
