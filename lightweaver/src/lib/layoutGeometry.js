// Pure geometry / data-shaping helpers for the Layout screen — no React, no
// component state. Extracted verbatim from LayoutScreen.jsx (Phase 2 step 1
// of docs/layout-redesign-plan.md); behavior is unchanged, only the module
// boundary moved.
import { samplePath as libSamplePath } from './mapper.js';
import { reverseKaleidoscope } from './kaleidoscope.js';
import { LED_COUNT_MAX } from './controlScale.js';
import { applyMatrixToPathData, IDENTITY_MATRIX } from './svgFlatten.js';

export function reverseStripPath(strip) {
  // Older projects can have end-first drawing coordinates without a card
  // playback flip. Track the user's new Flip path action independently.
  const { pathPlaybackFlipped, ...rest } = strip;
  return {
    ...rest,
    reversed: !strip.reversed,
    pixels: (strip.pixels || []).slice().reverse(),
    ...(!pathPlaybackFlipped ? { pathPlaybackFlipped: true } : {}),
    ...(strip.kaleidoscope ? { kaleidoscope: reverseKaleidoscope(strip.kaleidoscope, strip.pixelCount) } : {}),
    ...(Number.isInteger(strip.reflectionPointDraft)
      ? { reflectionPointDraft: strip.pixelCount - 1 - strip.reflectionPointDraft } : {}),
  };
}

// ── Strip identity helpers ─────────────────────────────────────────────────

// A strip owns its own `strip-<n>` id namespace, distinct from the artwork
// layer/path it was sampled from (recorded on `sourceLayerId`/`sourcePathId`).
// Legacy strips reused their source layer/path id as their own id, and several
// call sites relied on that coincidence to answer "which artwork does this strip
// come from?". `stripSourceKey` recovers that answer for both eras: the source
// path id (sub-path strips), else the source layer id (whole-layer strips), else
// the strip id itself (freehand/merged strips that have no artwork source) — so
// every coincidence-era comparison keeps identical behaviour.
export const stripSourceKey = strip => strip?.sourcePathId ?? strip?.sourceLayerId ?? strip?.id;

// Allocate the next collision-free `strip-<n>` id by scanning existing strips for
// the highest number in use. (The layout reducer carries `nextStripSeq` for a
// persistence-safe monotonic sequence; this scan is enough while layout state is
// still scattered useState.)
export function nextStripId(strips = []) {
  let max = 0;
  for (const strip of strips) {
    const match = /^strip-(\d+)$/.exec(strip?.id || '');
    if (match) max = Math.max(max, Number(match[1]));
  }
  return `strip-${max + 1}`;
}

// ── Pure utility functions ─────────────────────────────────────────────────

export function shapeToD(el) {
  const tag = el.tagName.replace(/^[^:]+:/, '').toLowerCase();
  const n = a => parseFloat(el.getAttribute(a) || 0);
  switch (tag) {
    case 'path': return el.getAttribute('d') || '';
    case 'rect': {
      const x = n('x'), y = n('y'), w = n('width'), h = n('height');
      if (!w || !h) return '';
      let rx = parseFloat(el.getAttribute('rx') ?? el.getAttribute('ry') ?? 0);
      let ry = parseFloat(el.getAttribute('ry') ?? el.getAttribute('rx') ?? 0);
      rx = Math.min(Math.abs(rx), w / 2); ry = Math.min(Math.abs(ry), h / 2);
      if (rx || ry) {
        return `M ${x+rx},${y} H ${x+w-rx} A ${rx},${ry} 0 0 1 ${x+w},${y+ry}`
             + ` V ${y+h-ry} A ${rx},${ry} 0 0 1 ${x+w-rx},${y+h}`
             + ` H ${x+rx} A ${rx},${ry} 0 0 1 ${x},${y+h-ry}`
             + ` V ${y+ry} A ${rx},${ry} 0 0 1 ${x+rx},${y} Z`;
      }
      return `M ${x},${y} H ${x+w} V ${y+h} H ${x} Z`;
    }
    case 'circle': {
      const cx = n('cx'), cy = n('cy'), r = n('r');
      if (!r) return '';
      return `M ${cx-r},${cy} A ${r},${r} 0 1 0 ${cx+r},${cy} A ${r},${r} 0 1 0 ${cx-r},${cy} Z`;
    }
    case 'ellipse': {
      const cx = n('cx'), cy = n('cy'), rx = n('rx'), ry = n('ry');
      if (!rx || !ry) return '';
      return `M ${cx-rx},${cy} A ${rx},${ry} 0 1 0 ${cx+rx},${cy} A ${rx},${ry} 0 1 0 ${cx-rx},${cy} Z`;
    }
    case 'line': return `M ${n('x1')},${n('y1')} L ${n('x2')},${n('y2')}`;
    case 'polyline':
    case 'polygon': {
      const pts = (el.getAttribute('points') || '').trim().split(/[\s,]+/).map(Number)
        .filter((v, i, a) => !isNaN(v) && i < a.length - (a.length % 2 ? 1 : 0));
      if (pts.length < 4) return '';
      let d = `M ${pts[0]},${pts[1]}`;
      for (let i = 2; i < pts.length; i += 2) d += ` L ${pts[i]},${pts[i+1]}`;
      if (tag === 'polygon') d += ' Z';
      return d;
    }
    default: return '';
  }
}

