// How the owner has organised a piece's sections: the order they are shown in
// and the named groups standalone sections are gathered under. Layout and
// Patterns both read and write this one record, so an arrangement made on
// either screen is the arrangement on the other.
//
// It is kept beside the project in this browser, exactly where Patterns has
// always kept its section order (same key, same shape), and never inside the
// project document: nothing here changes what the card plays, how the piece is
// wired, or the project's identity on a card.

const ORDER_KEY = projectId => `lw_pattern_section_display_v1:${String(projectId || 'default')}`;
const GROUPS_KEY = projectId => `lw_section_groups_v1:${String(projectId || 'default')}`;
const CHANGE_EVENT = 'lw-section-organisation';

function readJson(key, fallback) {
  try {
    return JSON.parse(window.localStorage.getItem(key) || 'null') ?? fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key, value, projectId) {
  try { window.localStorage.setItem(key, JSON.stringify(value)); } catch { /* Optional organisation. */ }
  try { window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: { projectId: String(projectId || 'default') } })); } catch { /* No window. */ }
}

export function readSectionDisplayOrder(projectId) {
  const value = readJson(ORDER_KEY(projectId), []);
  return Array.isArray(value) ? value.filter(id => typeof id === 'string') : [];
}

export function writeSectionDisplayOrder(projectId, ids) {
  writeJson(ORDER_KEY(projectId), ids, projectId);
}

export function normalizeSectionGroups(value) {
  if (!Array.isArray(value)) return [];
  const taken = new Set();
  const groups = [];
  for (const entry of value) {
    const id = typeof entry?.id === 'string' ? entry.id : '';
    if (!id || groups.some(group => group.id === id)) continue;
    const stripIds = (Array.isArray(entry.stripIds) ? entry.stripIds : [])
      .filter(stripId => typeof stripId === 'string' && stripId && !taken.has(stripId));
    stripIds.forEach(stripId => taken.add(stripId));
    if (!stripIds.length) continue;
    groups.push({ id, name: String(entry.name || '').trim() || 'Group', stripIds });
  }
  return groups;
}

export function readSectionGroups(projectId) {
  return normalizeSectionGroups(readJson(GROUPS_KEY(projectId), []));
}

export function writeSectionGroups(projectId, groups) {
  writeJson(GROUPS_KEY(projectId), normalizeSectionGroups(groups), projectId);
}

export function subscribeSectionOrganisation(projectId, listener) {
  const key = String(projectId || 'default');
  const onChange = event => { if (!event.detail || event.detail.projectId === key) listener(); };
  const onStorage = event => {
    if (event.key === ORDER_KEY(projectId) || event.key === GROUPS_KEY(projectId)) listener();
  };
  window.addEventListener(CHANGE_EVENT, onChange);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onChange);
    window.removeEventListener('storage', onStorage);
  };
}

// Rows in the owner's order. Anything the saved order does not mention keeps
// its natural place after the rows that it does.
export function orderSectionRows(rows, savedOrder, pinnedFirstId = '') {
  const positions = new Map(savedOrder.map((id, index) => [id, index]));
  const natural = new Map(rows.map((row, index) => [row.id, index]));
  return [...rows].sort((a, b) => {
    if (a.id === pinnedFirstId) return -1;
    if (b.id === pinnedFirstId) return 1;
    return (positions.get(a.id) ?? (savedOrder.length + natural.get(a.id)))
      - (positions.get(b.id) ?? (savedOrder.length + natural.get(b.id)));
  });
}

// Lift `movingIds` out of `ids` and set them down before `beforeId`
// (or at the end when there is no such id). The moved ids keep their own order.
export function moveIdsBefore(ids, movingIds, beforeId = null) {
  const moving = ids.filter(id => movingIds.includes(id));
  if (!moving.length) return ids;
  const rest = ids.filter(id => !movingIds.includes(id));
  const at = beforeId == null ? -1 : rest.indexOf(beforeId);
  if (at < 0) return [...rest, ...moving];
  return [...rest.slice(0, at), ...moving, ...rest.slice(at)];
}

// Put strips into one named group (taking them out of any other), or out of
// every group when `groupId` is null. An emptied group disappears.
export function assignStripsToGroup(groups, stripIds, groupId) {
  const moving = new Set(stripIds);
  const next = groups.map(group => ({ ...group, stripIds: group.stripIds.filter(id => !moving.has(id)) }));
  const target = groupId ? next.find(group => group.id === groupId) : null;
  if (target) target.stripIds = [...target.stripIds, ...stripIds.filter(id => !target.stripIds.includes(id))];
  return next.filter(group => group.stripIds.length > 0);
}

