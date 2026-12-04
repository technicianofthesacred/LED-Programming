// Save to card for comps with overlays.
//
// A comp plays on the card as zones (cardComp.js), and zones cannot carry an
// overlay. So a comp whose arrangement has an overlay showing goes to the card
// as a 20 second recording of the comp, patterns and overlays mixed
// (compOverlayRecording.js). The owner's playlist does not change: it still
// holds the comp entry. Only the copy of the project sent to the card plays
// the recording in that entry's place.
//
// One recording per comp. It is kept in the project's recordings, and the next
// save reuses it while the comp, its overlays, the artwork and the wiring are
// unchanged; when any of them changed it is recorded again into the same entry,
// so copies never pile up.
//
// Everything is decided before anything is sent: a recording that will not fit
// the card stops the save with a sentence, and a card that cannot play
// recordings gets the comp as zones without its overlays, with a sentence.

import { prepareCardDeployment } from './cardDeployment.js';
import { normalizeGroupings, resolveGrouping } from './groupings.js';
import { normalizePatternLabSequenceAssets } from './patternLabHandoff.js';
import { applyRecordedSequenceAsset, createRecordedSequenceAsset } from './recordedSequenceAsset.js';
import { lwseqTopologyVersion } from './standaloneController.js';
import {
  COMP_OVERLAY_MAX_BYTES, COMP_OVERLAY_RECORD_SECONDS, compNeedsRecording, compRecordingSentence,
  compRecordingTooBigSentence, estimateCompOverlayBake, hashCompOverlaySource, recordCompOverlay,
  verifyCompOverlayRecording,
} from './compOverlayRecording.js';

// The card's built-in memory holds 640 KiB of recordings in all
// (firmware LightweaverMediaStorePolicy.h, LW_FLASH_MEDIA_MAX_BYTES).
export const CARD_FLASH_MEDIA_TOTAL_BYTES = 640 * 1024;
const MEDIA_CHUNK_BYTES = 2048;

const groupingsOf = project => project?.layoutGroupings ?? project?.groupings ?? project?.compiledWiring?.groupings ?? null;
const symmetryOf = project => project?.layoutSymmetry ?? project?.symmetry ?? null;
const compName = grouping => String(grouping?.name || '').trim() || 'This comp';

/** The sentence for a card that cannot play recordings. */
export function compNoRecordingsSentence(name) {
  return `${name || 'This comp'} is saved without its overlay, because this card cannot play recordings. Update the card to play it.`;
}

/** Is this comp recording still the comp as the project has it now? */
export async function compOverlayRecordingCurrent({ bytes = null, sidecar } = {}, project = {}) {
  const record = groupingsOf(project);
  const strips = project?.strips || [];
  const found = record ? normalizeGroupings(record, strips).groupings.find(grouping => grouping.id === sidecar?.groupingId) : null;
  if (!found) return { ok: false, reason: 'comp-missing' };
  return verifyCompOverlayRecording({ bytes, sidecar }, {
    grouping: resolveGrouping(normalizeGroupings(record, strips), found),
    strips, compiledWiring: project?.compiledWiring || null, symmetry: symmetryOf(project),
  });
}

/** The enabled comp entries whose arrangement has an overlay showing. */
export function compsNeedingRecording(controller = {}, groupings = null, strips = []) {
  const state = normalizeGroupings(groupings, strips);
  const byId = new Map(state.groupings.map(grouping => [grouping.id, grouping]));
  return (Array.isArray(controller?.playlist) ? controller.playlist : [])
    .filter(entry => entry?.type === 'comp' && entry.enabled !== false && byId.has(entry.groupingId))
    .map(entry => ({ entry, grouping: resolveGrouping(state, byId.get(entry.groupingId)) }))
    .filter(({ grouping }) => compNeedsRecording(grouping));
}

/** The recording a comp already has in the project, if any. */
export function compRecordingAsset(controller = {}, groupingId = '') {
  return normalizePatternLabSequenceAssets(controller?.sequenceAssets)
    .find(asset => asset.source?.kind === 'comp-overlay' && asset.source.payload?.groupingId === groupingId) || null;
}

// What the card says it can take. null when it cannot play recordings at all.
function cardRecordingRoom(capabilities = null, outputCount = 1) {
  const media = capabilities?.sequenceMedia;
  if (media?.version !== 2 || !(media.chunkBytes >= MEDIA_CHUNK_BYTES)) return null;
  if (capabilities?.recordedMediaStore === 'none') return null;
  if ((capabilities?.outputTopology?.sequenceVersion ?? 1) < lwseqTopologyVersion(outputCount)) return null;
  const perFile = Math.min(COMP_OVERLAY_MAX_BYTES, Number(media.maxBytes) || 0,
    Number.isFinite(capabilities?.recordedMediaMaxBytes) ? capabilities.recordedMediaMaxBytes : Infinity);
  const total = capabilities?.recordedMediaStore === 'flash' ? CARD_FLASH_MEDIA_TOTAL_BYTES : Infinity;
  return { perFile, total };
}

const tooBig = message => Object.assign(new Error(message), { code: 'comp-recording-too-big' });

/**
 * Get every comp with an overlay ready for the card.
 *
 * `renderBaseFor(grouping)` returns `renderBase(t)` for that arrangement (the
 * strip patterns as the Layout canvas draws them); it is only called for a comp
 * that must be recorded. Returns:
 *   storedController  the project's controller, with the comp recordings saved
 *                     (the playlist and the recording selected elsewhere unchanged)
 *   cardController    the controller to send: each such comp entry plays its recording
 *   sentences         what to tell the owner once the save is done
 *   recorded          the names of the comps recorded on this save
 *   swapped           true when the card's copy plays a recording somewhere
 * Throws an Error with code 'comp-recording-too-big' and the owner's sentence
 * when a recording would not fit, before anything is recorded or sent.
 */
