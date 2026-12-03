// Groupings: the different ways one piece's strips are gathered to be played.
//
// A piece's strips are the physical truth: which pin each is on, how many
// pixels it has, which end is fed. None of that lives here. A GROUPING is one
// tree of LAYERS over those strips, and a piece can have several, of which one
// is shown and played at a time (like layer comps over one set of layers).
// The full contract is docs/layout-layers-design.md.
//
//   { version: 3, activeId: 'g1',
//     swatches: { fire: { patternId: 'fire', speed: 2, brightness: 1, hueShift: 0 },
//                 s1: { patternId: 'fire', name: 'Slow fire', speed: 0.5, ... } },
//     groupings: [{ id: 'g1', name: 'Whole tree', seeded: true,
//       layers: [{ id: 'l1', name: 'Canopy', mirrorOf: null, look: { swatchId: 'fire' },
//                  children: [{ stripId: 'strip-3' }, { id: 'l2', ... }] }],
//       stripLooks: { 'strip-3': { swatchId: 's1' } } }] }
//
// PATTERNS ARE GLOBAL SWATCHES (like Illustrator). A pattern's speed, brightness
// and hue belong to a SWATCH; a layer or strip only points at one (`{ swatchId }`).
// Edit a swatch and every layer and strip using it changes; duplicate a swatch
// to get an independent variant. Every pattern id is itself a built-in swatch;
// `swatches[patternId]` exists only when its settings were changed. Custom
// swatches (ids s1, s2, ...) are named variants of a pattern.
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
// - A MIRROR GROUP is a layer with `effect: 'mirror'`. Its first child layer is
//   the source and plays the pattern; every later child layer copies it. The
//   stored truth for playback stays `mirrorOf` / `mirrorFlip` on the copies:
//   `syncMirrorGroups` keeps those links in step with the group, so the card
//   compile and the preview never need to know a group exists. Strips sit in
//   the side layers, never directly in the group. A legacy link between
//   siblings is wrapped in a group when a record is read.
// - `stripLooks` gives a single strip its own pattern, whether or not it sits
//   in a layer. Inside a mirror layer a strip's own look is ignored.
//
// Every function is pure and returns new objects.

export const GROUPINGS_VERSION = 3;

const text = value => (typeof value === 'string' ? value.trim() : '');

const DEFAULT_SETTINGS = { speed: 1, brightness: 1, hueShift: 0 };
const SETTING_KEYS = ['speed', 'brightness', 'hueShift'];
const sameSettings = (a, b) => SETTING_KEYS.every(key => a[key] === b[key]);
const settingsOf = source => ({
  speed: Number.isFinite(source?.speed) ? source.speed : DEFAULT_SETTINGS.speed,
  brightness: Number.isFinite(source?.brightness) ? source.brightness : DEFAULT_SETTINGS.brightness,
  hueShift: Number.isFinite(source?.hueShift) ? source.hueShift : DEFAULT_SETTINGS.hueShift,
});
// Custom swatch ids look like s1, s2. A built-in id is any pattern id.
const looksLikeCustomId = id => /^s\d+$/.test(id);

function uniqueId(prefix, taken) {
  let n = taken.size + 1;
  while (taken.has(`${prefix}${n}`)) n += 1;
  return `${prefix}${n}`;
}

// Custom swatch ids count up from s1 whatever else the table holds.
function freshSwatchId(swatches) {
  let n = 1;
  while (swatches[`s${n}`]) n += 1;
  return `s${n}`;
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
    else delete layer.mirrorFlip;
  }
  return copy;
}

// ---- mirror groups

export const isMirrorGroup = layer => layer?.effect === 'mirror';
const layerKids = layer => layer.children.filter(node => !isStrip(node));

