// Groupings: the different ways one piece's strips are gathered to be played.
//
// A piece's strips are the physical truth: which pin each is on, how many
// pixels it has, which end is fed. None of that lives here. A GROUPING is one
// tree of LAYERS over those strips, and a piece can have several, of which one
// is shown and played at a time (like layer comps over one set of layers).
// The full contract is docs/layout-layers-design.md.
//
//   { version: 2, activeId: 'g1',
//     groupings: [{ id: 'g1', name: 'Whole tree', seeded: true,
//       layers: [{ id: 'l1', name: 'Canopy', mirrorOf: null, look: null,
//                  children: [{ stripId: 'strip-3' }, { id: 'l2', ... }] }],
//       stripLooks: { 'strip-3': { patternId, speed, brightness, hueShift } } }] }
//
// Rules:
// - A layer holds strips and other layers, to any depth. The order listed is
//   the order it plays: one line through everything inside it.
// - The root of a grouping holds layers only. A strip in no layer is
//   "unsorted" and plays on its own; unsorted strips are not stored.
// - A strip appears at most once per grouping. Layer ids are unique across the
//   whole record, so a ref like 'layer:l3' is never ambiguous.
// - `mirrorOf` makes a layer show what another layer shows. `look` gives a
//   layer its own pattern. A layer has one or the other, never both.
// - `stripLooks` gives a single strip its own pattern, whether or not it sits
//   in a layer. Inside a mirror layer a strip's own look is ignored.
//
// Every function is pure and returns new objects.

export const GROUPINGS_VERSION = 2;

const text = value => (typeof value === 'string' ? value.trim() : '');

function uniqueId(prefix, taken) {
  let n = taken.size + 1;
  while (taken.has(`${prefix}${n}`)) n += 1;
  return `${prefix}${n}`;
}

// ---- refs: how the panel names a row without caring if it is a layer or a strip

export const layerRef = id => `layer:${id}`;
export const stripRef = id => `strip:${id}`;
export function parseRef(ref) {
  if (typeof ref !== 'string') return null;
  const at = ref.indexOf(':');
  const type = ref.slice(0, at);
  const id = ref.slice(at + 1);
  if (at < 0 || !id || (type !== 'layer' && type !== 'strip')) return null;
  return { type, id };
}

// ---- tree helpers

const isStrip = node => typeof node?.stripId === 'string';
const nodeRef = node => (isStrip(node) ? stripRef(node.stripId) : layerRef(node.id));

// Every layer in a list of layers, depth first.
function allLayers(layers, out = []) {
  for (const layer of layers) {
    out.push(layer);
    allLayers(layer.children.filter(node => !isStrip(node)), out);
  }
  return out;
}

// The layers from the root down to (and including) `layerId`, or null.
function pathTo(layers, layerId, trail = []) {
  for (const layer of layers) {
    const next = [...trail, layer];
    if (layer.id === layerId) return next;
    const found = pathTo(layer.children.filter(node => !isStrip(node)), layerId, next);
    if (found) return found;
  }
  return null;
}

function cloneLayer(layer) {
  return { ...layer, look: layer.look ? { ...layer.look } : null, children: layer.children.map(node => (isStrip(node) ? { ...node } : cloneLayer(node))) };
}

// Rebuild the tree, replacing the layer `layerId` with `change(layer)`.
function updateLayer(layers, layerId, change) {
  return layers.map(layer => {
    if (layer.id === layerId) return change(layer);
    const children = layer.children.map(node => (isStrip(node) ? node : updateLayer([node], layerId, change)[0]));
    return children.some((node, index) => node !== layer.children[index]) ? { ...layer, children } : layer;
  });
}

// Replace the children of `parentId` (or of the root, when null).
function updateChildren(layers, parentId, change) {
  if (parentId == null) return change(layers);
  return updateLayer(layers, parentId, layer => ({ ...layer, children: change(layer.children) }));
}

export function findLayer(grouping, layerId) {
  return allLayers(grouping?.layers || []).find(layer => layer.id === layerId) || null;
}