export function splitCompoundPath(d) {
  const parts = d.match(/[Mm][^Mm]*/g);
  if (!parts || parts.length <= 1) return [d];
  return parts.map(p => p.trim()).filter(Boolean);
}

export function measurePathLen(d) {
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', d);
  return p.getTotalLength ? p.getTotalLength() : 0;
}

export function offsetPixels(pixels = [], dx = 0, dy = 0) {
  if (!dx && !dy) return pixels;
  return pixels.map(px => ({ ...px, x: px.x + dx, y: px.y + dy }));
}

export function offsetSamplePoints(points = [], dx = 0, dy = 0) {
  if (!dx && !dy) return points;
  return points.map(pt => ({ ...pt, x: pt.x + dx, y: pt.y + dy }));
}

export function offsetArrow(arrow, dx = 0, dy = 0) {
  if (!arrow || (!dx && !dy)) return arrow;
  const move = pt => ({ ...pt, x: pt.x + dx, y: pt.y + dy });
  return { tip: move(arrow.tip), left: move(arrow.left), right: move(arrow.right), start: move(arrow.start), end: move(arrow.end) };
}

export function pointsAttr(points = []) {
  return points.map(point => `${point.x},${point.y}`).join(' ');
}

export function escapeAttr(value = '') {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function layerArtworkMarkup(layer, gpioColors) {
  const children = (layer.subPaths?.length ? layer.subPaths : [{
    pathId: layer.layerId,
    name: layer.name,
    pathData: layer.pathData,
  }])
    .filter(item => item.pathData)
    .map(item => (
      `<path id="${escapeAttr(item.pathId)}"` +
      ` data-artwork-path-id="${escapeAttr(item.pathId)}"` +
      ` d="${escapeAttr(item.pathData)}"` +
      ` fill="none" stroke="${escapeAttr(gpioColors?.pathColors.get(item.pathId) || gpioColors?.layerColors.get(layer.layerId) || layer._color || 'currentColor')}"` +
      ' stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>'
    ))
    .join('');

  return `<g id="${escapeAttr(layer.layerId)}" data-name="${escapeAttr(layer.name || layer.layerId)}">${children}</g>`;
}

export function actionablePolylinePoints(points = []) {
  if (points.length < 2) return points;
  const xs = points.map(point => point.x);
  const ys = points.map(point => point.y);
  const hasWidth = Math.max(...xs) - Math.min(...xs) > 0.01;
  const hasHeight = Math.max(...ys) - Math.min(...ys) > 0.01;
  if (hasWidth && hasHeight) return points;
  const next = points.map(point => ({ ...point }));
  const last = next[next.length - 1];
  if (!hasWidth) last.x += 0.05;
  if (!hasHeight) last.y += 0.05;
  return next;
}

export function translateStripFromStart(strip, dx, dy) {
  const nextX = (strip.x || 0) + dx;
  const nextY = (strip.y || 0) + dy;
  return {
    ...strip,
    x: nextX,
    y: nextY,
    pixels: sampleStripPixels(strip.pathData, strip.pixelCount, strip.reversed, nextX, nextY),
  };
}

export function sampleStripPixels(pathData, pixelCount, reversed = false, x = 0, y = 0) {
  const pathEl = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  pathEl.setAttribute('d', pathData);
  let pixels = libSamplePath(pathEl, pixelCount);
  if (reversed) pixels = pixels.slice().reverse();
  return offsetPixels(pixels, x || 0, y || 0);
}

export function svgPathLength(pathData) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  el.setAttribute('d', pathData || '');
  return el.getTotalLength ? el.getTotalLength() : 0;
}