export async function prepareCompOverlaysForCard({
  controller = {}, groupings = null, strips = [], compiledWiring = null, symmetry = null,
  capabilities = null, renderBaseFor = null, signal = null,
  seconds = COMP_OVERLAY_RECORD_SECONDS, record = recordCompOverlay,
} = {}) {
  const comps = compsNeedingRecording(controller, groupings, strips);
  if (!comps.length) return { storedController: controller, cardController: controller, sentences: [], recorded: [], swapped: false };
  const room = cardRecordingRoom(capabilities, compiledWiring?.outputs?.length || 1);
  if (!room) {
    return { storedController: controller, cardController: controller, recorded: [], swapped: false,
      sentences: comps.map(({ grouping }) => compNoRecordingsSentence(compName(grouping))) };
  }

  // Size first: nothing is recorded when any of them will not fit.
  const plans = [];
  for (const { entry, grouping } of comps) {
    const estimate = estimateCompOverlayBake(compiledWiring, { seconds, maxBytes: room.perFile });
    if (!estimate.fits) throw tooBig(compRecordingTooBigSentence(compName(grouping), estimate.totalBytes, estimate.maxBytes));
    const existing = compRecordingAsset(controller, grouping.id);
    const hash = await hashCompOverlaySource({ grouping, strips, compiledWiring, symmetry });
    const reuse = Boolean(existing?.mediaRef && existing.mediaRef.sha256 === existing.manifest?.lwseqSha256
      && existing.manifest?.layoutPhysicalOrderSha256 === hash && existing.byteLength === estimate.totalBytes);
    plans.push({ entry, grouping, estimate, existing, reuse });
  }
  const others = normalizePatternLabSequenceAssets(controller?.sequenceAssets);
  const otherMedia = (Array.isArray(controller?.playlist) ? controller.playlist : [])
    .filter(item => item?.type === 'sequence' && item.enabled !== false)
    .map(item => others.find(asset => asset.id === item.sequenceAssetId))
    .filter(asset => asset && !plans.some(plan => plan.existing?.id === asset.id));
  const sent = new Map([...otherMedia.map(asset => [asset.id, asset.byteLength]),
    ...plans.map(plan => [plan.existing?.id || `new-${plan.grouping.id}`, plan.estimate.totalBytes])]);
  const totalBytes = [...sent.values()].reduce((sum, bytes) => sum + bytes, 0);
  if (totalBytes > room.total) {
    const names = plans.map(plan => compName(plan.grouping)).join(' and ');
    throw tooBig(compRecordingTooBigSentence(names, totalBytes, room.total));
  }

  let stored = controller;
  const recorded = [];
  const assetFor = new Map();
  for (const plan of plans) {
    if (signal?.aborted) throw Object.assign(new Error('The save was stopped.'), { name: 'AbortError' });
    if (plan.reuse) { assetFor.set(plan.entry.id, plan.existing.id); continue; }
    if (typeof renderBaseFor !== 'function') throw new TypeError('Recording a comp needs the pattern renderer.');
    const bakeResult = await record({
      grouping: plan.grouping, strips, compiledWiring, symmetry, seconds, maxBytes: room.perFile, signal,
      renderBase: await renderBaseFor(plan.grouping),
    });
    const result = await createRecordedSequenceAsset({
      kind: 'comp-overlay', bakeResult, controller: stored,
      label: `${compName(plan.grouping)} comp`, replaceId: plan.existing?.id || '',
    });
    const before = stored.activeSequenceAssetId;
    stored = await applyRecordedSequenceAsset(stored, result);
    // A comp recording is never the recording the owner picked to play.
    stored = { ...stored, activeSequenceAssetId: before ?? '' };
    if (before === undefined) delete stored.activeSequenceAssetId;
    assetFor.set(plan.entry.id, result.asset.id);
    recorded.push(compName(plan.grouping));
  }

  const cardController = {
    ...stored,
    playlist: stored.playlist.map(item => {
      const sequenceAssetId = item?.type === 'comp' ? assetFor.get(item.id) : null;
      if (!sequenceAssetId) return item;
      // The entry keeps its arrangement, so the card's zones are chosen as before.
      const { type, ...rest } = item;
      return { ...rest, type: 'sequence', sequenceAssetId };
    }),
  };
  return {
    storedController: stored, cardController, recorded, swapped: true,
    sentences: plans.map(plan => compRecordingSentence(compName(plan.grouping), plan.estimate.seconds)),
  };
}

/**
 * prepareCardDeployment for a project whose controller plays comp recordings
 * (`cardController`), fingerprinted as the project Studio has (`studioController`,
 * comps as comps). The card then reports the fingerprint Studio computes for
 * the open project, so a save does not read back as "differs".
 */
export function prepareCardDeploymentForComps(project, studioController, cardEvidence = {}) {
  if (!project || project.standaloneController === studioController || project.projectFingerprint) {
    return prepareCardDeployment(project, cardEvidence);
  }
  const studio = prepareCardDeployment({ ...project, standaloneController: studioController }, cardEvidence);
  return prepareCardDeployment({ ...project, projectFingerprint: studio.config.projectFingerprint }, cardEvidence);
}