export function parentOf(grouping, layerId) {
  const path = pathTo(grouping?.layers || [], layerId);
  return path && path.length > 1 ? path[path.length - 2] : null;
}

export function stripIdsIn(layer) {
  const out = [];
  for (const node of layer?.children || []) {
    if (isStrip(node)) out.push(node.stripId);
    else out.push(...stripIdsIn(node));
  }
  return out;
}

// The panel's rows, depth first. Strips sit one level below their layer.
export function flattenGrouping(grouping) {
  const rows = [];
  const walk = (layers, depth, parentId) => {
    for (const layer of layers) {
      rows.push({ type: 'layer', layer, depth, parentId });
      for (const node of layer.children) {
        if (isStrip(node)) rows.push({ type: 'strip', stripId: node.stripId, depth: depth + 1, parentId: layer.id });
        else walk([node], depth + 1, layer.id);
      }
    }
  };
  walk(grouping?.layers || [], 0, null);
  return rows;
}

const placedStripIds = layers => new Set(layers.flatMap(stripIdsIn));

// Project strips that sit in no layer, in wire (project) order.
export function unsortedStripIds(grouping, strips) {
  const placed = placedStripIds(grouping.layers);
  return strips.map(strip => strip.id).filter(stripId => !placed.has(stripId));
}

// ---- mirror rules

// The source must be a different layer in this grouping, not an ancestor or a
// descendant of the layer, and not a mirror itself nor inside one.
function mirrorValid(layers, layerId, sourceId) {
  if (!sourceId || sourceId === layerId) return false;
  const layerPath = pathTo(layers, layerId);
  const sourcePath = pathTo(layers, sourceId);
  if (!layerPath || !sourcePath) return false;
  if (layerPath.some(layer => layer.id === sourceId)) return false;
  if (sourcePath.some(layer => layer.id === layerId)) return false;
  if (sourcePath.some(layer => layer.mirrorOf)) return false;
  return true;
}

// Drop every link that breaks the rules. Works on a private copy and checks the
// links in listed order, so the result does not depend on how the tree was built.
function cleanMirrors(layers) {
  const copy = layers.map(cloneLayer);
  for (const layer of allLayers(copy)) {
    if (layer.mirrorOf && !mirrorValid(copy, layer.id, layer.mirrorOf)) layer.mirrorOf = null;
    if (layer.mirrorOf) layer.look = null;
  }
  return copy;
}

// Is this layer (or one inside it) already the source of another layer's link?
// Making it a mirror would break that link, so it is refused instead.
function isUsedAsSource(layers, layerId) {
  const path = pathTo(layers, layerId);
  const inside = new Set(allLayers([path[path.length - 1]]).map(layer => layer.id));
  return allLayers(layers).some(layer => layer.mirrorOf && inside.has(layer.mirrorOf));
}

export function canMirror(grouping, layerId, sourceId) {
  const layers = grouping?.layers || [];
  if (!mirrorValid(layers, layerId, sourceId)) return false;
  return !isUsedAsSource(layers, layerId);
}

export function mirrorChoices(grouping, layerId) {
  return allLayers(grouping?.layers || []).filter(layer => canMirror(grouping, layerId, layer.id));
}

// ---- reading and cleaning a stored record

function normalizeLook(look) {
  const patternId = text(look?.patternId);
  if (!patternId) return null;
  const number = (value, fallback) => (Number.isFinite(value) ? value : fallback);
  return { patternId, speed: number(look.speed, 1), brightness: number(look.brightness, 1), hueShift: number(look.hueShift, 0) };
}

function normalizeLayer(raw, ctx) {
  if (!raw || typeof raw !== 'object') return null;
  let id = text(raw.id);
  if (ctx.generateIds) id = uniqueId('l', ctx.layerIds);
  if (!id || ctx.layerIds.has(id)) return null;
  ctx.layerIds.add(id);
  const children = [];
  for (const node of Array.isArray(raw.children) ? raw.children : []) {
    if (isStrip(node)) {
      if (ctx.taken.has(node.stripId) || (ctx.live && !ctx.live.has(node.stripId))) continue;
      ctx.taken.add(node.stripId);
      children.push({ stripId: node.stripId });
    } else {
      const layer = normalizeLayer(node, ctx);
      if (layer) children.push(layer);
    }
  }
  const look = normalizeLook(raw.look);
  // `lookOn: false` keeps the layer's pattern but hands the layer back to its
  // parent, like hiding a layer effect. The key exists only when it is off.
  return { id, name: text(raw.name) || 'Layer', mirrorOf: text(raw.mirrorOf) || null, look, ...(look && raw.lookOn === false ? { lookOn: false } : {}), children };
}