// Recompute every strip's LED count from (pxPerMm, density) using the
// canonical formula count = (svgLength / pxPerMm) * density / 1000.
//
// Strips whose id is truthy in `overrides` carry a manual, user-set LED count
// (the per-strip count controls in Size/Draw mode). Those keep their count +
// sampled pixels untouched — density / scale / calibrate rescales only refresh
// their measured `svgLength`. Everything else rescales as before.
//
// `stripDensities` (id → LEDs/m) records the density of the physical reel each
// strip was cut from; a strip with its own entry counts from that instead of
// the global `density`, so changing the global default never restyles it.
export function recountStrips(strips, pxPerMm, density, overrides = {}, stripDensities = {}) {
  const scale = Number.isFinite(pxPerMm) && pxPerMm > 0 ? pxPerMm : 3.7795;
  return strips.map(s => {
    const len = (Number.isFinite(s.svgLength) && s.svgLength > 0)
      ? s.svgLength
      : svgPathLength(s.pathData);
    if (overrides[s.id]) return { ...s, svgLength: len };
    const d = Number.isFinite(stripDensities[s.id]) && stripDensities[s.id] > 0
      ? stripDensities[s.id]
      : density;
    const count = Math.max(1, Math.round((len / scale) * d / 1000));
    return {
      ...s,
      svgLength: len,
      pixelCount: count,
      pixels: sampleStripPixels(s.pathData, count, s.reversed, s.x || 0, s.y || 0),
    };
  });
}

export function rgbCss(rgb, fallback = 'white') {
  if (!rgb) return fallback;
  const r = Math.round(rgb.r ?? rgb.avgR ?? 0);
  const g = Math.round(rgb.g ?? rgb.avgG ?? 0);
  const b = Math.round(rgb.b ?? rgb.avgB ?? 0);
  if (r + g + b <= 3) return fallback;
  return `rgb(${r} ${g} ${b})`;
}

export function clampLedCount(value, max = LED_COUNT_MAX) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return 1;
  return Math.max(1, Math.min(max, parsed));
}

export function translatePathData(pathData = '', dx = 0, dy = 0) {
  if (!pathData || (!dx && !dy)) return pathData;
  const tokens = pathData.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+)(?:e[-+]?\d+)?/gi) || [];
  const counts = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7 };
  const out = [];
  let i = 0;
  let command = '';
  const fmt = n => Number.parseFloat(Number(n).toFixed(3)).toString();
  const isCommand = token => /^[a-zA-Z]$/.test(token);
  const transform = (cmd, nums) => {
    const upper = cmd.toUpperCase();
    const absolute = cmd === upper;
    if (!absolute) return nums;
    const next = [...nums];
    if (upper === 'H') next[0] += dx;
    else if (upper === 'V') next[0] += dy;
    else if (upper === 'A') {
      next[5] += dx;
      next[6] += dy;
    } else {
      for (let j = 0; j < next.length; j += 2) {
        next[j] += dx;
        next[j + 1] += dy;
      }
    }
    return next;
  };
  while (i < tokens.length) {
    if (isCommand(tokens[i])) command = tokens[i++];
    if (!command) break;
    const upper = command.toUpperCase();
    if (upper === 'Z') {
      out.push(command);
      command = '';
      continue;
    }
    const count = counts[upper];
    if (!count) break;
    out.push(command);
    while (i < tokens.length && !isCommand(tokens[i])) {
      const nums = tokens.slice(i, i + count).map(Number);
      if (nums.length < count || nums.some(Number.isNaN)) break;
      out.push(...transform(command, nums).map(fmt));
      i += count;
      if (upper === 'M') command = command === 'M' ? 'L' : 'l';
    }
  }
  return out.join(' ');
}

export function pathIntersectsRect(pathData, minX, minY, maxX, maxY) {
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', pathData);
  const len = p.getTotalLength ? p.getTotalLength() : 0;
  if (!len) return false;
  const samples = Math.min(24, Math.max(6, Math.ceil(len / 40)));
  for (let i = 0; i <= samples; i++) {
    const { x, y } = p.getPointAtLength((i / samples) * len);
    if (x >= minX && x <= maxX && y >= minY && y <= maxY) return true;
  }
  return false;
}

