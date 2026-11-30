// Groupings: the different ways one piece's strips are gathered to be played.
//
// A piece's strips are the physical truth: which pin each is on, how many
// pixels it has, which end is fed. None of that lives here. A GROUPING is one
// folder structure over those strips, and a piece can have several, of which
// one is shown and played at a time (like layer comps over one set of layers).
//
//   { version: 1, activeId: 'g1',
//     groupings: [{ id: 'g1', name: 'Rings',
//       folders: [{ id: 'f1', name: 'Centre', mirrorAt: null, stripIds: ['strip-3', 'strip-1'] }] }] }
//
// Rules:
// - Inside a folder, the order of stripIds IS the order the pattern plays: it
//   runs through the first strip, then the next, as one continuous line.
// - In one grouping a strip sits in at most one folder. A strip in no folder
//   plays on its own, exactly as it does without groupings.
// - A folder may mix strips from different pins.
// - `mirrorAt` puts a DIVIDER in the folder, after that many strips. What is
//   above the divider plays as usual; what is below it shows the same thing,
//   top to bottom in step with the strips above. null means no divider.
//
// compileGroupingMap() turns a grouping into the lookup tables a player needs:
// for each folder, "position k is this strip's pixel n". That table is all a
// card would need to play a folder; it never has to know about folders.
//
// Every function is pure and returns new objects.

export const GROUPINGS_VERSION = 1;

const text = value => (typeof value === 'string' ? value.trim() : '');

function uniqueId(prefix, taken) {
  let n = taken.size + 1;
  while (taken.has(`${prefix}${n}`)) n += 1;
  return `${prefix}${n}`;
}

// The divider sits after `at` strips; it may rest at either end while the
// owner is still arranging, where it mirrors nothing.
function clampDivider(at, length) {
  if (!Number.isInteger(at)) return null;
  return Math.max(0, Math.min(length, at));
}

export const DIVIDER = '\u0000divider';
// A folder's rows with the divider as one of them, and back again.
function withDivider(folder) {
  if (folder.mirrorAt == null) return [...folder.stripIds];
  return [...folder.stripIds.slice(0, folder.mirrorAt), DIVIDER, ...folder.stripIds.slice(folder.mirrorAt)];
}
function fromRows(folder, rows) {
  const at = rows.indexOf(DIVIDER);
  return { ...folder, stripIds: rows.filter(row => row !== DIVIDER), mirrorAt: at < 0 ? null : at };
}

function normalizeFolder(folder, taken, liveStripIds, folderIds) {
  const id = text(folder?.id);
  if (!id || folderIds.has(id)) return null;
  folderIds.add(id);
  const stripIds = [];
  for (const stripId of Array.isArray(folder.stripIds) ? folder.stripIds : []) {
    if (typeof stripId !== 'string' || taken.has(stripId)) continue;
    if (liveStripIds && !liveStripIds.has(stripId)) continue;
    taken.add(stripId);
    stripIds.push(stripId);
  }
  return { id, name: text(folder.name) || 'Folder', mirrorAt: clampDivider(folder.mirrorAt, stripIds.length), stripIds };
}

// `strips`, when given, drops ids of strips that no longer exist. Folders are
// kept even when empty: an empty folder is something the owner is still filling.
export function normalizeGroupings(value, strips = null) {
  const liveStripIds = Array.isArray(strips) ? new Set(strips.map(strip => strip.id)) : null;
  const groupingIds = new Set();
  const groupings = [];
  for (const grouping of Array.isArray(value?.groupings) ? value.groupings : []) {
    const id = text(grouping?.id);
    if (!id || groupingIds.has(id)) continue;
    groupingIds.add(id);
    const taken = new Set();
    const folderIds = new Set();
    groupings.push({
      id,
      name: text(grouping.name) || `Grouping ${groupings.length + 1}`,
      folders: (Array.isArray(grouping.folders) ? grouping.folders : [])
        .map(folder => normalizeFolder(folder, taken, liveStripIds, folderIds)).filter(Boolean),
    });
  }
  if (!groupings.length) groupings.push({ id: 'g1', name: 'Grouping 1', folders: [] });
  const activeId = groupings.some(grouping => grouping.id === value?.activeId) ? value.activeId : groupings[0].id;
  return { version: GROUPINGS_VERSION, activeId, groupings };
}

