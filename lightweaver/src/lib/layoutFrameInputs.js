// What the Layout light preview renders from, as pure functions of the
// project. The Layout canvas hook (useLayoutCanvasInteraction) calls these
// inside its memos; the card save path calls buildLayoutFrameInputs to render
// an arrangement's strip patterns off screen at any time (compOverlayCardSave).
// The frame itself is drawn by renderIsolatedLayoutFrame with a pattern
// service (useIsolatedLayoutFrame.js), so no pattern code runs here.

import { buildGammaLut, normalizePalette } from './frameEngine.js';
import { normalizeProjectRenderStrips } from './renderGeometry.js';
import { buildPatternPreviewSegments, resolvePreviewPatternId } from './patternPiecePreview.js';
import { applyGroupingToPreviewSegments } from './groupingPreview.js';

/** One preview segment per section, the strips' physical pixels in each. */
export function layoutPreviewSegments({ strips = [], patchBoard = null, wiring = null, compiledWiring = null, sectionTargets = [], hidden = {}, paletteForPattern = null } = {}) {
  if (!strips.length) return [];
  return buildPatternPreviewSegments({
    previewPlaybackDirection: true,
    strips,
    patchBoard,
    wiring,
    compiledWiring,
    targets: sectionTargets,
    resolvePatternId: resolvePreviewPatternId,
    paletteForPattern,
  }).filter(segment => segment.pixels.some(pixel => !hidden[pixel.stripId]));
}

/** The segments as one arrangement plays them. Pass a RESOLVED grouping. */
export function layoutRenderSegments(previewSegments, resolvedGrouping, { paletteForPattern = null } = {}) {
  return applyGroupingToPreviewSegments(previewSegments, resolvedGrouping, {
    paletteForPattern,
    resolvePatternId: resolvePreviewPatternId,
  });
}

export function layoutFrameStrips(renderSegments, strips, hidden = {}) {
  return normalizeProjectRenderStrips(renderSegments.length ? renderSegments : strips, { hidden });
}

export function layoutPerStripPalettes(frameStrips) {
  return new Map(frameStrips.filter(strip => strip.palette).map(strip => [strip.id, normalizePalette(strip.palette)]));
}

/**
 * The renderer's input, from parts already worked out. `pattern` holds the
 * project's pattern settings (activePatternId, patternParams, bpm, master*,
 * symSettings); `paletteNorm` and `gammaLUT` come from the palette and gamma.
 */
export function layoutFrameInputs({
  strips, frameStrips, renderSegments, perStripPalettes, paletteNorm, gammaLUT,
  symmetry = null, mirrorSides = false, hidden = {}, pattern = {},
}) {
  const { activePatternId, patternParams, bpm, masterSpeed, masterBrightness, masterSaturation, masterHueShift, symSettings } = pattern;
  return {
    options: {
      strips: frameStrips,
      patternId: activePatternId,
      params: patternParams?.[activePatternId] || {},
      patternParamsById: patternParams,
      paletteNorm, bpm, masterSpeed, masterBrightness, masterSaturation,
      masterHueShift, gammaLUT, symSettings, audioBands: null, perStripPalettes,
      // Segment frames are mapped and mirrored below; raw strips use the engine.
      ...(renderSegments.length ? {} : { symmetry, sidesMirrored: mirrorSides }),
    },
    mapping: { strips, renderSegments, symmetry, mirrorSides, hidden },
  };
}

/**
 * Everything at once, for rendering outside React: the project's strips,
 * wiring and pattern settings, and the arrangement to play (resolved).
 * Hand the result to renderIsolatedLayoutFrame({ inputs, t, previewTime: t }).
 */
export function buildLayoutFrameInputs({
  strips = [], patchBoard = null, wiring = null, compiledWiring = null, sectionTargets = [], hidden = {},
  grouping = null, symmetry = null, sidesMirrored = true, pattern = {}, paletteForPattern = null,
} = {}) {
  const mirrorSides = Boolean(symmetry) && sidesMirrored !== false;
  const previewSegments = layoutPreviewSegments({ strips, patchBoard, wiring, compiledWiring, sectionTargets, hidden, paletteForPattern });
  const renderSegments = layoutRenderSegments(previewSegments, grouping, { paletteForPattern });
  const frameStrips = layoutFrameStrips(renderSegments, strips, hidden);
  return layoutFrameInputs({
    strips, frameStrips, renderSegments, perStripPalettes: layoutPerStripPalettes(frameStrips),
    paletteNorm: normalizePalette(pattern.palette), gammaLUT: buildGammaLut(pattern.gammaEnabled, pattern.gammaValue),
    symmetry, mirrorSides, hidden, pattern,
  });
}
