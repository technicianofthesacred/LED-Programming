import { isCardPlaceholderStrip, wireGroupsFromWiring } from './cardPlaceholderStrip.js';

// A strip the guide still has to deal with: not on the artwork at all, or put
// there by the size trace, which is only a guess until the owner has seen it.
export function needsPlacing(strip) {
  return isCardPlaceholderStrip(strip) || strip?.traceCheck === true;
}

// Guided placement: the owner places strips that came from the card one by one.
// These are the pure parts: which strips, in what order, and how several lines
// are joined into one path. The screen keeps the running state.

// Strip ids still not on the artwork, in wire order (pin by pin, along each
// wire). Any such strip the wiring does not name goes at the end, in list order.
export function guideQueue(strips, wiring) {
  const unplaced = new Set((strips || []).filter(needsPlacing).map(strip => strip.id));
  const queue = [];
  for (const group of wireGroupsFromWiring(wiring)) {
    for (const id of group.stripIds) {
      if (unplaced.has(id) && !queue.includes(id)) queue.push(id);
    }
  }
  for (const strip of strips || []) {
    if (unplaced.has(strip.id) && !queue.includes(strip.id)) queue.push(strip.id);
  }
  return queue;
}

// The next id after `afterId` in the queue that is still unplaced, or null.
// An `afterId` that is not in the queue starts from the front.
export function nextInQueue(queue, strips, afterId) {
  const unplaced = new Set((strips || []).filter(needsPlacing).map(strip => strip.id));
  const list = queue || [];
  for (let index = list.indexOf(afterId) + 1; index < list.length; index += 1) {
    if (unplaced.has(list[index])) return list[index];
  }
  return null;
}

// The id before `afterId` in the queue, or null on the first (or an unknown) one.
export function previousInQueue(queue, afterId) {
  const index = (queue || []).indexOf(afterId);
  return index > 0 ? queue[index - 1] : null;
}

// Several artwork lines as one path entry, in the order they were picked.
export function joinedPathEntry(entries) {
  const list = (entries || []).filter(entry => entry?.pathData);
  if (!list.length) return null;
  return {
    layerId: list[0].layerId ?? null,
    pathId: null,
    pathData: list.map(entry => entry.pathData).join(' '),
    svgLength: list.reduce((sum, entry) => sum + (Number(entry.svgLength) || 0), 0),
    name: `${list.length} lines`,
  };
}