export function measureLayers(doc) {
  const srcSvg = doc.querySelector('svg');
  const shapeTags = ['path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon'];
  const shapeSelector = shapeTags.join(', ');

  // A `<g>` the artist drew, as opposed to a copy that `<use>` expansion
  // produced (svgFlatten.js marks those `data-lw-instance`). The
  // distinction matters twice below: an instanced copy is never a "layer"
  // in its own right when named layers exist, and it is never evidence
  // that a wrapper group contains sub-layers. Both mistakes lose artwork.
  const isGroup = el => el.tagName === 'g';
  const isInstance = el => el.hasAttribute('data-lw-instance');
  const isDeclaredLayer = el => el.getAttribute('inkscape:groupmode') === 'layer'
    || [el.getAttribute('data-name'), el.getAttribute('inkscape:label'), el.id]
      .some(value => /\bgpio[\s_:-]*\d+\b/i.test(value || ''));

  const topGroups = Array.from(srcSvg.children).filter(isGroup);
  // Named layers win when the file has any — but an instanced copy sitting
  // beside them still carries geometry and must come along, or a mandala
  // whose repeats live next to a named layer imports incomplete.
  const isNamed = el => el.hasAttribute('data-name') || isDeclaredLayer(el);
  let groups = topGroups.some(isNamed)
    ? topGroups.filter(el => isNamed(el) || isInstance(el))
    : topGroups;
  if (groups.length === 1 && !isDeclaredLayer(groups[0])) {
    const [parent] = groups;
    const children = Array.from(parent.children);
    const nested = children.filter(isGroup);
    const authored = nested.filter(el => !isInstance(el));
    const parentNamed = isNamed(parent) || parent.hasAttribute('inkscape:label');
    const hasDirectArtwork = children.some(el => shapeTags.includes(el.tagName));
    // A named layer can contain ordinary shape groups. Promote children
    // only when the parent acts as a wrapper and all its children carry the
    // layer names, or when a bare wrapper uses the original group convention.
    if (authored.length > 1 && !hasDirectArtwork && (!parentNamed || authored.every(isNamed))) groups = nested;
  }

  return (groups.length ? groups : [srcSvg]).flatMap((group, index) => {
    const hasGroups = groups.length > 0;
    const name = (hasGroups && (group.getAttribute('data-name') || group.getAttribute('inkscape:label') || group.id)) || `Layer ${index + 1}`;
    const layerId = hasGroups ? group.id || `layer-${index}` : 'all-shapes';
    const pathData = Array.from(group.querySelectorAll(shapeSelector)).map(shapeToD).filter(Boolean)
      .map(path => path.includes('m') ? applyMatrixToPathData(path, IDENTITY_MATRIX) || path : path).join(' ');
    const subPaths = measureSubPaths(pathData, layerId);
    if (!subPaths.length) return [];
    return [{ layerId, name, pathData, svgLength: subPaths.reduce((sum, path) => sum + path.svgLength, 0), subPaths }];
  });
}

// Also used for saved artwork imported before ungrouped SVGs recorded subpaths.
export function measureSubPaths(pathData, layerId) {
  const subPaths = [];
  const absolute = pathData?.includes('m') ? applyMatrixToPathData(pathData, IDENTITY_MATRIX) : pathData;
  for (const path of splitCompoundPath(absolute || pathData || '')) {
    if (!path.trim()) continue;
    const index = subPaths.length;
    subPaths.push({ pathId: `${layerId}-p${index}`, name: `Path ${index + 1}`, pathData: path, svgLength: measurePathLen(path) });
  }
  return subPaths;
}

export function getPxPerMm(srcSvg) {
  const vb = srcSvg.getAttribute('viewBox');
  if (!vb) return 3.7795;
  const parts = vb.trim().split(/[\s,]+/).map(Number);
  const vbW = parts[2];
  if (!vbW) return 3.7795;
  const w = srcSvg.getAttribute('width') || '';
  if (w.endsWith('mm')) return vbW / parseFloat(w);
  if (w.endsWith('cm')) return vbW / (parseFloat(w) * 10);
  if (w.endsWith('in')) return vbW / (parseFloat(w) * 25.4);
  if (w.endsWith('pt')) return vbW / (parseFloat(w) * 0.3528);
  return 3.7795;
}