export const activeGrouping = state => state.groupings.find(grouping => grouping.id === state.activeId) || state.groupings[0];

const withGrouping = (state, groupingId, change) => ({
  ...state,
  groupings: state.groupings.map(grouping => grouping.id === groupingId ? change(grouping) : grouping),
});

export function selectGrouping(state, groupingId) {
  return state.groupings.some(grouping => grouping.id === groupingId) ? { ...state, activeId: groupingId } : state;
}

// A new grouping starts as a copy of the one being looked at, so a variation
// is a few drags away rather than a rebuild.
export function addGrouping(state, name = '') {
  const id = uniqueId('g', new Set(state.groupings.map(grouping => grouping.id)));
  const source = activeGrouping(state);
  const folderIds = new Set(state.groupings.flatMap(grouping => grouping.folders.map(folder => folder.id)));
  const folders = source.folders.map(folder => {
    const folderId = uniqueId('f', folderIds);
    folderIds.add(folderId);
    return { ...folder, id: folderId, stripIds: [...folder.stripIds] };
  });
  return {
    ...state,
    activeId: id,
    groupings: [...state.groupings, { id, name: text(name) || `Grouping ${state.groupings.length + 1}`, folders }],
  };
}

export function renameGrouping(state, groupingId, name) {
  const clean = text(name);
  return clean ? withGrouping(state, groupingId, grouping => ({ ...grouping, name: clean })) : state;
}

export function removeGrouping(state, groupingId) {
  if (state.groupings.length < 2) return state;
  const groupings = state.groupings.filter(grouping => grouping.id !== groupingId);
  return { ...state, groupings, activeId: state.activeId === groupingId ? groupings[0].id : state.activeId };
}

export function addFolder(state, groupingId, { name = '', stripIds = [] } = {}) {
  const id = uniqueId('f', new Set(state.groupings.flatMap(grouping => grouping.folders.map(folder => folder.id))));
  const moving = new Set(stripIds);
  const next = withGrouping(state, groupingId, grouping => ({
    ...grouping,
    folders: [
      ...grouping.folders.map(folder => fromRows(folder, withDivider(folder).filter(row => !moving.has(row)))),
      { id, name: text(name) || `Folder ${grouping.folders.length + 1}`, mirrorAt: null, stripIds: [...moving] },
    ],
  }));
  return { state: next, folderId: id };
}

export function updateFolder(state, groupingId, folderId, patch) {
  return withGrouping(state, groupingId, grouping => ({
    ...grouping,
    folders: grouping.folders.map(folder => {
      if (folder.id !== folderId) return folder;
      const name = patch.name === undefined ? folder.name : (text(patch.name) || folder.name);
      // Turning Mirror on drops the divider in the middle; off takes it away.
      const mirrorAt = patch.mirror === undefined ? folder.mirrorAt
        : patch.mirror ? (folder.mirrorAt ?? Math.ceil(folder.stripIds.length / 2)) : null;
      return { ...folder, name, mirrorAt };
    }),
  }));
}

// Removing a folder lets its strips play on their own again.
export function removeFolder(state, groupingId, folderId) {
  return withGrouping(state, groupingId, grouping => ({
    ...grouping, folders: grouping.folders.filter(folder => folder.id !== folderId),
  }));
}

// Move strips into a folder (before `beforeStripId`, or at its end), or out of
// every folder when `folderId` is null. The moved strips keep their own order.
// `beforeStripId` may be DIVIDER: the strips land just above the divider.
export function moveStrips(state, groupingId, stripIds, folderId, beforeStripId = null) {
  const moving = stripIds.filter((stripId, index) => stripIds.indexOf(stripId) === index && stripId !== beforeStripId);
  if (!moving.length) return state;
  const set = new Set(moving);
  return withGrouping(state, groupingId, grouping => {
    if (folderId && !grouping.folders.some(folder => folder.id === folderId)) return grouping;
    return {
      ...grouping,
      folders: grouping.folders.map(folder => {
        const rest = withDivider(folder).filter(row => !set.has(row));
        if (folder.id !== folderId) return fromRows(folder, rest);
        const at = beforeStripId == null ? -1 : rest.indexOf(beforeStripId);
        return fromRows(folder, at < 0 ? [...rest, ...moving] : [...rest.slice(0, at), ...moving, ...rest.slice(at)]);
      }),
    };
  });
}