// Keeps the links in step with every Mirror group, at any depth: the first
// child layer is the source (no link of its own), every later child layer
// copies it. A look on the group moves to the source. A copy already linked to
// the source keeps its direction; a new copy loses it (the panel works it out).
// Hands back the very same array when nothing needs to change.
export function syncMirrorGroups(layers) {
  let changed = false;
  const visit = layer => {
    const children = layer.children.map(node => (isStrip(node) ? node : visit(node)));
    let self = children.some((node, index) => node !== layer.children[index]) ? { ...layer, children } : layer;
    if (!isMirrorGroup(self)) return self;
    const kids = layerKids(self);
    if (!kids.length) return self;
    const source = kids[0];
    const groupLook = self.look;
    const ownLink = source.mirrorOf || source.mirrorFlip;
    const adopts = groupLook && !source.look;
    let nextSource = source;
    if (ownLink || adopts) {
      const { mirrorFlip, ...rest } = source;
      nextSource = { ...rest, mirrorOf: null };
      if (adopts) { nextSource.look = groupLook; if (self.lookOn === false) nextSource.lookOn = false; }
    }
    // Links that point at the inside of another side of this group were made
    // by pairing; they are cleared wherever pairing no longer applies.
    const sideKidIds = new Set(kids.flatMap(kid => layerKids(kid).map(inner => inner.id)));
    const unpair = layer => {
      let touched = false;
      const children = layer.children.map(node => {
        if (isStrip(node) || !node.mirrorOf || !sideKidIds.has(node.mirrorOf)) return node;
        touched = true;
        const { mirrorFlip, ...rest } = node;
        return { ...rest, mirrorOf: null };
      });
      return touched ? { ...layer, children } : layer;
    };
    // A side PAIRS with the source, layer by layer in listed order, when both
    // hold only layers and the same number of them (two or more): the first
    // layer of the copy shows the first of the source, and so on.
    const sourceInner = layerKids(nextSource);
    const pairs = kid => sourceInner.length >= 2 && !nextSource.children.some(isStrip)
      && !kid.children.some(isStrip) && layerKids(kid).length === sourceInner.length;
    const unpairedSource = unpair(nextSource);
    if (unpairedSource !== nextSource) nextSource = unpairedSource;
    const copies = new Map([[source, nextSource]]);
    for (const kid of kids.slice(1)) {
      if (pairs(kid)) {
        let touched = Boolean(kid.mirrorOf || kid.mirrorFlip || kid.look);
        const { mirrorFlip: _flip, lookOn: _on, ...base } = kid;
        const children = kid.children.map((inner, index) => {
          const target = sourceInner[index].id;
          if (inner.mirrorOf === target && !inner.look) return inner;
          touched = true;
          const { mirrorFlip, lookOn, ...rest } = inner;
          return { ...rest, mirrorOf: target, look: null, ...(inner.mirrorOf === target && mirrorFlip ? { mirrorFlip } : {}) };
        });
        if (touched) copies.set(kid, { ...base, mirrorOf: null, look: null, children });
        continue;
      }
      const cleared = unpair(kid);
      if (cleared === kid && kid.mirrorOf === source.id && !kid.look) continue;
      const { mirrorFlip, lookOn, ...rest } = cleared;
      copies.set(kid, { ...rest, mirrorOf: source.id, look: null, ...(kid.mirrorOf === source.id && mirrorFlip ? { mirrorFlip } : {}) });
    }
    if (groupLook) {
      const { lookOn, ...rest } = self;
      self = { ...rest, look: null };
    }
    const nextChildren = self.children.map(node => copies.get(node) || node);
    if (nextChildren.some((node, index) => node !== layer.children[index]) || self !== layer) {
      changed = true;
      return { ...self, children: nextChildren };
    }
    return self;
  };
  const next = layers.map(visit);
  if (!changed && next.every((layer, index) => layer === layers[index])) return layers;
  return cleanMirrors(next);
}

// Takes the Mirror effect off a layer. Its sides stay, as ordinary layers.
export function removeMirrorEffect(state, groupingId, layerId) {
  return withGrouping(state, groupingId, grouping => {
    const layer = findLayer(grouping, layerId);
    if (!isMirrorGroup(layer)) return grouping;
    return { ...grouping, layers: updateLayer(grouping.layers, layerId, item => {
      const { effect, ...rest } = item;
      return { ...rest, children: item.children.map(node => {
        if (isStrip(node)) return node;
        const { mirrorFlip, ...side } = node;
        return { ...side, mirrorOf: null };
      }) };
    }) };
  });
}

// Every link that is new (or points somewhere new) since `prev` gets its
// direction from `needsFlip(copyLayer, sourceLayer)`. The very same state comes
// back when there is nothing to do.
export function refreshMirrorFlips(next, prev, needsFlip) {
  if (!next || next === prev || typeof needsFlip !== 'function') return next;
  let changed = false;
  const groupings = next.groupings.map(grouping => {
    const before = prev?.groupings?.find(item => item.id === grouping.id);
    const known = new Map(allLayers(before?.layers || []).map(layer => [layer.id, layer.mirrorOf || null]));
    const fresh = allLayers(grouping.layers).filter(layer => layer.mirrorOf && known.get(layer.id) !== layer.mirrorOf);
    if (!fresh.length) return grouping;
    let layers = grouping.layers;
    for (const layer of fresh) {
      const source = findLayer(grouping, layer.mirrorOf);
      if (!source) continue;
      const flip = Boolean(needsFlip(layer, source));
      if ((layer.mirrorFlip === true) === flip) continue;
      layers = updateLayer(layers, layer.id, item => {
        const { mirrorFlip, ...rest } = item;
        return flip ? { ...rest, mirrorFlip: true } : rest;
      });
    }
    if (layers === grouping.layers) return grouping;
    changed = true;
    return { ...grouping, layers };
  });
  return changed ? { ...next, groupings } : next;
}