// Version 1 had flat folders (and a divider we no longer keep). Each folder
// becomes a root layer with the same strips.
function layersFromGrouping(grouping, ctx) {
  if (Array.isArray(grouping.layers)) {
    return grouping.layers.map(layer => normalizeLayer(layer, ctx)).filter(Boolean);
  }
  const folders = Array.isArray(grouping.folders) ? grouping.folders : [];
  return folders.map(folder => normalizeLayer({
    name: folder?.name,
    children: (Array.isArray(folder?.stripIds) ? folder.stripIds : []).filter(stripId => typeof stripId === 'string').map(stripId => ({ stripId })),
  }, { ...ctx, generateIds: true })).filter(Boolean);
}

// A strip's own look: kept only when it is a valid look and the strip still
// exists (when the live strips are known). Always an object, empty when none.
function normalizeStripLooks(raw, live) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [stripId, value] of Object.entries(raw)) {
    if (!stripId || (live && !live.has(stripId))) continue;
    const look = normalizeLook(value);
    if (look) out[stripId] = look;
  }
  return out;
}

// `strips`, when given, drops ids of strips that no longer exist. Layers are
// kept even when empty: an empty layer is something the owner is still filling.
export function normalizeGroupings(value, strips = null) {
  const live = Array.isArray(strips) ? new Set(strips.map(strip => strip.id)) : null;
  const groupingIds = new Set();
  const layerIds = new Set();
  const groupings = [];
  for (const grouping of Array.isArray(value?.groupings) ? value.groupings : []) {
    const id = text(grouping?.id);
    if (!id || groupingIds.has(id)) continue;
    groupingIds.add(id);
    const ctx = { live, layerIds, taken: new Set(), generateIds: false };
    groupings.push({
      id,
      name: text(grouping.name) || `Grouping ${groupings.length + 1}`,
      seeded: grouping.seeded === true,
      layers: cleanMirrors(layersFromGrouping(grouping, ctx)),
      stripLooks: normalizeStripLooks(grouping.stripLooks, live),
    });
  }
  if (!groupings.length) groupings.push({ id: 'g1', name: 'Grouping 1', seeded: false, layers: [], stripLooks: {} });
  const activeId = groupings.some(grouping => grouping.id === value?.activeId) ? value.activeId : groupings[0].id;
  return { version: GROUPINGS_VERSION, activeId, groupings };
}

export const activeGrouping = state => state.groupings.find(grouping => grouping.id === state.activeId) || state.groupings[0];

// Hands back the very same state when the change left the grouping alone, so
// callers can tell "refused" from "done" by identity.
function withGrouping(state, groupingId, change) {
  const groupings = state.groupings.map(grouping => (grouping.id === groupingId ? change(grouping) : grouping));
  return groupings.some((grouping, index) => grouping !== state.groupings[index]) ? { ...state, groupings } : state;
}

const recordLayerIds = state => new Set(state.groupings.flatMap(grouping => allLayers(grouping.layers).map(layer => layer.id)));
const hasGrouping = (state, groupingId) => state.groupings.some(grouping => grouping.id === groupingId);

// ---- groupings

export function selectGrouping(state, groupingId) {
  return hasGrouping(state, groupingId) ? { ...state, activeId: groupingId } : state;
}

