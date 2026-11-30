// Read-only grouping of the Patterns section rows by the piece's real
// hierarchy. It never invents identity: a group is either a divided strip's
// connected sections (a Layout section family) or a single section standing
// alone. Layout layer groups already compile to ONE section target, so they
// arrive here as a single row and are reported as such.
//
// Order is the caller's: rows come in display order and a group sits where
// its first row sits, so the existing drag and keyboard reorder still decide
// what the owner sees.

function familyForStrip(families, stripId) {
  if (!stripId) return null;
  return families.find(family => Array.isArray(family?.memberIds) && family.memberIds.includes(stripId)) || null;
}

// "Petal 02 inner" under the group "Petal 02" reads as "inner". The full name
// stays available to callers for labels, titles and assistive text.
export function shortSectionLabel(label, groupLabel) {
  const full = String(label || '').trim();
  const parent = String(groupLabel || '').trim();
  if (!parent || full.length <= parent.length) return full;
  if (full.toLowerCase().startsWith(parent.toLowerCase())) {
    const rest = full.slice(parent.length).replace(/^[\s·:/–—-]+/, '').trim();
    if (rest) return rest;
  }
  return full;
}

export function groupSectionRows({ rows = [], targets = [], sectionFamilies = [], layerGroups = [], namedGroups = [] } = {}) {
  const families = Array.isArray(sectionFamilies) ? sectionFamilies : [];
  // Groups the owner made by hand (lib/sectionOrganisation.js). A divided
  // strip's sections always stay with their strip; a named group only gathers
  // sections that stand alone.
  const named = Array.isArray(namedGroups) ? namedGroups : [];
  const targetById = new Map((targets || []).map(target => [target.id, target]));
  const stripGroupSize = new Map();
  for (const group of Array.isArray(layerGroups) ? layerGroups : []) {
    if (group?.type && group.type !== 'strip') continue;
    const id = String(group?.groupId || group?.id || '');
    if (id) stripGroupSize.set(id, (group.members || []).length);
  }
  const groups = [];
  const byKey = new Map();
  for (const row of rows) {
    const target = targetById.get(row.id);
    if (!target || target.kind !== 'section') continue;
    const family = familyForStrip(families, target.stripId);
    const namedGroup = family || !target.stripId ? null
      : named.find(group => Array.isArray(group?.stripIds) && group.stripIds.includes(target.stripId)) || null;
    const key = family ? `family:${family.id}` : namedGroup ? `named:${namedGroup.id}` : `single:${row.id}`;
    let group = byKey.get(key);
    if (!group) {
      group = {
        id: key,
        kind: family || namedGroup ? 'family' : 'single',
        source: family ? 'strip' : namedGroup ? 'named' : 'single',
        sourceId: family ? family.id : namedGroup ? namedGroup.id : row.id,
        label: family ? String(family.parentName || 'Strip') : namedGroup ? String(namedGroup.name || 'Group') : String(row.label || ''),
        rows: [],
      };
      byKey.set(key, group);
      groups.push(group);
    }
    const stripCount = stripGroupSize.get(target.zoneId) || stripGroupSize.get(target.id) || 0;
    group.rows.push({
      ...row,
      shortLabel: family || namedGroup ? shortSectionLabel(row.label, group.label) : String(row.label || ''),
      stripCount,
    });
  }
  return groups;
}

// How much room the register needs: drives the density of the layout, never
// what is shown.
export function sectionRegisterScale(groups = []) {
  const sections = groups.reduce((sum, group) => sum + group.rows.length, 0);
  if (groups.length > 10) return 'large';
  if (groups.length > 6 || sections > 16) return 'medium';
  return 'small';
}
