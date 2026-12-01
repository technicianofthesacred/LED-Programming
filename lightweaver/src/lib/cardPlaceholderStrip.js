// A project rebuilt from a card knows only the wiring, so its strips are
// placeholders: straight horizontal lines stacked 70 px apart from y = 100
// (see projectSkeletonFromCardStatus). These helpers tell such a strip from one
// that sits on the artwork, look up an artwork line by id, and move a strip onto
// a line without touching its wiring.

const PLACEHOLDER_PATH = /^\s*M\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+L\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s*$/;

export function isCardPlaceholderStrip(strip) {
  if (!strip || typeof strip.pathData !== 'string') return false;
  if (strip.sourceLayerId || strip.sourcePathId || strip.calibratedFromArtwork) return false;
  const match = PLACEHOLDER_PATH.exec(strip.pathData);
  if (!match) return false;
  const y = Number(match[2]);
  if (Number(match[4]) !== y) return false;
  return y >= 100 && (y - 100) % 70 === 0;
}

export function unplacedStripIds(strips) {
  return (strips || []).filter(isCardPlaceholderStrip).map(strip => strip.id);
}

// The path entry (what pathSel holds) for one artwork line, from the layers.
// Mirrors the canvas: a layer with sub paths names each "<layer> · <path>".
export function pathEntryForId(layers, pathId) {
  for (const layer of layers || []) {
    if (!layer?.pathData) continue;
    if (layer.subPaths?.length) {
      const sub = layer.subPaths.find(item => item.pathId === pathId);
      if (sub) {
        return {
          layerId: layer.layerId, pathId: sub.pathId, pathData: sub.pathData,
          name: `${layer.name} · ${sub.name}`, svgLength: sub.svgLength,
        };
      }
    } else if (layer.layerId === pathId) {
      return { layerId: layer.layerId, pathId: layer.layerId, pathData: layer.pathData, name: layer.name, svgLength: layer.svgLength };
    }
  }
  return null;
}

// True when the project has at least one artwork line to place a strip on.
export function hasArtworkPaths(layers) {
  return (layers || []).some(layer => layer?.pathData && (layer.subPaths?.length ? layer.subPaths.some(sub => sub.pathData) : true));
}

// The strip moved onto the line. Identity, wiring-facing counts, name, direction
// and look fields are kept; only the geometry and its artwork source change.
export function stripOnPath(strip, path, pixels, closed = false) {
  return {
    ...strip,
    pathData: path.pathData,
    svgLength: path.svgLength,
    pixels,
    closed,
    x: 0,
    y: 0,
    sourceLayerId: path.layerId ?? null,
    sourcePathId: path.pathId ?? null,
    calibratedFromArtwork: true,
    // Placed by hand, or re-placed: no longer a guess to check.
    traceCheck: false,
  };
}

// Every artwork line as a path entry, in layer order.
export function allPathEntries(layers) {
  const entries = [];
  for (const layer of layers || []) {
    if (!layer?.pathData) continue;
    const ids = layer.subPaths?.length ? layer.subPaths.map(sub => sub.pathId) : [layer.layerId];
    for (const id of ids) {
      const entry = pathEntryForId(layers, id);
      if (entry && entry.svgLength > 0) entries.push(entry);
    }
  }
  return entries;
}

// Pair strips that came from the card with artwork lines, by size: the strip
// with the most LEDs goes to the longest free line, and so on down. A pair is
// kept only when its LED spacing is close to the middle spacing of all pairs
// (within `tolerance`, 0.25 = a quarter either way); the rest stay unplaced for
// the owner to drag. A kept pair is marked `check` when another strip has the
// same LED count, because size alone cannot say which line is which.
// Lines already carrying a strip are not offered. Nothing here touches wiring.
export function traceStripsToLines(strips, lines, { tolerance = 0.25 } = {}) {
  const waiting = (strips || []).filter(isCardPlaceholderStrip).filter(strip => strip.pixelCount > 0);
  // A line is taken when a placed strip names it, runs along the same path, or
  // was made from the whole layer the line belongs to.
  const placed = (strips || []).filter(strip => strip && !isCardPlaceholderStrip(strip));
  const takenIds = new Set(placed.map(strip => strip.sourcePathId).filter(Boolean));
  const takenLayers = new Set(placed.filter(strip => strip.sourceLayerId && !strip.sourcePathId).map(strip => strip.sourceLayerId));
  const takenPaths = new Set(placed.map(strip => strip.pathData).filter(Boolean));
  const free = (lines || []).filter(line => line.svgLength > 0
    && !takenIds.has(line.pathId) && !takenLayers.has(line.layerId) && !takenLayers.has(line.pathId) && !takenPaths.has(line.pathData));
  const bySize = [...waiting].sort((a, b) => b.pixelCount - a.pixelCount);
  const byLength = [...free].sort((a, b) => b.svgLength - a.svgLength);
  const paired = bySize.slice(0, byLength.length).map((strip, index) => ({ strip, path: byLength[index], spacing: byLength[index].svgLength / strip.pixelCount }));
  if (!paired.length) return { pairs: [], left: waiting.map(strip => strip.id) };
  const sorted = paired.map(pair => pair.spacing).sort((a, b) => a - b);
  const middle = sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  const counts = new Map();
  for (const strip of waiting) counts.set(strip.pixelCount, (counts.get(strip.pixelCount) || 0) + 1);
  const pairs = paired
    .filter(pair => Math.abs(pair.spacing - middle) <= middle * tolerance)
    .map(pair => ({ stripId: pair.strip.id, path: pair.path, check: counts.get(pair.strip.pixelCount) > 1 }));
  const traced = new Set(pairs.map(pair => pair.stripId));
  return { pairs, left: waiting.filter(strip => !traced.has(strip.id)).map(strip => strip.id) };
}