export function createSectionGroup(groups, stripIds, name = '') {
  const used = new Set(groups.map(group => group.id));
  let n = groups.length + 1;
  while (used.has(`group-${n}`)) n += 1;
  const id = `group-${n}`;
  const cleared = assignStripsToGroup(groups, stripIds, null);
  return {
    id,
    groups: [...cleared, { id, name: String(name).trim() || `Group ${n}`, stripIds: [...new Set(stripIds)] }],
  };
}

export function renameSectionGroup(groups, groupId, name) {
  const clean = String(name || '').trim();
  if (!clean) return groups;
  return groups.map(group => group.id === groupId ? { ...group, name: clean } : group);
}

// ── Arranging the board ──────────────────────────────────────────────────────
// `groups` is the shape lib/sectionHierarchy.js hands back: each has a `source`
// ('strip' for a divided strip's sections, 'named' for a group the owner made,
// 'single' for a section on its own) and its rows in display order. These two
// moves return a new arrangement, or null when the move is not one the piece
// allows. A divided strip's sections are physically one strip, so they can be
// reordered among themselves but never leave it, and nothing else can join.

function groupOfRow(groups, rowId) {
  return groups.find(group => group.rows.some(row => row.id === rowId)) || null;
}

const asSingle = row => ({ id: `single:${row.id}`, kind: 'single', source: 'single', sourceId: row.id, label: row.label, rows: [row] });

export function moveSectionRows(groups, rowIds, dest) {
  const destGroup = dest.type === 'cell' ? groupOfRow(groups, dest.rowId)
    : dest.type === 'group' ? groups.find(group => group.id === dest.groupId) || null
    : null;
  if (dest.type !== 'new' && !destGroup) return null;
  const moving = groups.flatMap(group => group.rows
    .filter(row => rowIds.includes(row.id) && !(dest.type === 'cell' && row.id === dest.rowId))
    // A divided strip's section only moves within its own strip.
    .filter(row => group.source !== 'strip' || group === destGroup)
    // Only its own sections can be set down inside a divided strip.
    .filter(() => !destGroup || destGroup.source !== 'strip' || group === destGroup)
    // A named group gathers sections that belong to one strip each.
    .filter(row => (dest.type === 'new' || destGroup.source === 'named') ? Boolean(row.stripId) : true));
  if (!moving.length) return null;
  const movingIds = new Set(moving.map(row => row.id));
  const next = groups
    .map(group => ({ ...group, rows: group.rows.filter(row => !movingIds.has(row.id)) }))
    .filter(group => group.rows.length > 0 || group.id === destGroup?.id);

  if (dest.type === 'new') {
    const used = new Set(groups.filter(group => group.source === 'named').map(group => group.sourceId));
    let n = used.size + 1;
    while (used.has(`group-${n}`)) n += 1;
    const sourceId = `group-${n}`;
    next.push({ id: `named:${sourceId}`, kind: 'family', source: 'named', sourceId, label: String(dest.name || '').trim() || `Group ${n}`, rows: moving });
    return next;
  }

  const target = next.find(group => group.id === destGroup.id);
  if (target.source === 'single') {
    // Set down beside a section that stands alone: the moved ones stand alone too.
    const at = next.indexOf(target) + (dest.place === 'after' ? 1 : 0);
    next.splice(at, 0, ...moving.map(asSingle));
    return next.filter(group => group.rows.length > 0);
  }
  if (dest.type === 'group') target.rows = [...target.rows, ...moving];
  else {
    const at = target.rows.findIndex(row => row.id === dest.rowId) + (dest.place === 'after' ? 1 : 0);
    target.rows = [...target.rows.slice(0, at), ...moving, ...target.rows.slice(at)];
  }
  return next;
}

export function moveSectionGroup(groups, groupId, beforeGroupId = null) {
  const moving = groups.find(group => group.id === groupId);
  if (!moving || groupId === beforeGroupId) return null;
  const rest = groups.filter(group => group.id !== groupId);
  const at = beforeGroupId == null ? -1 : rest.findIndex(group => group.id === beforeGroupId);
  if (at < 0) return [...rest, moving];
  return [...rest.slice(0, at), moving, ...rest.slice(at)];
}

// Break a named group back into sections standing alone, where it sat.
export function dissolveSectionGroup(groups, groupId) {
  const target = groups.find(group => group.id === groupId);
  if (!target || target.source !== 'named') return null;
  return groups.flatMap(group => group === target ? group.rows.map(asSingle) : [group]);
}

// What an arrangement saves: the section order, and the named groups by strip.
export function sectionArrangementRecord(groups) {
  return {
    order: groups.flatMap(group => group.rows.map(row => row.id)),
    groups: groups.filter(group => group.source === 'named').map(group => ({
      id: group.sourceId,
      name: group.label,
      stripIds: group.rows.map(row => row.stripId).filter(Boolean),
    })),
  };
}