// Wraps `refs` (layers and strips) in a new Mirror group, set down where the
// first one was. Each strip becomes a side layer of its own; a layer moves in
// as it is. With no refs it adds an empty group at the root. Same state back
// (layerId null) when a ref is a copy inside another Mirror group, or one ref
// contains another.
export function addMirrorGroup(state, groupingId, refs = [], { name = '', stripNames = {} } = {}) {
  const none = { state, layerId: null };
  const grouping = state.groupings.find(item => item.id === groupingId);
  if (!grouping) return none;
  const seen = new Set();
  const parsed = (Array.isArray(refs) ? refs : []).map(parseRef).filter(ref => {
    if (!ref || seen.has(`${ref.type}:${ref.id}`)) return false;
    seen.add(`${ref.type}:${ref.id}`);
    return true;
  });
  const taken = recordLayerIds(state);
  const groupId = uniqueId('l', taken);
  taken.add(groupId);
  const label = text(name) || 'Mirror';
  const make = children => ({ id: groupId, name: label, effect: 'mirror', mirrorOf: null, look: null, children });
  const commit = layers => ({ state: withGrouping(state, groupingId, item => ({ ...item, layers: cleanMirrors(layers) })), layerId: groupId });
  if (!parsed.length) return commit([...grouping.layers, make([])]);

  const parentIdOf = ref => {
    if (ref.type === 'layer') return parentOf(grouping, ref.id)?.id ?? null;
    return allLayers(grouping.layers).find(layer => layer.children.some(node => isStrip(node) && node.stripId === ref.id))?.id ?? null;
  };
  const layerRefs = parsed.filter(ref => ref.type === 'layer');
  for (const ref of layerRefs) {
    const layer = findLayer(grouping, ref.id);
    if (!layer) return none;
    if (layer.mirrorOf && isMirrorGroup(parentOf(grouping, ref.id))) return none;
    // Nothing may sit inside another thing that is being wrapped.
    const inside = new Set(allLayers([layer]).map(item => item.id));
    if (layerRefs.some(other => other !== ref && inside.has(other.id))) return none;
    const owned = new Set(stripIdsIn(layer));
    if (parsed.some(other => other.type === 'strip' && owned.has(other.id))) return none;
  }
  const parents = new Set(parsed.map(parentIdOf));
  const parentId = parents.size === 1 ? [...parents][0] : null;
  const wanted = new Set(parsed.map(ref => `${ref.type}:${ref.id}`));
  const siblings = parentId == null ? grouping.layers : findLayer(grouping, parentId).children;
  const firstNode = siblings.find(node => wanted.has(nodeRef(node)));
  const beforeRef = firstNode ? nodeRef(firstNode) : null;
  let sideNumber = 0;
  const moved = relocate(grouping, parsed.map(ref => `${ref.type}:${ref.id}`),
    { parentId, beforeRef },
    (_layersOnly, _parent, all) => [make(all.map(node => {
      if (!isStrip(node)) return node;
      const id = uniqueId('l', taken);
      taken.add(id);
      sideNumber += 1;
      return { id, name: text(stripNames?.[node.stripId]) || `Side ${sideNumber}`, mirrorOf: null, look: null, children: [node] };
    }))]);
  return moved ? commit(moved) : none;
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

// Reads a stored look as it may have been saved: version 3 `{ swatchId }`, or
// the version 2 form with its settings inline (kept as-is until the whole
// record is read, then moved onto swatches by `finishLooks`).
function readLook(look) {
  if (!look || typeof look !== 'object') return null;
  const swatchId = text(look.swatchId);
  if (swatchId) return { swatchId };
  const patternId = text(look.patternId);
  if (!patternId) return null;
  return { patternId, ...settingsOf(look) };
}

// The swatch table as stored. An entry whose patternId equals its own id is a
// built-in override; any other entry is a custom swatch. Overrides equal to the
// defaults carry no information and are dropped.
function normalizeSwatches(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, entry] of Object.entries(raw)) {
    const id = text(key);
    const patternId = text(entry?.patternId);
    if (!id || !patternId || !entry || typeof entry !== 'object') continue;
    const settings = settingsOf(entry);
    if (patternId === id) {
      if (!sameSettings(settings, DEFAULT_SETTINGS)) out[id] = { patternId, ...settings };
    } else {
      out[id] = { patternId, name: text(entry.name) || patternId, ...settings };
    }
  }
  return out;
}

// Rebuilds every layer look with `change(look)` (null drops it, and a dropped
// look takes its on/off flag with it).
function mapLayerLooks(layers, change) {
  return layers.map(layer => {
    const look = layer.look ? change(layer.look) : null;
    const next = { ...layer, look, children: layer.children.map(node => (isStrip(node) ? node : mapLayerLooks([node], change)[0])) };
    if (!look) delete next.lookOn;
    return next;
  });
}

function mapGroupingLooks(grouping, change) {
  const stripLooks = {};
  for (const [stripId, look] of Object.entries(grouping.stripLooks || {})) {
    const next = change(look);
    if (next) stripLooks[stripId] = next;
  }
  return { ...grouping, layers: mapLayerLooks(grouping.layers, change), stripLooks };
}

