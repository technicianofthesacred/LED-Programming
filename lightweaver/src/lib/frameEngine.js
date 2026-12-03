import { DEFAULT_PARAMS, PALETTE_DEFAULT } from '../data.js';
import { compile, evalPixel } from './patterns.js';
import { getPatternById } from './patternRegistry.js';
import { parseParamsFromCode } from './patternParams.js';
import { applySymmetry } from './symmetry.js';
import { applyPreviewMirrors, sideRunByStrip } from './mirrorFrame.js';

export function hexToNorm(hex) {
  const n = parseInt(String(hex).replace('#', ''), 16);
  if (!Number.isFinite(n)) return { r: 0, g: 0, b: 0 };
  return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255 };
}

export function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  let h, s, l = (max + min) / 2;
  if (max === min) { h = s = 0; } else {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r: h = ((g - b) / d + (g < b ? 6 : 0)) / 6; break;
      case g: h = ((b - r) / d + 2) / 6; break;
      default: h = ((r - g) / d + 4) / 6;
    }
  }
  return [h * 360, s, l];
}

export function hslToRgb(h, s, l) {
  h = ((h % 360) + 360) % 360 / 360;
  if (s === 0) { const v = Math.round(l * 255); return [v, v, v]; }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
  const hue2rgb = (p2, q2, t) => {
    if (t < 0) t += 1; if (t > 1) t -= 1;
    if (t < 1/6) return p2 + (q2 - p2) * 6 * t;
    if (t < 1/2) return q2;
    if (t < 2/3) return p2 + (q2 - p2) * (2/3 - t) * 6;
    return p2;
  };
  return [hue2rgb(p,q,h+1/3), hue2rgb(p,q,h), hue2rgb(p,q,h-1/3)].map(v => Math.round(v * 255));
}

export function buildGammaLut(enabled, gammaValue = 2.2) {
  if (!enabled) return null;
  const lut = new Uint8Array(256);
  for (let i = 0; i < 256; i++) lut[i] = Math.round(Math.pow(i / 255, gammaValue) * 255);
  return lut;
}

export function compilePattern(patternId) {
  const pat = getPatternById(patternId);
  if (!pat) return null;
  return compile(pat.code).fn;
}

export function normalizePalette(palette = PALETTE_DEFAULT) {
  return palette.map(hexToNorm);
}

export function resolvePatternParams(patternId, params = {}) {
  const staticDefaults = DEFAULT_PARAMS[patternId] || [];
  const patternDefaults = staticDefaults.length > 0
    ? staticDefaults
    : parseParamsFromCode(getPatternById(patternId)?.code || '');
  const defaults = Object.fromEntries(patternDefaults.map(k => [k.name, k.value]));
  return { ...defaults, ...params };
}

const TAU = Math.PI * 2;

function clamp01(n) {
  return Math.max(0, Math.min(1, Number.isFinite(n) ? n : 0));
}

function progressFromSymmetryCoords(x, y, fallback = 0) {
  const dx = x - 0.5;
  const dy = y - 0.5;
  const radius = Math.sqrt(dx * dx + dy * dy);
  if (radius < 0.0001) return clamp01(fallback);
  return ((Math.atan2(dy, dx) + TAU) % TAU) / TAU;
}