// A new grouping starts as a copy of the one being looked at, so a variation
// is a few drags away rather than a rebuild. Every layer gets a fresh id.
export function addGrouping(state, name = '') {
  const id = uniqueId('g', new Set(state.groupings.map(grouping => grouping.id)));
  const source = activeGrouping(state);
  const taken = recordLayerIds(state);
  const idMap = new Map();
  const copy = layer => {
    const layerId = uniqueId('l', taken);
    taken.add(layerId);
    idMap.set(layer.id, layerId);
    return { ...layer, id: layerId, look: layer.look ? { ...layer.look } : null, children: layer.children.map(node => (isStrip(node) ? { ...node } : copy(node))) };
  };
  const copied = source.layers.map(copy);
  for (const layer of allLayers(copied)) layer.mirrorOf = layer.mirrorOf ? (idMap.get(layer.mirrorOf) || null) : null;
  return {
    ...state,
    activeId: id,
    groupings: [...state.groupings, {
      id,
      name: text(name) || `Grouping ${state.groupings.length + 1}`,
      seeded: source.seeded,
      layers: copied,
      stripLooks: Object.fromEntries(Object.entries(source.stripLooks || {}).map(([stripId, own]) => [stripId, { ...own }])),
    }],
  };
}

export function renameGrouping(state, groupingId, name) {
  const clean = text(name);
  return clean ? withGrouping(state, groupingId, grouping => ({ ...grouping, name: clean })) : state;
}

export function removeGrouping(state, groupingId) {
  if (state.groupings.length < 2 || !hasGrouping(state, groupingId)) return state;
  const groupings = state.groupings.filter(grouping => grouping.id !== groupingId);
  return { ...state, groupings, activeId: state.activeId === groupingId ? groupings[0].id : state.activeId };
}

// ---- layers

export function renameLayer(state, groupingId, layerId, name) {
  const clean = text(name);
  if (!clean) return state;
  return withGrouping(state, groupingId, grouping => ({ ...grouping, layers: updateLayer(grouping.layers, layerId, layer => ({ ...layer, name: clean })) }));
}

// Takes the nodes named by `refs` out of the tree and hands back what is left.
// A ref inside another moving layer is left alone (it travels with its parent).
// `nodes` come back in tree order; `takenKeys` names exactly the ones taken.
function extract(layers, refKeys) {
  const nodes = [];
  const takenKeys = new Set();
  const walk = list => {
    const kept = [];
    for (const node of list) {
      const key = nodeRef(node);
      if (refKeys.has(key)) { nodes.push(node); takenKeys.add(key); continue; }
      kept.push(isStrip(node) ? node : { ...node, children: walk(node.children) });
    }
    return kept;
  };
  return { rest: walk(layers), nodes, takenKeys };
}

// The shared core of "move these refs somewhere": returns the new layers, or
// null when nothing would change. `wrap` turns the moved nodes into what is
// inserted (themselves for a move, one new layer for addLayer).
function relocate(grouping, refs, { parentId = null, beforeRef = null }, wrap) {
  const layers = grouping.layers;
  if (parentId != null && !findLayer(grouping, parentId)) return null;
  const seen = new Set();
  const parsed = (Array.isArray(refs) ? refs : []).map(parseRef).filter(ref => {
    if (!ref || seen.has(`${ref.type}:${ref.id}`)) return false;
    seen.add(`${ref.type}:${ref.id}`);
    return true;
  }).filter(ref => {
    if (ref.type === 'strip') return true;
    const layer = findLayer(grouping, ref.id);
    if (!layer) return false;
    // A layer cannot go into itself or into something inside it.
    return parentId == null || !allLayers([layer]).some(inner => inner.id === parentId);
  });
  if (!parsed.length) return null;
  const placed = placedStripIds(layers);
  const { rest, nodes, takenKeys } = extract(layers, new Set(parsed.map(ref => `${ref.type}:${ref.id}`)));
  // Strips that were unsorted are not in the tree yet; they join after the rest.
  const fresh = parsed.filter(ref => ref.type === 'strip' && !placed.has(ref.id)).map(ref => ({ stripId: ref.id }));
  const moving = [...nodes, ...fresh];
  if (!moving.length) return null;

  const before = parentId == null ? layers : findLayer(grouping, parentId).children;
  // A beforeRef that is itself moving means "at that position": the next
  // sibling that is staying put.
  let anchorKey = null;
  const beforeAt = before.findIndex(node => nodeRef(node) === beforeRef);
  if (beforeAt >= 0) {
    const anchor = before.slice(beforeAt).find(node => !takenKeys.has(nodeRef(node)));
    anchorKey = anchor ? nodeRef(anchor) : null;
  }
  const inserted = wrap(parentId == null ? moving.filter(node => !isStrip(node)) : moving, parentId, moving);
  const next = updateChildren(rest, parentId, children => {
    const at = anchorKey == null ? -1 : children.findIndex(node => nodeRef(node) === anchorKey);
    return at < 0 ? [...children, ...inserted] : [...children.slice(0, at), ...inserted, ...children.slice(at)];
  });
  return next;
}