// Once the whole record is read: move version 2 inline settings onto swatches so
// every layer keeps playing exactly what it played, and drop looks that point
// at a custom swatch that does not exist.
// A pattern's default settings stay on the built-in swatch when any look uses
// them (changing the built-in would change that look). Otherwise the first
// different settings become the built-in's override; any further different
// settings become custom swatches named "<pattern> 2", "<pattern> 3", ...
function finishLooks(groupings, storedSwatches) {
  const swatches = { ...storedSwatches };
  const legacy = [];
  const defaultUsed = new Set();
  const visit = look => {
    if (!look) return;
    if (look.swatchId) { if (!swatches[look.swatchId]) defaultUsed.add(look.swatchId); return; }
    legacy.push(look);
    if (sameSettings(look, DEFAULT_SETTINGS)) defaultUsed.add(look.patternId);
  };
  for (const grouping of groupings) {
    for (const layer of allLayers(grouping.layers)) visit(layer.look);
    for (const look of Object.values(grouping.stripLooks)) visit(look);
  }
  const customNames = () => new Set(Object.values(swatches).filter(entry => entry.name).map(entry => entry.name));
  const settle = look => {
    const patternId = look.patternId;
    const builtin = swatches[patternId]?.patternId === patternId ? swatches[patternId] : DEFAULT_SETTINGS;
    if (sameSettings(look, builtin)) return patternId;
    if (!swatches[patternId] && !defaultUsed.has(patternId)) {
      swatches[patternId] = { patternId, ...settingsOf(look) };
      return patternId;
    }
    const same = Object.entries(swatches).find(([key, entry]) => key !== patternId && entry.patternId === patternId && sameSettings(entry, look));
    if (same) return same[0];
    const taken = customNames();
    let n = 2;
    while (taken.has(`${patternId} ${n}`)) n += 1;
    const id = freshSwatchId(swatches);
    swatches[id] = { patternId, name: `${patternId} ${n}`, ...settingsOf(look) };
    return id;
  };
  const settleAll = look => {
    if (look.swatchId) {
      // An id that looks custom but names nothing is a dead link.
      return looksLikeCustomId(look.swatchId) && !swatches[look.swatchId] ? null : { swatchId: look.swatchId };
    }
    return { swatchId: settle(look) };
  };
  const finished = groupings.map(grouping => mapGroupingLooks(grouping, settleAll));
  return { groupings: finished, swatches };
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
  const look = readLook(raw.look);
  // `lookOn: false` keeps the layer's pattern but hands the layer back to its
  // parent, like hiding a layer effect. The key exists only when it is off.
  const mirrorOf = text(raw.mirrorOf) || null;
  // `mirrorFlip: true` plays a mirror from its other end. Only a mirror carries it.
  // `effect: 'mirror'` makes the layer a Mirror group. The key exists only then.
  return { id, name: text(raw.name) || 'Layer', ...(raw.effect === 'mirror' ? { effect: 'mirror' } : {}), mirrorOf, look, ...(look && raw.lookOn === false ? { lookOn: false } : {}), ...(mirrorOf && raw.mirrorFlip === true ? { mirrorFlip: true } : {}), children };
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
    const look = readLook(value);
    if (look) out[stripId] = look;
  }
  return out;
}

// A link made before Mirror groups existed: a layer and the layers that copy it
// sit side by side. They are wrapped in a Mirror group named after the source,
// which takes the source's place; the copies leave their old positions. A link
// whose layers are not all siblings stays as it is and keeps working.
function wrapSiblingLinks(layers, layerIds) {
  const linked = allLayers(layers).filter(layer => layer.mirrorOf);
  const walk = (list, inMirror) => {
    const kids = list.filter(node => !isStrip(node));
    // A source and all of its copies must sit in this one list.
    const groups = new Map();
    if (!inMirror) {
      for (const node of kids) {
        if (node.mirrorOf) continue;
        const all = linked.filter(layer => layer.mirrorOf === node.id);
        const here = kids.filter(other => other.mirrorOf === node.id);
        if (all.length && all.length === here.length) groups.set(node, here);
      }
    }
    const copies = new Set([...groups.values()].flat());
    let changed = false;
    const out = [];
    const rebuilt = node => {
      const children = walk(node.children, isMirrorGroup(node));
      return children === node.children ? node : { ...node, children };
    };
    for (const node of list) {
      if (isStrip(node)) { out.push(node); continue; }
      if (copies.has(node)) { changed = true; continue; }
      if (groups.has(node)) {
        const id = uniqueId('l', layerIds);
        layerIds.add(id);
        const sides = groups.get(node);
        if (playsOwnLook(node)) {
          out.push({ id, name: node.name, effect: 'mirror', mirrorOf: null, look: null, children: [node, ...sides].map(rebuilt) });
        } else {
          // With no pattern of its own the source was the zone that played its strips,
          // under its own id. The group takes that id over, so the card's config is
          // exactly what it was; the source and its copies move to the new one.
          out.push({
            id: node.id, name: node.name, effect: 'mirror', mirrorOf: null, look: null,
            children: [{ ...node, id }, ...sides.map(side => ({ ...side, mirrorOf: id }))].map(rebuilt),
          });
        }
        changed = true;
        continue;
      }
      const next = rebuilt(node);
      if (next !== node) changed = true;
      out.push(next);
    }
    return changed ? out : list;
  };
  return walk(layers, false);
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
      name: text(grouping.name) || (groupings.length ? `Arrangement ${groupings.length + 1}` : 'By GPIO'),
      seeded: grouping.seeded === true,
      layers: cleanMirrors(layersFromGrouping(grouping, ctx)),
      stripLooks: normalizeStripLooks(grouping.stripLooks, live),
    });
  }
  // Once every layer id in the record is known, so the groups made here get ids
  // no layer anywhere uses.
  for (const grouping of groupings) {
    grouping.layers = syncMirrorGroups(wrapSiblingLinks(grouping.layers, layerIds));
  }
  if (!groupings.length) groupings.push({ id: 'g1', name: 'By GPIO', seeded: false, layers: [], stripLooks: {} });
  const activeId = groupings.some(grouping => grouping.id === value?.activeId) ? value.activeId : groupings[0].id;
  const finished = finishLooks(groupings, normalizeSwatches(value?.swatches));
  return { version: GROUPINGS_VERSION, activeId, swatches: finished.swatches, groupings: finished.groupings };
}

export const activeGrouping = state => state.groupings.find(grouping => grouping.id === state.activeId) || state.groupings[0];