export function calcArrow(pathData, reversed = false) {
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', pathData);
  const len = p.getTotalLength ? p.getTotalLength() : 0;
  if (len < 8) return null;
  const t = reversed ? 0.65 : 0.35;
  const dT = 0.025;
  const ptA = p.getPointAtLength((t - (reversed ? dT : -dT)) * len);
  const ptB = p.getPointAtLength((t + (reversed ? dT : -dT)) * len);
  const dx = ptB.x - ptA.x, dy = ptB.y - ptA.y;
  const dist = Math.sqrt(dx * dx + dy * dy) || 1;
  const ux = dx / dist, uy = dy / dist;
  const mid = p.getPointAtLength(t * len);
  const sz = 7;
  const startLen = reversed ? len : 0;
  const endLen   = reversed ? 0   : len;
  return {
    tip:   { x: mid.x + ux * sz,                        y: mid.y + uy * sz },
    left:  { x: mid.x - ux * sz * 0.5 + uy * sz * 0.9, y: mid.y - uy * sz * 0.5 - ux * sz * 0.9 },
    right: { x: mid.x - ux * sz * 0.5 - uy * sz * 0.9, y: mid.y - uy * sz * 0.5 + ux * sz * 0.9 },
    start: p.getPointAtLength(startLen),
    end:   p.getPointAtLength(endLen),
  };
}

export function sampleForViz(pathData, count = 40) {
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', pathData);
  const len = p.getTotalLength ? p.getTotalLength() : 100;
  const n = Math.max(2, count);
  const pts = [];
  for (let i = 0; i < n; i++) {
    const t = n === 1 ? 0.5 : i / (n - 1);
    const pt  = p.getPointAtLength(t * len);
    const pt2 = p.getPointAtLength(Math.min(len, t * len + 2));
    pts.push({ x: pt.x, y: pt.y, tx: pt2.x - pt.x, ty: pt2.y - pt.y });
  }
  return pts;
}

export function ptsToD(pts) {
  return `M ${pts.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' L ')}`;
}

export function svgPt(svgEl, clientX, clientY) {
  const pt = svgEl.createSVGPoint();
  pt.x = clientX;
  pt.y = clientY;
  return pt.matrixTransform(svgEl.getScreenCTM().inverse());
}

export function parsedVb(viewBox) {
  const parts = (viewBox || '0 0 640 400').trim().split(/[\s,]+/).map(Number);
  return { x: parts[0] || 0, y: parts[1] || 0, w: parts[2] || 640, h: parts[3] || 400 };
}

// Numerical safety rails only: these prevent zero/Infinity from reaching SVG
// math while keeping six orders of magnitude available in either direction.
const MIN_SAFE_ZOOM = 1e-6;
const MAX_SAFE_ZOOM = 1e6;

export function zoomBy(currentZoom, factor) {
  const current = Number.isFinite(currentZoom) && currentZoom > 0 ? currentZoom : 1;
  const multiplier = Number.isFinite(factor) && factor > 0 ? factor : 1;
  return Math.max(MIN_SAFE_ZOOM, Math.min(MAX_SAFE_ZOOM, current * multiplier));
}

// Trackpads emit many small pixel deltas, while mouse wheels may report much
// larger line/page deltas. Preserve that intent without letting OS acceleration
// turn a single event into a disorienting camera jump.
export function wheelZoomFactor(deltaY, deltaMode = 0) {
  const delta = Number.isFinite(deltaY) ? deltaY : 0;
  const unitScale = deltaMode === 1 ? 16 : deltaMode === 2 ? 100 : 1;
  const boundedDelta = Math.max(-60, Math.min(60, delta * unitScale));
  return Math.exp(-boundedDelta * 0.0008);
}

export function layoutViewBox(viewBox, { zoom = 1, panX = 0, panY = 0 } = {}) {
  const base = parsedVb(viewBox);
  const safeZoom = zoomBy(zoom, 1);
  const width = base.w / safeZoom;
  const height = base.h / safeZoom;
  const centerX = base.x + base.w / 2 + (Number.isFinite(panX) ? panX : 0);
  const centerY = base.y + base.h / 2 + (Number.isFinite(panY) ? panY : 0);
  return { x: centerX - width / 2, y: centerY - height / 2, width, height };
}

