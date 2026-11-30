// Plays a grouping in the Studio preview. The preview already renders a list of
// "segments" (one per section), each a line of physical pixels. A PLAYER layer
// becomes one segment whose line runs through its strips in listed order, so
// the pattern flows from one strip into the next. A MIRROR layer renders no
// segment of its own: its pixels are "echoes" that borrow the colour of the
// pixel they mirror, in whichever segment draws that pixel. A strip with its
// own look gets its own `strip:<id>` segment, in a layer or not. Other strips
// in no layer keep the segment they had. Pass a RESOLVED grouping
// (`resolveGrouping`): a look is read as its swatch's pattern and settings.
import { groupingLines, lookWithPattern, mirrorSource, playsOwnLook } from './groupings.js';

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

const pixelKey = pixel => `${pixel.stripId}:${pixel.sourceLed}`;

// A look laid over a segment: the same way for a layer and for a single strip.
function giveLook(segment, template, look, { paletteForPattern, resolvePatternId }) {
  // The card's pattern ids are not always the preview engine's; ask which to draw.
  segment.patternId = (typeof resolvePatternId === 'function' && resolvePatternId(look.patternId)) || look.patternId;
  segment.sourcePatternId = look.patternId;
  segment.speed = look.speed;
  segment.brightness = look.brightness;
  // The swatch id says where the settings came from; the preview needs only the values.
  const { swatchId: _swatch, ...values } = look;
  segment.visualLook = { ...template.visualLook, ...values };
  const palette = typeof paletteForPattern === 'function' ? paletteForPattern(look.patternId) : null;
  if (palette) segment.palette = palette;
}

export function applyGroupingToPreviewSegments(segments, grouping, { paletteForPattern = null, resolvePatternId = null } = {}) {
  const { players, mirrors, strips: ownStrips } = groupingLines(grouping || { layers: [] });
  const placed = new Set();
  for (const layer of grouping?.layers || []) collectStrips(layer, placed);
  if (!placed.size && !ownStrips.length) return segments;
  // Strips with their own look leave their segment even when they sit in no layer.
  for (const { stripId } of ownStrips) placed.add(stripId);

  const lineByStrip = new Map();
  const segmentByStrip = new Map();
  const kept = [];
  for (const segment of segments) {
    const line = playLine(segment);
    for (const pixel of line) {
      if (!placed.has(pixel.stripId)) continue;
      if (!lineByStrip.has(pixel.stripId)) { lineByStrip.set(pixel.stripId, []); segmentByStrip.set(pixel.stripId, segment); }
      lineByStrip.get(pixel.stripId).push(pixel);
    }
    const rest = line.filter(pixel => !placed.has(pixel.stripId));
    if (rest.length === line.length) kept.push(segment);
    else if (rest.length) kept.push({ ...segment, pixels: rest.map((pixel, index) => ({ ...pixel, index })), playbackOrder: undefined });
  }

  const lineOf = stripIds => stripIds.flatMap(stripId => lineByStrip.get(stripId) || []);
  const rendered = new Map(); // pixel -> the output segment drawing it, and which led of it
  const echoes = new Map(); // output segment -> echo entries
  const playerSegments = players.flatMap(({ layer, stripIds }) => {
    const line = lineOf(stripIds);
    const template = stripIds.map(stripId => segmentByStrip.get(stripId)).find(Boolean);
    if (!line.length || !template) return [];
    const look = playsOwnLook(layer) ? lookWithPattern(layer.look) : null;
    const segment = {
      ...template,
      id: `layer:${layer.id}`,
      label: layer.name,
      layerId: layer.id,
      run: { before: 0, length: line.length },
      pixels: line.map((pixel, index) => ({ ...pixel, index })),
      playbackOrder: undefined,
      echo: undefined,
    };
    if (look) giveLook(segment, template, look, { paletteForPattern, resolvePatternId });
    line.forEach((pixel, ledIndex) => rendered.set(pixelKey(pixel), { segment, ledIndex }));
    return [segment];
  });
  const stripSegments = ownStrips.flatMap(({ stripId, look }) => {
    const line = lineByStrip.get(stripId) || [];
    const template = segmentByStrip.get(stripId);
    if (!line.length || !template) return [];
    const segment = {
      ...template,
      id: `strip:${stripId}`,
      label: template.label,
      run: { before: 0, length: line.length },
      pixels: line.map((pixel, index) => ({ ...pixel, index })),
      playbackOrder: undefined,
      echo: undefined,
    };
    giveLook(segment, template, look, { paletteForPattern, resolvePatternId });
    line.forEach((pixel, ledIndex) => rendered.set(pixelKey(pixel), { segment, ledIndex }));
    return [segment];
  });

  for (const { stripIds, sourceStripIds, flip } of mirrors) {
    const copy = lineOf(stripIds);
    const source = lineOf(sourceStripIds);
    copy.forEach((pixel, position) => {
      // A flipped mirror plays from its other end: a reflection, not a copy.
      const from = source[mirrorSource(flip ? copy.length - 1 - position : position, copy.length, source.length)];
      const hit = from && rendered.get(pixelKey(from));
      if (!hit) return;
      if (!echoes.has(hit.segment)) echoes.set(hit.segment, []);
      echoes.get(hit.segment).push({ stripId: pixel.stripId, sourceLed: pixel.sourceLed, ledIndex: hit.ledIndex });
    });
  }
  for (const [segment, echo] of echoes) segment.echo = echo;
  return [...kept, ...playerSegments, ...stripSegments];
}

function collectStrips(layer, into) {
  for (const node of layer.children) {
    if (typeof node.stripId === 'string') into.add(node.stripId);
    else collectStrips(node, into);
  }
}