// Slide a folder's divider to sit before `beforeStripId` (or at the end).
export function moveDivider(state, groupingId, folderId, beforeStripId = null) {
  return withGrouping(state, groupingId, grouping => ({
    ...grouping,
    folders: grouping.folders.map(folder => {
      if (folder.id !== folderId) return folder;
      const at = beforeStripId == null ? folder.stripIds.length : folder.stripIds.indexOf(beforeStripId);
      return at < 0 ? folder : { ...folder, mirrorAt: at };
    }),
  }));
}

export function moveFolder(state, groupingId, folderId, beforeFolderId = null) {
  return withGrouping(state, groupingId, grouping => {
    const moving = grouping.folders.find(folder => folder.id === folderId);
    if (!moving || folderId === beforeFolderId) return grouping;
    const rest = grouping.folders.filter(folder => folder.id !== folderId);
    const at = beforeFolderId == null ? -1 : rest.findIndex(folder => folder.id === beforeFolderId);
    return { ...grouping, folders: at < 0 ? [...rest, moving] : [...rest.slice(0, at), moving, ...rest.slice(at)] };
  });
}

// A strip that was split leaves its second half beside it, in the same folder.
export function insertStripAfter(state, stripId, newStripId) {
  return {
    ...state,
    groupings: state.groupings.map(grouping => ({
      ...grouping,
      folders: grouping.folders.map(folder => {
        const rows = withDivider(folder);
        const at = rows.indexOf(stripId);
        if (at < 0 || rows.includes(newStripId)) return folder;
        return fromRows(folder, [...rows.slice(0, at + 1), newStripId, ...rows.slice(at + 1)]);
      }),
    })),
  };
}

// The strips of a grouping that are in no folder, in the order given.
export function looseStripIds(grouping, strips) {
  const inFolder = new Set(grouping.folders.flatMap(folder => folder.stripIds));
  return strips.map(strip => strip.id).filter(stripId => !inFolder.has(stripId));
}

// The mirror rule, in one place. The strips below the divider are one line of
// `length` positions; the strips above are a line of `sourceLength`. Position k
// below shows what the matching position above shows: first with first, last
// with last, in step in between when the two lines differ in length.
export function mirrorSource(position, length, sourceLength) {
  if (sourceLength <= 1 || length <= 1) return 0;
  return Math.round(position * (sourceLength - 1) / (length - 1));
}
// A divider mirrors only when there are strips on both sides of it.
export const folderMirrors = folder => folder.mirrorAt != null && folder.mirrorAt > 0 && folder.mirrorAt < folder.stripIds.length;

// The lookup tables. For each folder with strips: its line as runs of
// { stripId, count } in play order. A mirrored folder has two lines: `runs` is
// what plays (above the divider) and `mirrorRuns` is the line that copies it.
export function compileGroupingMap(grouping, strips) {
  const byId = new Map(strips.map(strip => [strip.id, strip]));
  const runsOf = stripIds => stripIds.filter(stripId => byId.has(stripId))
    .map(stripId => ({ stripId, count: Math.max(0, Number(byId.get(stripId).pixelCount) || 0) }))
    .filter(run => run.count > 0);
  const total = runs => runs.reduce((sum, run) => sum + run.count, 0);
  const folders = grouping.folders.map(folder => {
    const mirrors = folderMirrors(folder);
    const runs = runsOf(mirrors ? folder.stripIds.slice(0, folder.mirrorAt) : folder.stripIds);
    const mirrorRuns = mirrors ? runsOf(folder.stripIds.slice(folder.mirrorAt)) : [];
    return { id: folder.id, name: folder.name, runs, length: total(runs), mirrorRuns, mirrorLength: total(mirrorRuns) };
  }).filter(folder => folder.length > 0);
  return { groupingId: grouping.id, folders, loose: looseStripIds(grouping, strips) };
}