export function addLayer(state, groupingId, { parentId = null, name = '', refs = [], beforeRef = null } = {}) {
  const grouping = state.groupings.find(item => item.id === groupingId);
  if (!grouping || (parentId != null && !findLayer(grouping, parentId))) return { state, layerId: null };
  const layerId = uniqueId('l', recordLayerIds(state));
  const label = text(name) || `Layer ${allLayers(grouping.layers).length + 1}`;
  const make = children => ({ id: layerId, name: label, mirrorOf: null, look: null, children });
  const moved = relocate(grouping, refs, { parentId, beforeRef }, (_layersOnly, _parent, all) => [make(all)]);
  const layers = moved || updateChildren(grouping.layers, parentId, children => {
    const at = children.findIndex(node => nodeRef(node) === beforeRef);
    const empty = make([]);
    return at < 0 ? [...children, empty] : [...children.slice(0, at), empty, ...children.slice(at)];
  });
  return { state: withGrouping(state, groupingId, item => ({ ...item, layers: cleanMirrors(layers) })), layerId };
}

// Removing a layer removes everything inside it; its strips become unsorted.
export function removeLayer(state, groupingId, layerId) {
  return withGrouping(state, groupingId, grouping => {
    const gone = findLayer(grouping, layerId);
    if (!gone) return grouping;
    const goneIds = new Set(allLayers([gone]).map(layer => layer.id));
    const prune = list => list.filter(node => isStrip(node) || !goneIds.has(node.id))
      .map(node => (isStrip(node) ? node : { ...node, mirrorOf: goneIds.has(node.mirrorOf) ? null : node.mirrorOf, children: prune(node.children) }));
    return { ...grouping, layers: prune(grouping.layers) };
  });
}

// Setting a mirror clears the layer's own look, and the other way round.
export function setLayerMirror(state, groupingId, layerId, sourceId) {
  return withGrouping(state, groupingId, grouping => {
    if (!findLayer(grouping, layerId)) return grouping;
    if (sourceId == null) return { ...grouping, layers: updateLayer(grouping.layers, layerId, layer => ({ ...layer, mirrorOf: null })) };
    if (!canMirror(grouping, layerId, sourceId)) return grouping;
    return { ...grouping, layers: updateLayer(grouping.layers, layerId, layer => ({ ...layer, mirrorOf: sourceId, look: null })) };
  });
}

export function setLayerLook(state, groupingId, layerId, look) {
  const clean = look == null ? null : normalizeLook(look);
  if (look != null && !clean) return state;
  return withGrouping(state, groupingId, grouping => ({
    ...grouping,
    layers: updateLayer(grouping.layers, layerId, layer => ({ ...layer, look: clean, mirrorOf: clean ? null : layer.mirrorOf })),
  }));
}

// A strip's own pattern, set or cleared (look null). It works for a strip in a
// layer and for one in no layer. An invalid look hands back the same state.
export function setStripLook(state, groupingId, stripId, look) {
  if (typeof stripId !== 'string' || !stripId) return state;
  const clean = look == null ? null : normalizeLook(look);
  if (look != null && !clean) return state;
  return withGrouping(state, groupingId, grouping => {
    const current = grouping.stripLooks || {};
    if (!clean) {
      if (!current[stripId]) return grouping.stripLooks ? grouping : { ...grouping, stripLooks: {} };
      const { [stripId]: _gone, ...rest } = current;
      return { ...grouping, stripLooks: rest };
    }
    return { ...grouping, stripLooks: { ...current, [stripId]: clean } };
  });
}

