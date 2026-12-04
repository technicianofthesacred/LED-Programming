// The strip patterns of an arrangement, drawn off screen for a comp recording.
//
// The same inputs the Layout canvas draws from (layoutFrameInputs.js) and the
// same isolated pattern renderer, so the recording plays what the Layout
// preview shows. Browser only: pattern code runs in a sandboxed frame.

import { buildLayoutFrameInputs } from './layoutFrameInputs.js';
import { createPatternFrameService } from './patternFrameIsolation.js';
import { renderIsolatedLayoutFrame } from '../components/layout/hooks/useIsolatedLayoutFrame.js';
import { REAL_PATTERN_BY_ID } from '../v3/v3-data.js';
import { compsNeedingRecording, prepareCompOverlaysForCard } from './compOverlayCardSave.js';

const previewPalette = patternId => REAL_PATTERN_BY_ID.get(patternId)?.pal;

/**
 * `project` holds the strips (with their LED positions), patchBoard, wiring,
 * compiledWiring, sectionTargets, symmetry, sidesMirrored and `pattern` (the
 * project's pattern settings). Returns `{ renderBaseFor(grouping), dispose() }`;
 * `renderBaseFor` takes a RESOLVED grouping and gives `renderBase(t)`.
 */
export function createCompOverlayRenderer(project = {}, { createService = createPatternFrameService } = {}) {
  let service = null;
  return {
    renderBaseFor(grouping) {
      const inputs = buildLayoutFrameInputs({
        strips: project.strips || [], patchBoard: project.patchBoard || null, wiring: project.wiring || null,
        compiledWiring: project.compiledWiring || null, sectionTargets: project.sectionTargets || [],
        hidden: {}, grouping, symmetry: project.symmetry || null, sidesMirrored: project.sidesMirrored,
        pattern: project.pattern || {}, paletteForPattern: previewPalette,
      });
      return t => {
        service ||= createService();
        return renderIsolatedLayoutFrame({ inputs, t, previewTime: t }, service);
      };
    },
    dispose() { service?.dispose?.(); service = null; },
  };
}

/**
 * Save to card's one call: the project's comps with overlays, ready to send.
 * `snapshot` is the serialized project; `readCapabilities()` asks the card
 * what it can play (only when a comp needs it). Returns the result of
 * prepareCompOverlaysForCard, or null when no comp has an overlay.
 */
export async function prepareCompOverlaySave({ snapshot = {}, compiledWiring = null, sectionTargets = [], capabilities = null, readCapabilities = null, signal = null } = {}) {
  const layout = snapshot.layout || {};
  const controller = snapshot.devices?.standaloneController || {};
  const strips = layout.strips || [];
  const groupings = layout.groupings ?? compiledWiring?.groupings ?? null;
  if (!compsNeedingRecording(controller, groupings, strips).length) return null;
  let reported = null;
  try { reported = typeof readCapabilities === 'function' ? await readCapabilities() : null; } catch { reported = null; }
  const symmetry = layout.symmetry || null;
  const renderer = createCompOverlayRenderer({
    strips, patchBoard: layout.patchBoard, wiring: layout.wiring, compiledWiring, sectionTargets, symmetry,
    sidesMirrored: snapshot.pattern?.sidesMirrored !== false, pattern: snapshot.pattern || {},
  });
  try {
    return await prepareCompOverlaysForCard({
      controller, groupings, strips, compiledWiring, symmetry, signal,
      capabilities: { ...(capabilities || {}), ...(reported || {}) },
      renderBaseFor: grouping => renderer.renderBaseFor(grouping),
    });
  } finally {
    renderer.dispose();
  }
}
