// Plays a grouping in the Studio preview. The preview already renders a list of
// "segments" (one per section), each a line of physical pixels. A folder
// becomes one segment whose line runs through its strips in folder order, so
// the pattern flows from one strip into the next. Strips in no folder keep the
// segment they had.
import { folderMirrors, mirrorSource } from './groupings.js';

// A segment's pixels in the order the pattern reaches them. `playbackOrder`
// says "pixel i shows engine position order[i]"; undo that into a plain line.
function playLine(segment) {
  const pixels = segment.pixels || [];
  const order = segment.playbackOrder;
  if (!Array.isArray(order) || order.length !== pixels.length) return pixels;
  const line = Array(pixels.length);
  order.forEach((position, index) => { line[position] = pixels[index]; });
  return line.every(Boolean) ? line : pixels;
}

export function applyGroupingToPreviewSegments(segments, grouping) {
  const folders = (grouping?.folders || []).filter(folder => folder.stripIds.length);
  if (!folders.length) return segments;
  const foldered = new Set(folders.flatMap(folder => folder.stripIds));
  const lineByStrip = new Map();
  const segmentByStrip = new Map();
  const kept = [];
  for (const segment of segments) {
    const line = playLine(segment);
    for (const pixel of line) {
      if (!foldered.has(pixel.stripId)) continue;
      if (!lineByStrip.has(pixel.stripId)) { lineByStrip.set(pixel.stripId, []); segmentByStrip.set(pixel.stripId, segment); }
      lineByStrip.get(pixel.stripId).push(pixel);
    }
    const rest = line.filter(pixel => !foldered.has(pixel.stripId));
    if (rest.length === line.length) kept.push(segment);
    else if (rest.length) kept.push({ ...segment, pixels: rest.map((pixel, index) => ({ ...pixel, index })), playbackOrder: undefined });
  }
  const folderSegments = folders.flatMap(folder => {
    const lineOf = stripIds => stripIds.flatMap(stripId => lineByStrip.get(stripId) || []);
    const mirrors = folderMirrors(folder);
    const rendered = lineOf(mirrors ? folder.stripIds.slice(0, folder.mirrorAt) : folder.stripIds);
    // Below the divider: the line that shows what the line above shows.
    const copy = mirrors ? lineOf(folder.stripIds.slice(folder.mirrorAt)) : [];
    const template = folder.stripIds.map(stripId => segmentByStrip.get(stripId)).find(Boolean);
    if (!rendered.length || !template) return [];
    return [{
      ...template,
      id: `folder:${folder.id}`,
      label: folder.name,
      folderId: folder.id,
      run: { before: 0, length: rendered.length },
      pixels: rendered.map((pixel, index) => ({ ...pixel, index })),
      playbackOrder: undefined,
      echo: copy.length ? copy.map((pixel, position) => ({
        stripId: pixel.stripId,
        sourceLed: pixel.sourceLed,
        ledIndex: mirrorSource(position, copy.length, rendered.length),
      })) : undefined,
    }];
  });
  return [...kept, ...folderSegments];
}