export const stripLookOf = (grouping, stripId) => grouping?.stripLooks?.[stripId] || null;

// The layer's own pattern is in charge: it has one, and it is switched on.
export const playsOwnLook = layer => Boolean(layer?.look) && layer.lookOn !== false;

// Switch a layer's own pattern off (its parent plays it again) or back on.
// The pattern and its settings are kept either way.
export function setLayerLookOn(state, groupingId, layerId, on) {
  return withGrouping(state, groupingId, grouping => ({
    ...grouping,
    layers: updateLayer(grouping.layers, layerId, layer => {
      if (!layer.look || (layer.lookOn !== false) === Boolean(on)) return layer;
      const { lookOn, ...rest } = layer;
      return on ? rest : { ...rest, lookOn: false };
    }),
  }));
}

// A copy of a layer's STRUCTURE, set down right after it: the same sublayers,
// names and patterns, but no strips, because a strip is a real piece of LED
// and sits in one layer only. With `mirror`, the copy mirrors the original,
// ready for the matching strips to be dragged in.
export function duplicateLayer(state, groupingId, layerId, { mirror = false } = {}) {
  const grouping = state.groupings.find(item => item.id === groupingId);
  const source = grouping && findLayer(grouping, layerId);
  if (!source) return { state, layerId: null };
  const taken = new Set(state.groupings.flatMap(item => allLayers(item.layers).map(layer => layer.id)));
  const copy = (layer, top) => {
    const id = uniqueId('l', taken);
    taken.add(id);
    const { lookOn, ...rest } = layer;
    return {
      ...rest,
      id,
      name: top ? `${layer.name} copy` : layer.name,
      mirrorOf: null,
      look: layer.look ? { ...layer.look } : null,
      ...(layer.look && lookOn === false ? { lookOn: false } : {}),
      children: layer.children.filter(node => !isStrip(node)).map(node => copy(node, false)),
    };
  };
  const made = copy(source, true);
  const parent = parentOf(grouping, layerId);
  const insert = nodes => {
    const at = nodes.findIndex(node => !isStrip(node) && node.id === layerId);
    return [...nodes.slice(0, at + 1), made, ...nodes.slice(at + 1)];
  };
  let next = withGrouping(state, groupingId, item => ({
    ...item,
    layers: parent ? updateLayer(item.layers, parent.id, layer => ({ ...layer, children: insert(layer.children) })) : insert(item.layers),
  }));
  if (mirror) next = setLayerMirror(next, groupingId, made.id, layerId);
  return { state: next, layerId: made.id };
}

// ---- moving

const sameShape = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export function canMoveNodes(grouping, refs, { parentId = null, beforeRef = null } = {}) {
  const next = relocate(grouping, refs, { parentId, beforeRef }, nodes => nodes);
  return next != null && !sameShape(next, grouping.layers);
}

// Strips moved to the root leave the tree (the root holds layers only), so
// they become unsorted.
export function moveNodes(state, groupingId, refs, { parentId = null, beforeRef = null } = {}) {
  const grouping = state.groupings.find(item => item.id === groupingId);
  if (!grouping) return state;
  const next = relocate(grouping, refs, { parentId, beforeRef }, nodes => nodes);
  if (!next || sameShape(next, grouping.layers)) return state;
  return withGrouping(state, groupingId, item => ({ ...item, layers: cleanMirrors(next) }));
}

// A strip that was split leaves its second half beside it, in the same layer.
export function insertStripAfter(state, stripId, newStripId) {
  const insert = list => {
    const at = list.findIndex(node => isStrip(node) && node.stripId === stripId);
    if (at >= 0) return [...list.slice(0, at + 1), { stripId: newStripId }, ...list.slice(at + 1)];
    return list.map(node => (isStrip(node) ? node : { ...node, children: insert(node.children) }));
  };
  return {
    ...state,
    groupings: state.groupings.map(grouping => {
      const placed = placedStripIds(grouping.layers);
      let next = grouping;
      if (placed.has(stripId) && !placed.has(newStripId)) next = { ...next, layers: insert(grouping.layers) };
      // The new half keeps the pattern its original strip had.
      const own = grouping.stripLooks?.[stripId];
      if (own && !grouping.stripLooks[newStripId]) next = { ...next, stripLooks: { ...grouping.stripLooks, [newStripId]: { ...own } } };
      return next;
    }),
  };
}