function indexFromProgress(progress, pixelCount) {
  if (pixelCount <= 1) return 0;
  return Math.max(0, Math.min(pixelCount - 1, Math.round(clamp01(progress) * (pixelCount - 1))));
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function lerpHueDegrees(a, b, t) {
  const delta = ((b - a + 540) % 360) - 180;
  return a + delta * t;
}

function applyJourneyColorInfluence(r, g, b, journey) {
  const mixAmount = clamp01(journey?.colorMix ?? 0);
  if (mixAmount <= 0) return { r, g, b };

  const [baseH, baseS, baseL] = rgbToHsl(r, g, b);
  const [journeyH, journeyS, journeyL] = rgbToHsl(journey.color.r, journey.color.g, journey.color.b);
  const hue = lerpHueDegrees(baseH, journeyH, mixAmount * 0.62);
  const sat = clamp01(lerp(baseS, journeyS, mixAmount * 0.5));
  const light = clamp01(lerp(baseL, journeyL, mixAmount * 0.16));
  const [nr, ng, nb] = hslToRgb(hue, sat, light);
  return { r: nr, g: ng, b: nb };
}

function easeJourney(t, easing = 'smooth') {
  const n = clamp01(t);
  if (easing === 'linear') return n;
  if (easing === 'ease-in') return n * n;
  if (easing === 'ease-out') return 1 - (1 - n) * (1 - n);
  return n * n * (3 - 2 * n);
}

function hexToRgb255(hex, fallback = { r: 255, g: 255, b: 255 }) {
  const raw = String(hex || '').replace('#', '').trim();
  if (!/^[0-9a-f]{6}$/i.test(raw)) return fallback;
  const n = parseInt(raw, 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function resolvePatternJourney(params = {}, t = 0) {
  const raw = params.__journey;
  if (!raw?.enabled) return null;
  const duration = Math.max(1, Number(raw.duration) || 24);
  const cycle = ((t / duration) % 1 + 1) % 1;
  const folded = raw.loop === 'pingpong'
    ? (cycle < 0.5 ? cycle * 2 : 2 - cycle * 2)
    : cycle;
  const progress = easeJourney(folded, raw.easing || 'smooth');
  const stops = Array.isArray(raw.colorStops) && raw.colorStops.length >= 2
    ? raw.colorStops
    : ['#ffd000', '#ff7a18', '#fff5d6'];
  const colorPos = raw.loop === 'pingpong'
    ? progress * (stops.length - 1)
    : progress * stops.length;
  const idx = raw.loop === 'pingpong'
    ? Math.min(stops.length - 2, Math.max(0, Math.floor(colorPos)))
    : Math.floor(colorPos) % stops.length;
  const nextIdx = raw.loop === 'pingpong'
    ? Math.min(stops.length - 1, idx + 1)
    : (idx + 1) % stops.length;
  const f = colorPos - Math.floor(colorPos);
  const a = hexToRgb255(stops[idx]);
  const b = hexToRgb255(stops[nextIdx], a);
  return {
    progress,
    speed: lerp(Number(raw.speedStart) || 1, Number(raw.speedEnd) || 1, progress),
    saturation: lerp(
      raw.saturationStart == null ? 1 : Number(raw.saturationStart),
      raw.saturationEnd == null ? 1 : Number(raw.saturationEnd),
      progress,
    ),
    colorMix: clamp01(raw.colorMix == null ? 0 : Number(raw.colorMix)),
    color: {
      r: lerp(a.r, b.r, f),
      g: lerp(a.g, b.g, f),
      b: lerp(a.b, b.b, f),
    },
  };
}

export function renderPixelFrame({
  t = 0,
  strips = [],
  patternId = 'aurora',
  activeFn = null,
  blendPatternId = null,
  blendFn = null,
  blendAmount = 0,
  blendType = 'crossfade',
  params = {},
  paletteNorm = normalizePalette(),
  bpm = 120,
  masterSpeed = 1,
  masterBrightness = 1,
  masterSaturation = 1,
  masterHueShift = 0,
  gammaLUT = null,
  symSettings = null,
  audioBands = null,
  normBounds = null,
  perStripFns = new Map(),
  perStripPalettes = new Map(),
  patternParamsById = {},
  stripPhases = null,
  // layout.symmetry (plain object) and the look's choice. A side plays as ONE
  // continuous run through its strips; when `sidesMirrored`, sides 2..n show
  // side 1's colours (see lib/mirrorFrame.js). null = no symmetry, no cost.
  symmetry = null,
  sidesMirrored = true,
  patternCompiler = compilePattern,
  evaluatePixel = evalPixel,
}) {
  const visibleStrips = strips.filter(s => s && !s.hidden);
  const sideRuns = symmetry ? sideRunByStrip({ symmetry, strips: visibleStrips }) : null;
  const allPts = visibleStrips.flatMap(s => s.pts || []);
  const bounds = normBounds || getNormBounds(allPts);
  const pixelCount = allPts.length;
  const fnA = activeFn || patternCompiler(patternId);
  const fnB = blendFn || (blendPatternId ? patternCompiler(blendPatternId) : null);
  const resolvedParams = resolvePatternParams(patternId, params);
  const blendParams = blendPatternId
    ? resolvePatternParams(blendPatternId, patternParamsById[blendPatternId] || {})
    : resolvedParams;
  const paramsForPattern = new Map([[patternId, resolvedParams]]);
  for (const s of visibleStrips) {
    if (s.patternId && !paramsForPattern.has(s.patternId)) {
      paramsForPattern.set(s.patternId, resolvePatternParams(s.patternId, patternParamsById[s.patternId] || {}));
    }
  }
  const journey = resolvePatternJourney(resolvedParams, t);
  const beat = (t * bpm / 60) % 1;
  const beatSin = Math.sin(beat * Math.PI);
  const bass = audioBands?.bass ?? 0, mid = audioBands?.mid ?? 0, hi = audioBands?.hi ?? 0;
  const framePixels = [];
  const stripFrames = [];
  let globalIdx = 0;

  for (const s of visibleStrips) {
    // Speed is a RATE, not a multiplier on elapsed time. `stripPhases` carries a
    // phase the caller advanced by `dt * rate` each frame, so moving the Speed
    // control changes how fast the pattern runs from here on instead of
    // teleporting it: `t * speed` jumps the pattern by `t * delta` seconds the
    // instant the value changes, and that jump grows without bound with uptime.
    // Callers that render at one fixed speed (sequence baking, offline frame
    // audits) pass no phases and keep the direct product.
    const stripPhase = stripPhases?.get?.(s.id);
    const stripBase = Number.isFinite(stripPhase)
      ? stripPhase
      : t * masterSpeed * (s.speed ?? 1);
    const stripT = stripBase * (journey?.speed ?? 1);
    const stripTime = (stripT / 65.536) % 1;
    const stripFn = (s.patternId ? perStripFns.get(s.patternId) : null) ?? fnA;
    const stripParams = s.patternId ? paramsForPattern.get(s.patternId) || resolvedParams : resolvedParams;
    const stripPalette = perStripPalettes.get(s.id) || paletteNorm;
    const leds = [];
    let rSum = 0, gSum = 0, bSum = 0;
    // A strip inside a side shares that side's run: progress, index and count
    // span every strip of the side, in the order the side lists them.
    // A virtual strip that already IS a whole side (a Patterns preview segment
    // for a continuous zone) says so with `run`.
    const sideRun = sideRuns?.get(s.id) || s.run || null;
    const runCount = sideRun ? sideRun.length : pixelCount;
    let ptIndex = 0;

    for (const pt of s.pts || []) {
      const norm = normalizedPatternPoint(pt, bounds);
      let nx = norm.x;
      let ny = norm.y;

      let symSide = 0;
      let symSplit = false;
      let stripProgress = pt.kaleidoscopeProgress ?? pt.p;
      let evalIndex = globalIdx;
      if (sideRun) {
        const along = sideRun.before + ptIndex;
        evalIndex = along;
        if (!pt.hasKaleidoscope) stripProgress = sideRun.length > 1 ? along / (sideRun.length - 1) : 0.5;
      }
      ptIndex++;
      if (symSettings?.enabled) {
        const sym = applySymmetry(nx, ny, symSettings, t);
        nx = sym.x; ny = sym.y;
        symSide = sym.side || 0;
        symSplit = !!sym.split;
        const symmetryProgress = Number.isFinite(sym.progress)
          ? sym.progress
          : progressFromSymmetryCoords(nx, ny, pt.p);
        if (!pt.hasKaleidoscope) {
          stripProgress = symmetryProgress;
        }
        evalIndex = indexFromProgress(symmetryProgress, runCount);
      }

      // The pattern also reads reflection/kaleidoscope progress off the point;
      // inside a side those must follow the side's run, not the strip's own.
      const evalPt = sideRun && !symSettings?.enabled && !pt.hasKaleidoscope
        ? { ...pt, reflectionProgress: stripProgress, kaleidoscopeProgress: stripProgress, sourceProgress: stripProgress }
        : pt;

      let r = 0, g = 0, b = 0;
      if (stripFn) {
        const colA = evaluatePixel(stripFn, evalIndex, nx, ny, stripT, stripTime, runCount, stripPalette, beat, beatSin, stripParams, s.id, stripProgress, bass, mid, hi, evalPt);
        r = colA.r; g = colA.g; b = colA.b;

        if (fnB && blendAmount > 0) {
          const colB = evaluatePixel(fnB, evalIndex, nx, ny, stripT, stripTime, runCount, paletteNorm, beat, beatSin, blendParams, s.id, stripProgress, bass, mid, hi, evalPt);
          if (blendType === 'fade-black') {
            const a2 = blendAmount < 0.5 ? 1 - blendAmount * 2 : 0;
            const b2 = blendAmount > 0.5 ? (blendAmount - 0.5) * 2 : 0;
            r = colA.r * a2 + colB.r * b2;
            g = colA.g * a2 + colB.g * b2;
            b = colA.b * a2 + colB.b * b2;
          } else if (blendType === 'dissolve') {
            const a = 1 - blendAmount, bAmt = blendAmount;
            r = Math.min(255, colA.r * a + colB.r * bAmt + colA.r * colB.r * blendAmount / 255);
            g = Math.min(255, colA.g * a + colB.g * bAmt + colA.g * colB.g * blendAmount / 255);
            b = Math.min(255, colA.b * a + colB.b * bAmt + colA.b * colB.b * blendAmount / 255);
          } else {
            r = colA.r * (1 - blendAmount) + colB.r * blendAmount;
            g = colA.g * (1 - blendAmount) + colB.g * blendAmount;
            b = colA.b * (1 - blendAmount) + colB.b * blendAmount;
          }
        }
      }

      const bright = (s.brightness ?? 1) * masterBrightness;
      r *= bright; g *= bright; b *= bright;

      if (journey?.colorMix > 0) {
        const influenced = applyJourneyColorInfluence(r, g, b, journey);
        r = influenced.r; g = influenced.g; b = influenced.b;
      }

      if (journey && journey.saturation < 0.999) {
        const gray = 0.299 * r + 0.587 * g + 0.114 * b;
        r = gray + (r - gray) * journey.saturation;
        g = gray + (g - gray) * journey.saturation;
        b = gray + (b - gray) * journey.saturation;
      }

      if (masterSaturation < 0.999) {
        const gray = 0.299 * r + 0.587 * g + 0.114 * b;
        r = gray + (r - gray) * masterSaturation;
        g = gray + (g - gray) * masterSaturation;
        b = gray + (b - gray) * masterSaturation;
      }

      if (symSplit) {
        const [h, sat, l] = rgbToHsl(r, g, b);
        const offset = symSide >= 0 ? 28 : -28;
        [r, g, b] = hslToRgb(h + offset, sat, l);
      }

      r = clamp255(r); g = clamp255(g); b = clamp255(b);
      if (gammaLUT) { r = gammaLUT[Math.round(r)]; g = gammaLUT[Math.round(g)]; b = gammaLUT[Math.round(b)]; }

      if (s.hueShift || masterHueShift) {
        const [h, sat, l] = rgbToHsl(r, g, b);
        [r, g, b] = hslToRgb(h + (s.hueShift || 0) + masterHueShift, sat, l);
      }

      const color = { r: Math.round(r), g: Math.round(g), b: Math.round(b) };
      framePixels.push(color);
      leds.push({ x: pt.x, y: pt.y, ...color });
      rSum += r; gSum += g; bSum += b;
      globalIdx++;
    }

    const n = leds.length;
    stripFrames.push({
      id: s.id,
      leds,
      avgR: n ? Math.round(rSum / n) : 0,
      avgG: n ? Math.round(gSum / n) : 0,
      avgB: n ? Math.round(bSum / n) : 0,
      spacing: s.spacing,
    });
  }

  // Symmetry sides (and any strip carrying `mirrorOf`): copy the lead over its
  // twins. Skipped entirely (zero cost) when there is nothing to copy.
  if (symmetry || visibleStrips.some(strip => strip.mirrorOf)) {
    applyPreviewMirrors({ framePixels, stripFrames, strips: visibleStrips, symmetry, sidesMirrored });
  }

  return { pixels: framePixels, stripFrames };
}

// The one place a strip point becomes the 0..1 pattern coordinate. The card's
// position table (cardShapeMap.js) uses it too, so the card matches the preview.
export function normalizedPatternPoint(pt, bounds) {
  return {
    x: ((pt.patternX ?? pt.x) - bounds.minX) / bounds.range,
    y: ((pt.patternY ?? pt.y) - bounds.minY) / bounds.range,
  };
}

export function getNormBounds(pts) {
  if (!pts.length) return { minX: 0, minY: 0, range: 1 };
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const pt of pts) {
    if (pt.x < minX) minX = pt.x; if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y; if (pt.y > maxY) maxY = pt.y;
  }
  return { minX, minY, range: Math.max(maxX - minX, maxY - minY, 0.001) };
}

function clamp255(v) {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 255 ? 255 : v;
}