export function fitViewToBounds(viewBox, bounds, { paddingRatio = 0.08, includeBase = true, maxZoom } = {}) {
  const base = parsedVb(viewBox);
  const bx = Number.isFinite(bounds?.x) ? bounds.x : base.x;
  const by = Number.isFinite(bounds?.y) ? bounds.y : base.y;
  const bw = Number.isFinite(bounds?.width) && bounds.width >= 0 ? bounds.width : base.w;
  const bh = Number.isFinite(bounds?.height) && bounds.height >= 0 ? bounds.height : base.h;
  // includeBase keeps the whole artboard in frame (artwork projects, where LED
  // positions are relative to the art); content-only fit skips the union so
  // small strip groups can actually fill the viewport.
  const left = includeBase ? Math.min(base.x, bx) : bx;
  const top = includeBase ? Math.min(base.y, by) : by;
  const right = includeBase ? Math.max(base.x + base.w, bx + bw) : bx + bw;
  const bottom = includeBase ? Math.max(base.y + base.h, by + bh) : by + bh;
  const padding = Math.max(0, Number.isFinite(paddingRatio) ? paddingRatio : 0.08);
  const contentWidth = Math.max(Number.EPSILON, right - left);
  const contentHeight = Math.max(Number.EPSILON, bottom - top);
  const zoomCap = Number.isFinite(maxZoom) && maxZoom > 0 ? maxZoom : MAX_SAFE_ZOOM;
  const zoom = zoomBy(1, Math.min(
    zoomCap,
    base.w / (contentWidth * (1 + padding * 2)),
    base.h / (contentHeight * (1 + padding * 2)),
  ));
  return {
    zoom,
    panX: left + contentWidth / 2 - (base.x + base.w / 2),
    panY: top + contentHeight / 2 - (base.y + base.h / 2),
  };
}

// Content-only fit for artwork-less projects. Padding 0.25 per side frames
// the strips at ~67% of the tighter viewport axis (comfortable, not edge to
// edge), and the 400% cap keeps Fit from zooming absurdly into a tiny strip —
// wheel/keyboard zoom can still travel to the numerical rails in zoomBy.
export const FIT_CONTENT_PADDING_RATIO = 0.25;
export const FIT_CONTENT_MAX_ZOOM = 4;

export function fitViewToContent(viewBox, bounds, {
  paddingRatio = FIT_CONTENT_PADDING_RATIO,
  maxZoom = FIT_CONTENT_MAX_ZOOM,
} = {}) {
  return fitViewToBounds(viewBox, bounds, { paddingRatio, maxZoom, includeBase: false });
}

// Union of every strip's LED pixel coordinates (plus the strip's transient
// x/y drag offset). Deliberately NOT getBBox(): the SVG stage subtree also
// holds direction arrows, wire markers, and empty-state chrome that would
// inflate a measured fit. Returns null when there is nothing to measure.
export function stripContentBounds(strips) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const strip of Array.isArray(strips) ? strips : []) {
    const ox = Number.isFinite(strip?.x) ? strip.x : 0;
    const oy = Number.isFinite(strip?.y) ? strip.y : 0;
    for (const px of Array.isArray(strip?.pixels) ? strip.pixels : []) {
      if (!Number.isFinite(px?.x) || !Number.isFinite(px?.y)) continue;
      const x = px.x + ox;
      const y = px.y + oy;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (!(minX <= maxX && minY <= maxY)) return null;
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

// Measure the artwork and strip geometry without screen-sized labels or LED
// dots. Those overlays move or scale with the camera, so fitting their bounds
// would make the result depend on the zoom before the fit.
export function artworkContentBounds(artwork, stripPaths, strips) {
  const stripById = new Map(strips.map(strip => [strip.id, strip]));
  let bounds = stripContentBounds(strips);
  const include = (element, offsetX = 0, offsetY = 0) => {
    let box;
    try { box = element?.getBBox?.(); } catch { return; }
    if (!box) return;
    const x = box.x + offsetX;
    const y = box.y + offsetY;
    if (!bounds) {
      bounds = { x, y, width: box.width, height: box.height };
      return;
    }
    const left = Math.min(bounds.x, x);
    const top = Math.min(bounds.y, y);
    const right = Math.max(bounds.x + bounds.width, x + box.width);
    const bottom = Math.max(bounds.y + bounds.height, y + box.height);
    bounds = { x: left, y: top, width: right - left, height: bottom - top };
  };
  include(artwork);
  for (const path of stripPaths) {
    const strip = stripById.get(path.getAttribute('data-strip-path'));
    if (strip) include(path, strip.x || 0, strip.y || 0);
  }
  return bounds;
}

export const STRIP_COLORS = [
  'oklch(80% 0.130 72)',  'oklch(78% 0.140 40)',  'oklch(74% 0.075 168)',
  'oklch(80% 0.110 95)',  'oklch(78% 0.150 30)',  'oklch(72% 0.090 200)',
  'oklch(80% 0.120 130)', 'oklch(76% 0.140 12)',
];

export const DENSITY_OPTIONS = [30, 60, 96, 144];
export const GLOW_MODES = ['dots', 'center', 'outward', 'inward'];