// First open of an empty grouping: one layer per bucket (the artwork's own
// layers, say). Runs once; emptying the grouping by hand later does not refill
// it. Nothing is marked seeded while there is nothing to seed from.
export function seedGrouping(state, groupingId, buckets) {
  const grouping = state.groupings.find(item => item.id === groupingId);
  if (!grouping || grouping.layers.length || grouping.seeded) return state;
  const taken = recordLayerIds(state);
  const used = new Set();
  const layers = [];
  for (const bucket of Array.isArray(buckets) ? buckets : []) {
    const stripIds = (Array.isArray(bucket?.stripIds) ? bucket.stripIds : []).filter(stripId => typeof stripId === 'string' && !used.has(stripId) && used.add(stripId));
    if (!stripIds.length) continue;
    const id = uniqueId('l', taken);
    taken.add(id);
    layers.push({ id, name: text(bucket.name) || `Layer ${layers.length + 1}`, mirrorOf: null, look: null, children: stripIds.map(stripId => ({ stripId })) });
  }
  if (!layers.length) return state;
  return withGrouping(state, groupingId, item => ({ ...item, seeded: true, layers }));
}

// ---- playing

// The mirror rule, in one place. A mirror line has `length` positions and its
// source has `sourceLength`. Position k shows what the matching source position
// shows: first with first, last with last, in step in between.
export function mirrorSource(position, length, sourceLength) {
  if (sourceLength <= 1 || length <= 1) return 0;
  return Math.round(position * (sourceLength - 1) / (length - 1));
}

// Who plays and who mirrors, as lines of strip ids (no pixel counts yet), so
// the compiled map and the preview cannot disagree about the order.
// A root layer is a player; so is a nested layer with its own look. A layer
// that mirrors is never a player and its strips play nowhere on their own.
// A strip with its own look is its own player too: it is left out of every
// line around it, except inside a mirror layer where its look is ignored.
// `strips` lists them: placed ones (inside a layer) and unplaced ones (in
// `stripLooks` but in no layer). A mirror's SOURCE line is untouched by this:
// it is still every strip inside the source, so the mirror copies whatever
// those pixels show.
export function groupingLines(grouping) {
  const players = [];
  const mirrors = [];
  const strips = [];
  const stripLooks = grouping?.stripLooks || {};
  const ownLook = stripId => stripLooks[stripId] || null;
  const playerLine = layer => layer.children.flatMap(node => {
    if (isStrip(node)) return ownLook(node.stripId) ? [] : [node.stripId];
    if (node.mirrorOf || playsOwnLook(node)) return [];
    return playerLine(node);
  });
  const walk = (layer, isRoot) => {
    if (layer.mirrorOf) {
      const source = findLayer(grouping, layer.mirrorOf);
      if (source) { mirrors.push({ layer, stripIds: stripIdsIn(layer), source, sourceStripIds: stripIdsIn(source) }); return; }
    } else {
      for (const node of layer.children) {
        if (isStrip(node) && ownLook(node.stripId)) strips.push({ stripId: node.stripId, look: { ...ownLook(node.stripId) }, placed: true });
      }
    }
    if (isRoot || playsOwnLook(layer)) players.push({ layer, stripIds: playerLine(layer) });
    for (const node of layer.children) if (!isStrip(node)) walk(node, false);
  };
  for (const layer of grouping?.layers || []) walk(layer, true);
  const inLayers = placedStripIds(grouping?.layers || []);
  for (const stripId of Object.keys(stripLooks)) {
    if (!inLayers.has(stripId)) strips.push({ stripId, look: { ...stripLooks[stripId] }, placed: false });
  }
  return { players, mirrors, strips };
}