// Hands back the very same state when the change left the grouping alone, so
// callers can tell "refused" from "done" by identity.
function withGrouping(state, groupingId, change) {
  const groupings = state.groupings.map(grouping => {
    if (grouping.id !== groupingId) return grouping;
    const next = change(grouping);
    if (next === grouping) return grouping;
    // Mirror groups keep their links in step after every change.
    const layers = syncMirrorGroups(next.layers);
    return layers === next.layers ? next : { ...next, layers };
  });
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
  for (const layer of allLayers(copied)) {
    layer.mirrorOf = layer.mirrorOf ? (idMap.get(layer.mirrorOf) || null) : null;
    if (!layer.mirrorOf) delete layer.mirrorFlip;
  }
  return {
    ...state,
    activeId: id,
    groupings: [...state.groupings, {
      id,
      name: text(name) || `Arrangement ${state.groupings.length + 1}`,
      seeded: source.seeded,
      layers: copied,
      stripLooks: Object.fromEntries(Object.entries(source.stripLooks || {}).map(([stripId, own]) => [stripId, { ...own }])),
    }],
  };
}

// A new arrangement with no layers and no strip looks, ready to be seeded. It
// becomes the open one.
export function addBlankGrouping(state, name = '') {
  const id = uniqueId('g', new Set(state.groupings.map(grouping => grouping.id)));
  return {
    ...state,
    activeId: id,
    groupings: [...state.groupings, {
      id, name: text(name) || `Arrangement ${state.groupings.length + 1}`, seeded: false, layers: [], stripLooks: {},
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
      .map(node => {
        if (isStrip(node)) return node;
        const { mirrorFlip, ...rest } = node;
        const lost = goneIds.has(node.mirrorOf);
        return { ...(lost ? rest : node), mirrorOf: lost ? null : node.mirrorOf, children: prune(node.children) };
      });
    return { ...grouping, layers: prune(grouping.layers) };
  });
}

// Setting a mirror clears the layer's own look, and the other way round.
// `options.flip` says the mirror plays from its other end (a reflection rather
// than a copy); with a source set it sets or clears `mirrorFlip`. Clearing the
// mirror clears the flag too.
export function setLayerMirror(state, groupingId, layerId, sourceId, options = {}) {
  return withGrouping(state, groupingId, grouping => {
    if (!findLayer(grouping, layerId)) return grouping;
    if (sourceId == null) {
      return { ...grouping, layers: updateLayer(grouping.layers, layerId, layer => { const { mirrorFlip, ...rest } = layer; return { ...rest, mirrorOf: null }; }) };
    }
    if (!canMirror(grouping, layerId, sourceId)) return grouping;
    const flip = options?.flip === true;
    return { ...grouping, layers: updateLayer(grouping.layers, layerId, layer => { const { mirrorFlip, ...rest } = layer; return { ...rest, mirrorOf: sourceId, look: null, ...(flip ? { mirrorFlip: true } : {}) }; }) };
  });
}

// The mirror's direction alone. Same state back when nothing changes or the
// layer is not a mirror.
export function setLayerMirrorFlip(state, groupingId, layerId, flip) {
  return withGrouping(state, groupingId, grouping => {
    const layer = findLayer(grouping, layerId);
    if (!layer || !layer.mirrorOf || (layer.mirrorFlip === true) === (flip === true)) return grouping;
    return { ...grouping, layers: updateLayer(grouping.layers, layerId, item => { const { mirrorFlip, ...rest } = item; return flip === true ? { ...rest, mirrorFlip: true } : rest; }) };
  });
}

// Splits one layer's strips into two new sublayers and links the second to
// mirror the first, as one state change. `first` and `second` are strip ids in
// the order they should play; strips not listed stay where they are. The two
// layers take the place of the first strip moved. Same state back (null ids)
// when the layer is missing, is a mirror or sits inside one, or a side has no
// strip in the layer.
export function mirrorLayerHalves(state, groupingId, layerId, { first = [], second = [], names = [], flip = false } = {}) {
  const none = { state, firstId: null, secondId: null };
  const grouping = state.groupings.find(item => item.id === groupingId);
  const layer = grouping && findLayer(grouping, layerId);
  if (!layer) return none;
  if ((pathTo(grouping.layers, layerId) || []).some(item => item.mirrorOf)) return none;
  const inside = new Set(stripIdsIn(layer));
  const seen = new Set();
  const take = ids => (Array.isArray(ids) ? ids : []).filter(id => {
    if (typeof id !== 'string' || !inside.has(id) || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  const firstIds = take(first);
  const secondIds = take(second);
  if (!firstIds.length || !secondIds.length) return none;
  const taken = recordLayerIds(state);
  const firstId = uniqueId('l', taken);
  const secondId = uniqueId('l', new Set([...taken, firstId]));
  const label = (index, fallback) => text(names?.[index]) || fallback;
  const half = (id, name, ids, extra) => ({ id, name, mirrorOf: null, look: null, ...extra, children: ids.map(stripId => ({ stripId })) });
  const pair = [
    half(firstId, label(0, 'Left'), firstIds, {}),
    half(secondId, label(1, 'Right'), secondIds, { mirrorOf: firstId, ...(flip === true ? { mirrorFlip: true } : {}) }),
  ];
  let placed = false;
  const walk = list => {
    const out = [];
    for (const node of list) {
      if (isStrip(node)) {
        if (!seen.has(node.stripId)) { out.push(node); continue; }
        if (!placed) { placed = true; out.push(...pair); }
        continue;
      }
      out.push({ ...node, children: walk(node.children) });
    }
    return out;
  };
  const wrapId = uniqueId('l', new Set([...taken, firstId, secondId]));
  const layers = updateLayer(grouping.layers, layerId, item => {
    const children = walk(item.children);
    // Halves that are all the layer holds make the layer itself the Mirror
    // group; otherwise they get a group of their own, named after the layer.
    if (children.length === 2 && children.every(node => node === pair[0] || node === pair[1])) return { ...item, effect: 'mirror', children };
    return { ...item, children: children.flatMap(node => (node === pair[0] ? [{ id: wrapId, name: item.name, effect: 'mirror', mirrorOf: null, look: null, children: pair }] : node === pair[1] ? [] : [node])) };
  });
  return { state: withGrouping(state, groupingId, item => ({ ...item, layers: cleanMirrors(layers) })), firstId, secondId };
}

// ---- swatches: a pattern's settings live here, once, for everyone who uses it

// One swatch as the UI reads it, or null for a custom id that does not exist.
// A built-in swatch IS a pattern id: its settings are the override when the
// owner changed it, the defaults otherwise.
export function swatchOf(state, swatchId) {
  const id = text(swatchId);
  if (!id) return null;
  const entry = state?.swatches?.[id];
  if (entry && entry.patternId !== id) {
    const settings = settingsOf(entry);
    return { id, patternId: entry.patternId, name: text(entry.name) || entry.patternId, ...settings, custom: true, changed: !sameSettings(settings, DEFAULT_SETTINGS) };
  }
  if (!entry && looksLikeCustomId(id)) return null;
  return { id, patternId: id, name: '', ...settingsOf(entry), custom: false, changed: Boolean(entry) };
}

const customKeys = state => Object.keys(state?.swatches || {}).filter(key => state.swatches[key].patternId !== key)
  .sort((a, b) => (Number(a.slice(1)) - Number(b.slice(1))) || a.localeCompare(b));

export const customSwatches = state => customKeys(state).map(key => swatchOf(state, key));

// Change a swatch's settings (and a custom swatch's name). Every layer and strip
// pointing at it follows, in every grouping, because they hold only its id.
// An override that comes back to the defaults is removed. Nothing to change, or
// an unknown custom id, hands back the same state.
export function updateSwatch(state, swatchId, patch = {}) {
  const current = swatchOf(state, swatchId);
  if (!current) return state;
  const next = { ...settingsOf(current) };
  for (const key of SETTING_KEYS) if (Number.isFinite(patch?.[key])) next[key] = patch[key];
  const swatches = { ...(state.swatches || {}) };
  if (current.custom) {
    const name = text(patch?.name) || current.name;
    if (name === current.name && sameSettings(next, current)) return state;
    swatches[current.id] = { patternId: current.patternId, name, ...next };
  } else {
    if (sameSettings(next, current)) return state;
    if (sameSettings(next, DEFAULT_SETTINGS)) delete swatches[current.id];
    else swatches[current.id] = { patternId: current.id, ...next };
  }
  return { ...state, swatches };
}

// A new custom swatch starting from the source's current settings, so changing
// it never touches the original's users. Default name: "<base> copy", then
// "<base> copy 2", "copy 3" while taken.
export function duplicateSwatch(state, swatchId, name = '') {
  const source = swatchOf(state, swatchId);
  if (!source) return { state, swatchId: null };
  const swatches = { ...(state.swatches || {}) };
  const id = freshSwatchId(swatches);
  let label = text(name);
  if (!label) {
    const taken = new Set(customSwatches(state).map(entry => entry.name));
    const base = source.custom ? source.name : source.patternId;
    label = `${base} copy`;
    for (let n = 2; taken.has(label); n += 1) label = `${base} copy ${n}`;
  }
  swatches[id] = { patternId: source.patternId, name: label, ...settingsOf(source) };
  return { state: { ...state, swatches }, swatchId: id };
}

// How many layers and strips use a swatch, counted across every grouping.
export function swatchUsage(state, swatchId) {
  let layers = 0;
  let strips = 0;
  for (const grouping of state?.groupings || []) {
    layers += allLayers(grouping.layers).filter(layer => layer.look?.swatchId === swatchId).length;
    strips += Object.values(grouping.stripLooks || {}).filter(look => look?.swatchId === swatchId).length;
  }
  return { layers, strips };
}

// Remove a custom swatch: whoever used it falls back to its pattern's built-in
// swatch. For a built-in, removing its override resets it to the defaults.
export function removeSwatch(state, swatchId) {
  const current = swatchOf(state, swatchId);
  if (!current) return state;
  const { [current.id]: _gone, ...swatches } = state.swatches || {};
  if (!current.custom) return state.swatches?.[current.id] ? { ...state, swatches } : state;
  const repoint = look => (look?.swatchId === current.id ? { swatchId: current.patternId } : look);
  return { ...state, swatches, groupings: state.groupings.map(grouping => mapGroupingLooks(grouping, repoint)) };
}

// A look as a layer or strip stores it. Accepts null, a swatch id, `{ swatchId }`
// or the old `{ patternId, speed?, brightness?, hueShift? }`; with the old shape
// any setting that differs is applied to that swatch, so the old sliders become
// global edits. Returns { state, look } (look null to clear), or null when the
// input names no swatch.
function coerceLook(state, look) {
  if (look == null) return { state, look: null };
  let id = '';
  let patch = null;
  if (typeof look === 'string') id = text(look);
  else if (typeof look === 'object') {
    if (text(look.swatchId)) id = text(look.swatchId);
    else if (text(look.patternId)) {
      id = text(look.patternId);
      patch = Object.fromEntries(SETTING_KEYS.filter(key => Number.isFinite(look[key])).map(key => [key, look[key]]));
    }
  }
  if (!swatchOf(state, id)) return null;
  return { state: patch ? updateSwatch(state, id, patch) : state, look: { swatchId: id } };
}

// The swatch a stored look points at, with its current settings: the full look
// the preview and the card compile read. Null when it names nothing.
export function resolveLook(state, look) {
  const id = typeof look === 'string' ? text(look) : text(look?.swatchId);
  const swatch = id ? swatchOf(state, id) : null;
  if (!swatch) return null;
  return { swatchId: swatch.id, patternId: swatch.patternId, speed: swatch.speed, brightness: swatch.brightness, hueShift: swatch.hueShift };
}

// A copy of a grouping in which every layer look and strip look is resolved.
export function resolveGrouping(state, grouping) {
  if (!grouping) return grouping;
  return mapGroupingLooks(grouping, look => resolveLook(state, look));
}

export const resolvedActiveGrouping = state => resolveGrouping(state, activeGrouping(state));

// A Mirror group and its copies take no pattern of their own: it goes to the
// source, the first layer inside the group.
function lookTargetId(grouping, layerId) {
  let id = layerId;
  for (let hop = 0; hop < 8; hop += 1) {
    const layer = findLayer(grouping, id);
    if (!layer) return id;
    const first = isMirrorGroup(layer) ? layerKids(layer)[0] : null;
    if (first) { id = first.id; continue; }
    const parent = parentOf(grouping, id);
    const lead = parent && isMirrorGroup(parent) ? layerKids(parent)[0] : null;
    if (lead && lead.id !== id) { id = lead.id; continue; }
    return id;
  }
  return id;
}

export function setLayerLook(state, groupingId, targetId, look) {
  const coerced = coerceLook(state, look);
  const grouping = state.groupings.find(item => item.id === groupingId);
  if (!coerced || !grouping || !findLayer(grouping, targetId)) return state;
  const layerId = lookTargetId(grouping, targetId);
  const clean = coerced.look;
  return withGrouping(coerced.state, groupingId, item => ({
    ...item,
    layers: updateLayer(item.layers, layerId, layer => {
      if (!clean) return { ...layer, look: clean };
      const { mirrorFlip, ...rest } = layer;
      return { ...rest, look: clean, mirrorOf: null };
    }),
  }));
}

// A strip's own pattern, set or cleared (look null). It works for a strip in a
// layer and for one in no layer. An invalid look hands back the same state.
export function setStripLook(state, groupingId, stripId, look) {
  if (typeof stripId !== 'string' || !stripId) return state;
  const coerced = coerceLook(state, look);
  if (!coerced || !hasGrouping(state, groupingId)) return state;
  const clean = coerced.look;
  return withGrouping(coerced.state, groupingId, grouping => {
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

// A look the preview and compile can read: it needs `patternId` and the three
// settings. A resolved look has them all; one that only names its swatch is read
// as that pattern with default settings (the swatch id of a built-in IS the
// pattern id). Callers should pass `resolveGrouping` output; this only keeps an
// unresolved one from breaking a player.
export function lookWithPattern(look) {
  if (!look) return null;
  if (look.patternId) return look;
  if (!look.swatchId) return null;
  return { ...look, patternId: look.swatchId, ...settingsOf(look) };
}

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
export function duplicateLayer(state, groupingId, layerId, { mirror = false, flip = false } = {}) {
  const grouping = state.groupings.find(item => item.id === groupingId);
  const source = grouping && findLayer(grouping, layerId);
  if (!source) return { state, layerId: null };
  const taken = new Set(state.groupings.flatMap(item => allLayers(item.layers).map(layer => layer.id)));
  const copy = (layer, top) => {
    const id = uniqueId('l', taken);
    taken.add(id);
    const { lookOn, mirrorFlip, ...rest } = layer;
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
  if (mirror) next = setLayerMirror(next, groupingId, made.id, layerId, { flip });
  return { state: next, layerId: made.id };
}

// ---- moving

const sameShape = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Strips never sit directly inside a Mirror group; each lives in a side layer.
function stripsIntoMirror(grouping, refs, parentId) {
  if (parentId == null || !isMirrorGroup(findLayer(grouping, parentId))) return false;
  return (Array.isArray(refs) ? refs : []).some(ref => parseRef(ref)?.type === 'strip');
}

export function canMoveNodes(grouping, refs, { parentId = null, beforeRef = null } = {}) {
  if (stripsIntoMirror(grouping, refs, parentId)) return false;
  const next = relocate(grouping, refs, { parentId, beforeRef }, nodes => nodes);
  return next != null && !sameShape(next, grouping.layers);
}

// Strips moved to the root leave the tree (the root holds layers only), so
// they become unsorted.
export function moveNodes(state, groupingId, refs, { parentId = null, beforeRef = null } = {}) {
  const grouping = state.groupings.find(item => item.id === groupingId);
  if (!grouping || stripsIntoMirror(grouping, refs, parentId)) return state;
  const next = relocate(grouping, refs, { parentId, beforeRef }, nodes => nodes);
  if (!next || sameShape(next, grouping.layers)) return state;
  // A layer that leaves its Mirror group stops copying: the group gave it its
  // link (as a side, or as a layer of a side that pairs). Inside a group the
  // sync sets the link again.
  const groupLinked = new Set();
  for (const ref of Array.isArray(refs) ? refs : []) {
    const parsed = parseRef(ref);
    if (!parsed || parsed.type !== 'layer') continue;
    const path = pathTo(grouping.layers, parsed.id) || [];
    const layer = path[path.length - 1];
    if (layer?.mirrorOf && (isMirrorGroup(path[path.length - 2]) || isMirrorGroup(path[path.length - 3]))) groupLinked.add(layer.id);
  }
  let layers = next;
  for (const id of groupLinked) layers = updateLayer(layers, id, layer => { const { mirrorFlip, ...rest } = layer; return { ...rest, mirrorOf: null }; });
  return withGrouping(state, groupingId, item => ({ ...item, layers: cleanMirrors(layers) }));
}

// Takes rows out of their layer, one level up, set down right after that layer.
// A strip released from a top layer leaves the tree and becomes unsorted. Rows
// with no layer around them stay where they are. Callers pass rows without any
// ancestor that is also in the list.
export function releaseNodes(state, groupingId, refs) {
  const grouping = state.groupings.find(item => item.id === groupingId);
  if (!grouping) return state;
  const groups = new Map(); // owner layer id -> its rows being released
  for (const ref of Array.isArray(refs) ? refs : []) {
    const parsed = parseRef(ref);
    if (!parsed) continue;
    const owner = parsed.type === 'layer'
      ? parentOf(grouping, parsed.id)
      : allLayers(grouping.layers).find(layer => layer.children.some(node => isStrip(node) && node.stripId === parsed.id));
    if (owner) groups.set(owner.id, [...(groups.get(owner.id) || []), ref]);
  }
  let next = state;
  for (const [ownerId, group] of groups) {
    const current = next.groupings.find(item => item.id === groupingId);
    if (!current || !findLayer(current, ownerId)) continue;
    const grand = parentOf(current, ownerId);
    const siblings = grand ? grand.children : current.layers;
    const at = siblings.findIndex(node => !isStrip(node) && node.id === ownerId);
    const after = siblings.slice(at + 1).find(node => !group.includes(nodeRef(node)));
    next = moveNodes(next, groupingId, group, { parentId: grand ? grand.id : null, beforeRef: after ? nodeRef(after) : null });
  }
  return next;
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
      if (source) { mirrors.push({ layer, stripIds: stripIdsIn(layer), source, sourceStripIds: stripIdsIn(source), flip: layer.mirrorFlip === true }); return; }
    } else {
      for (const node of layer.children) {
        if (isStrip(node) && ownLook(node.stripId)) strips.push({ stripId: node.stripId, look: { ...lookWithPattern(ownLook(node.stripId)) }, placed: true });
      }
    }
    if (isRoot || playsOwnLook(layer)) players.push({ layer, stripIds: playerLine(layer) });
    for (const node of layer.children) if (!isStrip(node)) walk(node, false);
  };
  for (const layer of grouping?.layers || []) walk(layer, true);
  const inLayers = placedStripIds(grouping?.layers || []);
  for (const stripId of Object.keys(stripLooks)) {
    if (!inLayers.has(stripId)) strips.push({ stripId, look: { ...lookWithPattern(stripLooks[stripId]) }, placed: false });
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
    return { layerId: layer.id, name: layer.name, look: playsOwnLook(layer) ? { ...lookWithPattern(layer.look) } : null, runs, length: total(runs) };
  }).filter(player => player.length > 0);
  const mirrors = lines.mirrors.map(({ layer, stripIds, source, sourceStripIds, flip }) => {
    const runs = runsOf(stripIds);
    const sourceRuns = runsOf(sourceStripIds);
    return { layerId: layer.id, name: layer.name, ofLayerId: source.id, runs, length: total(runs), sourceRuns, sourceLength: total(sourceRuns), flip };
  }).filter(mirror => mirror.length > 0 && mirror.sourceLength > 0);
  const stripPlayers = lines.strips.filter(entry => byId.has(entry.stripId))
    .map(({ stripId, look }) => ({ stripId, look: { ...look }, count: Math.max(0, Number(byId.get(stripId).pixelCount) || 0) }))
    .filter(entry => entry.count > 0);
  return { groupingId: grouping.id, players, mirrors, stripPlayers, unsorted: unsortedStripIds(grouping, strips) };
}

// ---- saving in the project

// A record that carries no choice: one grouping, no layers, no strip looks, no swatch settings. Its
// name and `seeded` flag do not count. Such a record is never stored in the
// project, so a project that never used layers saves exactly as it did before.
export function groupingsAreEmpty(state) {
  if (Object.keys(state?.swatches || {}).length) return false;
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