// The lookup tables. A line is runs of { stripId, count } in play order; that
// table is all a card needs: position k is found by walking the runs.
export function compileGroupingMap(grouping, strips) {
  const byId = new Map(strips.map(strip => [strip.id, strip]));
  const runsOf = stripIds => stripIds.filter(stripId => byId.has(stripId))
    .map(stripId => ({ stripId, count: Math.max(0, Number(byId.get(stripId).pixelCount) || 0) }))
    .filter(run => run.count > 0);
  const total = runs => runs.reduce((sum, run) => sum + run.count, 0);
  const lines = groupingLines(grouping);
  const players = lines.players.map(({ layer, stripIds }) => {
    const runs = runsOf(stripIds);
    return { layerId: layer.id, name: layer.name, look: playsOwnLook(layer) ? { ...layer.look } : null, runs, length: total(runs) };
  }).filter(player => player.length > 0);
  const mirrors = lines.mirrors.map(({ layer, stripIds, source, sourceStripIds }) => {
    const runs = runsOf(stripIds);
    const sourceRuns = runsOf(sourceStripIds);
    return { layerId: layer.id, name: layer.name, ofLayerId: source.id, runs, length: total(runs), sourceRuns, sourceLength: total(sourceRuns) };
  }).filter(mirror => mirror.length > 0 && mirror.sourceLength > 0);
  const stripPlayers = lines.strips.filter(entry => byId.has(entry.stripId))
    .map(({ stripId, look }) => ({ stripId, look: { ...look }, count: Math.max(0, Number(byId.get(stripId).pixelCount) || 0) }))
    .filter(entry => entry.count > 0);
  return { groupingId: grouping.id, players, mirrors, stripPlayers, unsorted: unsortedStripIds(grouping, strips) };
}

// ---- saving in the project

// A record that carries no choice: one grouping, no layers, no strip looks. Its
// name and `seeded` flag do not count. Such a record is never stored in the
// project, so a project that never used layers saves exactly as it did before.
export function groupingsAreEmpty(state) {
  const list = state?.groupings;
  if (!Array.isArray(list) || list.length !== 1) return !Array.isArray(list) || list.length === 0;
  const [only] = list;
  return !(only?.layers?.length) && !Object.keys(only?.stripLooks || {}).length;
}

// What the project stores for a record: the normalised record, or undefined
// when it is empty (the caller then leaves the key out).
export function groupingsForProject(value, strips = null) {
  if (value == null) return undefined;
  const state = normalizeGroupings(value, strips);
  return groupingsAreEmpty(state) ? undefined : state;
}

// Rewrites strip ids when strips are renumbered on load. An id that maps to
// nothing is left as it is here and falls out when the record is normalised
// against the live strips. Works on the raw saved shape (layers, or the old
// v1 folders) so it can run before normalising.
export function remapGroupingsStripIds(value, oldToNew) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.groupings)) return value;
  const lookup = id => (oldToNew.has(id) ? oldToNew.get(id) : id);
  const remapNode = node => {
    if (!node || typeof node !== 'object') return node;
    if (typeof node.stripId === 'string') return { ...node, stripId: lookup(node.stripId) };
    return Array.isArray(node.children) ? { ...node, children: node.children.map(remapNode) } : node;
  };
  return {
    ...value,
    groupings: value.groupings.map(grouping => {
      if (!grouping || typeof grouping !== 'object') return grouping;
      const next = { ...grouping };
      if (Array.isArray(grouping.layers)) next.layers = grouping.layers.map(remapNode);
      if (Array.isArray(grouping.folders)) {
        next.folders = grouping.folders.map(folder => (Array.isArray(folder?.stripIds)
          ? { ...folder, stripIds: folder.stripIds.map(lookup) } : folder));
      }
      if (grouping.stripLooks && typeof grouping.stripLooks === 'object') {
        next.stripLooks = Object.fromEntries(Object.entries(grouping.stripLooks).map(([id, look]) => [lookup(id), look]));
      }
      return next;
    }),
  };
}
