// Card project adoption — the one guarded path from "this card holds a
// project" to "that project is open in Studio".
//
// This is the safety machine that used to live inline in lw-card.jsx's
// loadMatchingCardProject: the project-switch save barrier, the exact-card
// re-snapshot (/api/firmware-info evidence + /api/status readiness), the
// sameCardResolutionContext / sameCardProjectEvidence drift guards, resolution
// against current/production/cloud/browser sources, edit-intent authorization
// (bound to the STATUS envelope's installed project id — see
// installedProjectIdFromCardStatus in cardReadiness.js for why), and the
// single-flight guard. It moved here verbatim so Setup's lighter adoption
// paths run through the same machine instead of shipping their own weaker
// copies.
//
// Everything effectful is injected through `deps`, so the machine is a pure
// orchestration unit-testable without React or a browser:
//
//   deps = {
//     context: { ready, cardLink, cardHost, currentProject, projectGeneration,
//                activeCloudProjects, browserProjects },
//     getLatestContext,   // () => the LIVE { ready, cardLink, currentProject,
//                         //   projectGeneration, browserProjects } — never the
//                         //   snapshot the run started from
//     getSharedCardLink,  // () => the shared card-link state (getCardLinkState)
//     isCardLinkConnected,
//     io: { readCardProjectEvidence, readCardStatusEnvelope,
//           loadProductionJobIndex, loadProductionJobFromIndexEntry,
//           readCloudProject?, readBrowserProjects?,
//           readCardPatternsFromCard?, readCardZonesFromCard?,
//           readCardFirmwareInfoEnvelope? },
//     actions: { replaceProject, saveBeforeCardProjectSwitch?,
//                isProjectSwitchSnapshotCurrent?, openMatchingCardProject?,
//                onMatchedProjectLoaded?, onMatchedProjectVerified?,
//                applyCardParts? },
//     authorization: { clearCardEditAuthorization, issueCardEditAuthorization,
//                      issueSignedProductionCardEditAuthorization,
//                      clearAbandonedCardEditIntent, getCardEditIntent },
//     ui: { report, openPatterns },
//     flight: { inFlight, pendingProbe, probeSignature }, // ref-like {current}
//     requestProbe,       // () => void — re-arm the background probe
//   }
//
// Three named strategies:
//   'resolved'    — resolve the card's installed project against Studio's
//                   sources and open the exact match (the full machine).
//   'probe'       — the same resolution, stopping at an offer; nothing is
//                   saved or replaced.
//   'reconstruct' — rebuild a project from the card's own /api/status +
//                   installed patterns + zones readback (Setup's "Use this
//                   card's project"), applied through the caller's
//                   applyCardParts.
import { classifyCardReadiness, installedProjectIdFromCardStatus } from './cardReadiness.js';
import { normalizeCardHost } from './cardConnection.js';
import { connectedCardCapabilities } from './cardCapabilityEvidence.js';
import {
  cardProjectFingerprint,
  cardProjectFingerprintVariants,
  reconcileCardProjectFingerprint,
  cardProjectId,
  describeResolvedCardProject,
  resolveCardProject,
  sameCardProjectEvidence,
  sameCardResolutionContext,
} from './cardProjectResolver.js';
import { projectSkeletonFromCardStatus } from './discoveryCommit.js';
import { createDefaultProject } from './projectModel.js';
import { cardPartialOrigin } from './projectCopyLabel.js';
import { colorJourneyLayoutKey, normalizeStoredNativeColorJourney, patternLabRecipeFromNativeColorJourney } from './colorJourneyNative.js';
import { applyLookToPatchBoard, deriveSectionTargets } from './sectionLookModel.js';
import { compileWiring } from './wiringCompiler.js';
import { CARD_READ_RETRY, withCardReadRetry } from './cardPushClient.js';
import { noteCardLooksReadWhole, noteCardLooksUnreadable } from './cardLookReadState.js';

// L1: the plain words for a card whose look list could not be read whole.
export const LOOKS_UNREADABLE_MESSAGE = 'Studio could not read every look on this card, so nothing was opened and your open project is unchanged. Check the card has power and is on this Wi-Fi, then try again.';

export const SAVE_FAILURE_MESSAGES = Object.freeze({
  'browser-recovery-failed': 'Studio could not create a browser recovery copy. Your current project is still open; free browser storage and retry.',
  offline: 'The current online project has not been saved because Studio is offline. Reconnect, then retry.',
  queued: 'The current online save is still pending. Wait for Saved online, then retry.',
  conflict: 'The current online project has a save conflict. Resolve it in Preferences before switching.',
  'stale-session': 'Your session changed before the current project was saved. Sign in again, then retry.',
  'workspace-changed': 'The current project changed while Studio was saving it. Your edits are still open; retry to save the newest version.',
  'association-handoff-failed': 'Studio could not establish a safe save destination for this project. Saving is blocked; open another project or retry after browser storage is available.',
});

export function projectSwitchSaveFailureMessage(reason) {
  return SAVE_FAILURE_MESSAGES[reason]
    || 'Studio could not confirm that the current project was saved. Your current project is still open; retry before switching.';
}

export function resolvedMatchKey(match) {
  if (match?.source === 'cloud') return `cloud:${match.remoteId}:${match.candidate?.revision ?? ''}`;
  if (match?.source === 'browser') return `browser:${match.recordId}`;
  if (match?.source === 'production') return `production:${match.candidate?.jobId}:${match.candidate?.digest}`;
  return `current:${match?.project?.id || ''}`;
}

// Adopting a card's project used to keep Studio's starter name ("Untitled
// Project") while recording the card's id as installed. The identity row then
// said the install matched an Untitled piece the owner never made.
export function adoptedProjectName(currentName, status) {
  const cardName = String(status?.piece?.name || status?.projectName || '').trim();
  const openName = String(currentName || '').trim();
  const untitled = !openName || /^untitled(\s+project)?$/i.test(openName);
  if (!untitled) return openName;
  if (!cardName || cardName === 'Lightweaver Bench Discovery') {
    return openName || 'Untitled Project';
  }
  return cardName;
}

function visualLookFromZone(zone = {}, fallbackPatternId = 'aurora') {
  return {
    patternId: zone.patternId || fallbackPatternId,
    ...(Number.isFinite(Number(zone.brightness)) ? { brightness: Number(zone.brightness) } : {}),
    ...(Number.isFinite(Number(zone.speed)) ? { speed: Number(zone.speed) } : {}),
    ...(Number.isFinite(Number(zone.hueShift)) ? { hueShift: Number(zone.hueShift) } : {}),
    ...(Number.isFinite(Number(zone.customHue)) ? { customHue: Number(zone.customHue) } : {}),
    ...(Number.isFinite(Number(zone.customSaturation)) ? { customSaturation: Number(zone.customSaturation) } : {}),
    ...(typeof zone.customBreathe === 'boolean' ? { customBreathe: zone.customBreathe } : {}),
    ...(Number.isFinite(Number(zone.breatheLowerPct)) ? { breatheLowerPct: Number(zone.breatheLowerPct) } : {}),
    ...(Number.isFinite(Number(zone.breatheUpperPct)) ? { breatheUpperPct: Number(zone.breatheUpperPct) } : {}),
    ...(Number.isFinite(Number(zone.breatheCycleSeconds)) ? { breatheCycleSeconds: Number(zone.breatheCycleSeconds) } : {}),
    ...(typeof zone.customDrift === 'boolean' ? { customDrift: zone.customDrift } : {}),
  };
}

function importedLookId(patternId = '') {
  const id = String(patternId);
  // A combo's card id encodes its saved-look id once. Keep the original card
  // id on the playlist entry so import/export does not add another prefix.
  return id.startsWith('combo-') && id.length > 6 ? id.slice(6) : `card-${id}`;
}

function cardSectionLooks(patternZones = [], installedZones = [], targets = [], fallbackPatternId = 'aurora') {
  const sourceZones = (patternZones || []).filter(zone => zone?.id);
  const sectionTargets = targets.filter(target => target.kind === 'section' && target.patchId);
  const installedById = new Map(installedZones.filter(zone => zone?.id).map(zone => [zone.id, zone]));
  const assignments = new Map();
  const usedSources = new Set();
  for (const [index, target] of sectionTargets.entries()) {
    let source = sourceZones.find(zone => zone.id === target.zoneId || zone.id === target.patchId || zone.id === target.stripId);
    if (!source) {
      source = sourceZones.find(zone => {
        const ranges = (zone.ranges?.length ? zone.ranges : installedById.get(zone.id)?.ranges) || [];
        return ranges.some(range => Number(range.start) <= target.start
          && Number(range.start) + Number(range.count) > target.start);
      });
    }
    if (!source && sourceZones.length === sectionTargets.length) {
      source = sourceZones[index];
    }
    if (!source && sourceZones.length === 1) source = sourceZones[0];
    if (source) {
      usedSources.add(source);
      assignments.set(target.patchId, visualLookFromZone(source, fallbackPatternId));
    }
  }
  // Preserve an unmatched card zone as evidence instead of silently dropping it.
  for (const zone of sourceZones) {
    if (!usedSources.has(zone) && !assignments.has(zone.id)) assignments.set(zone.id, visualLookFromZone(zone, fallbackPatternId));
  }
  return Object.fromEntries(assignments);
}

// Status reports the physical segment IDs, while /api/zones reports the IDs
// accepted by live section commands. A segment can keep an older name (for
// example bench-18-full) even though its installed zone is strip-1. Match the
// full physical ranges before adopting those zone IDs as Studio strip IDs.
function alignSkeletonToInstalledZones(skeleton, installedZones) {
  if (!Array.isArray(skeleton?.strips) || !skeleton?.wiring || !Array.isArray(installedZones)) return skeleton;
  const compiled = compileWiring({ wiring: skeleton.wiring, strips: skeleton.strips });
  if (!compiled.ok || compiled.zones.length !== installedZones.length) return skeleton;
  const rangeKey = ranges => Array.isArray(ranges) && ranges.length
    && ranges.every(range => Number.isInteger(range?.start) && range.start >= 0
      && Number.isInteger(range?.count) && range.count > 0)
    ? JSON.stringify(ranges.map(range => [range.start, range.count]).sort((a, b) => a[0] - b[0])) : '';
  const installedByRange = new Map();
  for (const zone of installedZones) {
    const key = rangeKey(zone?.ranges);
    if (!key || !/^strip-\d+$/.test(String(zone?.id || '')) || installedByRange.has(key)) return skeleton;
    installedByRange.set(key, zone.id);
  }
  const stripIdMap = new Map();
  for (const zone of compiled.zones) {
    const installedId = installedByRange.get(rangeKey(zone.ranges));
    if (!installedId || !skeleton.strips.some(strip => strip.id === zone.id)) return skeleton;
    stripIdMap.set(zone.id, installedId);
  }
  if (new Set(stripIdMap.values()).size !== stripIdMap.size
    || skeleton.strips.some(strip => !stripIdMap.has(strip.id))) return skeleton;
  if ([...stripIdMap].every(([before, after]) => before === after)) return skeleton;

  const patchIdMap = new Map();
  const patches = (skeleton.patchBoard?.patches || []).map(patch => {
    const before = patch?.source?.stripId;
    const after = stripIdMap.get(before);
    if (!after) return patch;
    const oldPrefix = `patch-${before}`;
    const id = patch.id === oldPrefix || patch.id?.startsWith(`${oldPrefix}-`)
      ? `patch-${after}${patch.id.slice(oldPrefix.length)}` : patch.id;
    patchIdMap.set(patch.id, id);
    return { ...patch, id, source: { ...patch.source, stripId: after } };
  });
  return {
    ...skeleton,
    strips: skeleton.strips.map(strip => ({ ...strip, id: stripIdMap.get(strip.id) })),
    patchBoard: {
      ...skeleton.patchBoard,
      patches,
      chains: (skeleton.patchBoard?.chains || []).map(chain => ({
        ...chain, rowIds: (chain.rowIds || []).map(id => patchIdMap.get(id) || id),
      })),
    },
    wiring: {
      ...skeleton.wiring,
      runs: skeleton.wiring.runs.map(run => run?.type === 'strip'
        ? { ...run, source: { ...run.source, stripId: stripIdMap.get(run.source?.stripId) || run.source?.stripId } }
        : run),
    },
  };
}

// The card reports its own control pins on /api/firmware-info. Adoption used
// to drop them, so the adopted project carried Studio's default pins and the
// next Save to card silently rewrote the card's buttons (seen on a real card,
// 2026-11-19: press 6 -> 0). Returns {} unless the report is complete, so a
// partial answer never invents a pin.
export function controlPinsFromCardReport(reported = null) {
  const encoder = reported?.encoder;
  const pin = value => Number.isInteger(value) && value >= -1 && value <= 48;
  if (!encoder || ![encoder.a, encoder.b, encoder.press, reported.previous, reported.next, reported.blackout, reported.statusLed].every(pin)) return {};
  return {
    encoder: {
      a: encoder.a,
      b: encoder.b,
      press: encoder.press,
      alternatePress: pin(encoder.configuredAlternatePress) ? encoder.configuredAlternatePress : -1,
      ...(encoder.rotateDirection ? { rotateDirection: encoder.rotateDirection } : {}),
      ...(Number.isInteger(encoder.brightnessStep) ? { brightnessStep: encoder.brightnessStep } : {}),
    },
    previous: reported.previous,
    next: reported.next,
    blackout: reported.blackout,
    ...(pin(reported.brightnessAnalog) ? { brightness: reported.brightnessAnalog } : {}),
    statusLed: reported.statusLed,
  };
}

export function reconstructInstalledCardState({ skeleton = {}, patterns = null, zones = null, cardId = '', firmwareInfo = null } = {}) {
  const cardControlPins = controlPinsFromCardReport(firmwareInfo?.controls);
  const installedPatterns = Array.isArray(patterns?.patterns) ? patterns.patterns : [];
  const installedZones = Array.isArray(zones?.zones) ? zones.zones : [];
  const alignedSkeleton = alignSkeletonToInstalledZones(skeleton, installedZones);
  const startupPatternId = String(zones?.startupPatternId || installedZones[0]?.patternId || installedPatterns[0]?.id || 'aurora');
  const startupZone = installedZones.find(zone => zone?.patternId === startupPatternId) || installedZones[0] || {};
  const sectionTargets = deriveSectionTargets({ strips: alignedSkeleton.strips, patchBoard: alignedSkeleton.patchBoard, wiring: alignedSkeleton.wiring });
  let currentPatchBoard = alignedSkeleton.patchBoard;
  for (const target of sectionTargets) {
    if (target.kind !== 'section') continue;
    const zone = installedZones.find(candidate => candidate?.id === target.zoneId);
    if (!zone) continue;
    currentPatchBoard = applyLookToPatchBoard({
      patchBoard: currentPatchBoard,
      strips: alignedSkeleton.strips,
      targetId: target.patchId || target.id,
      look: visualLookFromZone(zone, startupPatternId),
    });
  }
  const lookIdByPatternId = new Map();
  const usedLookIds = new Set();
  for (const pattern of installedPatterns) {
    const baseId = importedLookId(pattern.id);
    let lookId = baseId;
    for (let suffix = 2; usedLookIds.has(lookId); suffix += 1) lookId = `${baseId}-${suffix}`;
    usedLookIds.add(lookId);
    lookIdByPatternId.set(pattern.id, lookId);
  }
  const looks = installedPatterns.map(pattern => {
    let nativeRecipe = null;
    try { nativeRecipe = normalizeStoredNativeColorJourney(pattern.nativeRecipe); } catch { nativeRecipe = null; }
    return ({
      id: lookIdByPatternId.get(pattern.id),
      type: 'compound',
      label: pattern.label || pattern.id,
      defaultLook: visualLookFromZone(pattern.zones?.[0], pattern.runtimePatternId || pattern.id || startupPatternId),
      sectionLooks: cardSectionLooks(pattern.zones, installedZones, sectionTargets, pattern.runtimePatternId || pattern.id || startupPatternId),
      ...(nativeRecipe ? {
        nativeRecipe,
        nativeRecipeLayoutKey: colorJourneyLayoutKey(alignedSkeleton),
        patternLabRecipe: patternLabRecipeFromNativeColorJourney(nativeRecipe, {
          id: `readback-${pattern.id}`,
          name: pattern.label || pattern.id,
          strips: alignedSkeleton.strips,
          wiring: alignedSkeleton.wiring,
        }),
      } : {}),
      updatedAt: 0,
    });
  });
  const playlist = installedPatterns.map((pattern, index) => ({
    id: pattern.id,
    type: 'combo',
    lookId: lookIdByPatternId.get(pattern.id),
    label: pattern.label || pattern.id,
    enabled: true,
    createdAt: index,
  }));
  return {
    ...alignedSkeleton,
    patchBoard: currentPatchBoard,
    // Defect C1b: this reconstruction is real evidence of what the card is
    // currently playing, but it is NOT an editable copy of the artwork that
    // produced it — see projectCopyLabel.js's `projectCopyKind`, the one
    // place this marker is read back into a display label. `at` is a plain
    // timestamp (not itself load-bearing for the label), kept for any future
    // "reconstructed N minutes ago" copy. `cardPartialOrigin` is the one
    // construction of this shape (F7) — `projectSkeletonFromCardStatus` in
    // discoveryCommit.js stamps the same marker for the automatic
    // adopt-wiring shortcut, so both paths must agree exactly.
    origin: cardPartialOrigin(cardId),
    devices: {
      standaloneController: {
        defaultLook: visualLookFromZone(startupZone, startupPatternId),
        activeLookId: lookIdByPatternId.get(patterns?.currentId || startupPatternId) || '',
        looks,
        playlist,
        controls: {
          ...cardControlPins,
          encoder: { ...cardControlPins.encoder, patternCycleIds: looks.map(look => look.defaultLook.patternId) },
        },
      },
    },
  };
}

// Reconstruct the verified card's geometry and complete look list. A switch
// away from editable work saves it first, then rechecks the card's live project.
async function runReconstructStrategy(deps, params = {}) {
  const { context, io, actions } = deps;
  const cardLink = context.cardLink;
  const readHost = cardLink?.host || context.cardHost || '';
  const requestContext = {
    host: normalizeCardHost(readHost),
    cardId: String(cardLink?.card?.id || cardLink?.readiness?.cardId || '').trim(),
    firmwareVersion: String(cardLink?.card?.firmwareVersion || '').trim(),
    buildId: String(cardLink?.card?.buildId || '').trim(),
    bootId: String(cardLink?.validatedBootId || cardLink?.readiness?.bootId || '').trim(),
    operationGeneration: Number(cardLink?.operationGeneration || 0),
    revalidationGeneration: Number(cardLink?.revalidationGeneration || 0),
    projectGeneration: context.projectGeneration,
    workspaceFingerprint: cardProjectFingerprint(context.currentProject),
  };
  const projectIdentity = value => {
    const source = value?.readiness || value || {};
    const revision = source.projectRevision;
    return {
      id: String(source.projectId || source.piece?.id || '').trim(),
      revision: revision == null || revision === '' ? null : Number(revision),
      fingerprint: String(source.projectFingerprint || '').trim().toLowerCase(),
    };
  };
  const sameKnownProject = (expectedValue, actualValue) => {
    const expected = projectIdentity(expectedValue);
    const actual = projectIdentity(actualValue);
    return !(expected.id && actual.id && expected.id !== actual.id)
      && !(Number.isSafeInteger(expected.revision) && Number.isSafeInteger(actual.revision)
        && expected.revision !== actual.revision)
      && !(expected.fingerprint && actual.fingerprint && expected.fingerprint !== actual.fingerprint);
  };
  const contextFrom = (link, latest = {}, workspace = false) => ({
    host: normalizeCardHost(link?.host || latest.cardHost || context.cardHost),
    cardId: String(link?.card?.id || link?.readiness?.cardId || '').trim(),
    firmwareVersion: String(link?.card?.firmwareVersion || '').trim(),
    buildId: String(link?.card?.buildId || '').trim(),
    bootId: String(link?.validatedBootId || link?.readiness?.bootId || '').trim(),
    operationGeneration: Number(link?.operationGeneration || 0),
    revalidationGeneration: Number(link?.revalidationGeneration || 0),
    ...(workspace ? {
      projectGeneration: latest.projectGeneration,
      workspaceFingerprint: cardProjectFingerprint(latest.currentProject),
    } : {}),
  });
  const contextIsCurrent = status => {
    if (typeof params.isCurrent === 'function' && !params.isCurrent()) return false;
    const latest = deps.getLatestContext?.();
    if (latest) {
      if (latest.ready === false
        || !sameCardResolutionContext(requestContext, contextFrom(latest.cardLink, latest, true))) return false;
    }
    const sharedLink = deps.getSharedCardLink?.();
    if (sharedLink && (sharedLink.state || sharedLink.card || sharedLink.readiness)) {
      if (deps.isCardLinkConnected && !deps.isCardLinkConnected(sharedLink)) return false;
      if (!sameCardResolutionContext(requestContext, contextFrom(sharedLink), { workspace: false })) return false;
    }
    if (params.projectMarker && typeof params.isProjectLifecycleMarkerCurrent === 'function'
      && !params.isProjectLifecycleMarkerCurrent(params.projectMarker)) return false;
    if (status?.cardId && requestContext.cardId && String(status.cardId).trim() !== requestContext.cardId) return false;
    if (status?.bootId && requestContext.bootId && String(status.bootId).trim() !== requestContext.bootId) return false;
    // The status snapshot names what this reconstruction is adopting. If the
    // shared link has since observed a different installed project, do not
    // stamp the older read as current just because the physical card is same.
    if (status && latest?.cardLink?.readiness && !sameKnownProject(status, latest.cardLink.readiness)) return false;
    if (status && sharedLink?.readiness && !sameKnownProject(status, sharedLink.readiness)) return false;
    return true;
  };
  const cancelled = status => ({ ok: false, reason: 'cancelled', status });
  let status = params.initialStatus || null;
  try {
    status = await io.readCardStatusEnvelope({ host: readHost, transport: cardLink?.transport });
    if (!contextIsCurrent(status)) return cancelled(status);
    if ((!Array.isArray(status?.outputs) || !status.outputs.length) && params.allowDirectRetry) {
      if (!contextIsCurrent(status)) return cancelled(status);
      status = await io.readCardStatusEnvelope({ host: readHost, transport: 'direct' });
    }
    if (!contextIsCurrent(status)) return cancelled(status);
    params.onStatus?.(status);
  } catch {
    // A recently completed background read is still authoritative. The
    // readiness summary is intentionally last because it may omit geometry.
    status = status || cardLink?.readiness || null;
  }
  if (!contextIsCurrent(status)) return cancelled(status);
  // F27: `io.readCardPatternsFromCard` / `io.readCardZonesFromCard` are handed
  // to Promise.allSettled, which only catches a REJECTED promise — a
  // SYNCHRONOUS throw while building this array (before allSettled ever runs)
  // escapes uncaught, as does a throw from `projectSkeletonFromCardStatus`.
  // Either one used to abort the whole strategy with zero network calls and
  // zero status, and the caller's `await` on this function then rejected with
  // nothing for `startFromCard` to report. Both now resolve to a reported
  // failure like every other exit from this strategy.
  let patterns;
  let zones;
  let firmwareInfo;
  let skeleton;
  let installedState;
  try {
    // The look list is read first and alone. The card's web server answers
    // one request at a time between light frames, so a look list sent beside
    // zones and firmware-info waits behind them: the bench card answered it
    // in ~100 ms direct but 1,406 ms inside Studio's three-way read (L1). A
    // slow card then gets the same allowance and retries as every other read
    // (CARD_READ_RETRY): the look list is the largest thing the card sends.
    const [lookRead] = await Promise.allSettled([
      withCardReadRetry(() => io.readCardPatternsFromCard({ host: readHost, timeoutMs: CARD_READ_RETRY.timeoutMs }), io.patternReadRetry || {}),
    ]);
    const rest = await Promise.allSettled([
      io.readCardZonesFromCard({ host: readHost }),
      // Optional: older callers and legacy cards adopt without it.
      io.readCardFirmwareInfoEnvelope
        ? io.readCardFirmwareInfoEnvelope({ host: readHost, transport: cardLink?.transport })
        : Promise.resolve(null),
    ]);
    installedState = [lookRead, ...rest];
    patterns = installedState[0].status === 'fulfilled' ? installedState[0].value : null;
    zones = installedState[1].status === 'fulfilled' ? installedState[1].value : null;
    firmwareInfo = installedState[2].status === 'fulfilled' ? installedState[2].value : null;
    skeleton = projectSkeletonFromCardStatus(status || {});
  } catch (error) {
    return { ok: false, reason: '', error, status };
  }
  if (!skeleton.strips.length) {
    return { ok: false, reason: 'no-geometry', status };
  }
  // L1: never adopt a partial project. Without the look list the project is
  // rebuilt from the status skeleton alone (one look), and the next save sends
  // that one look and wipes the rest off the card. A card whose looks cannot
  // be read whole (too large, too late, refused) opens nothing.
  // The card also says how many looks it holds (firmware-info lookCount); a
  // list shorter than that is partial too.
  const cardLookCount = Number(firmwareInfo?.lookCount);
  const readLookCount = Array.isArray(patterns?.patterns)
    ? patterns.patterns.filter(entry => String(entry?.id || '') !== 'blackout').length : -1;
  const unreadCardId = String(status?.cardId || cardLink?.card?.id || '').trim();
  if (installedState?.[0]?.status !== 'fulfilled' || readLookCount < 0
    || (Number.isInteger(cardLookCount) && cardLookCount > readLookCount)) {
    noteCardLooksUnreadable(unreadCardId);
    return { ok: false, reason: 'looks-unreadable', message: LOOKS_UNREADABLE_MESSAGE, error: installedState?.[0]?.reason || null, status };
  }
  noteCardLooksReadWhole(unreadCardId);
  const reconstructionCardId = String(status?.cardId || cardLink?.card?.id || '').trim();
  try {
    if (!contextIsCurrent(status)) return cancelled(status);
    let savedSnapshot;
    if (params.preserveCurrentProject) {
      let saved;
      try {
        saved = await actions.saveBeforeCardProjectSwitch?.();
      } catch {
        saved = { ok: false, reason: 'authoritative-save-failed' };
      }
      if (!saved?.ok || !saved.snapshot) {
        return { ok: false, reason: 'save-before-adoption', message: projectSwitchSaveFailureMessage(saved?.reason), status };
      }
      savedSnapshot = saved.snapshot;
    }
    const canApply = () => contextIsCurrent(status) && (!savedSnapshot
      || actions.isProjectSwitchSnapshotCurrent?.(savedSnapshot) === true);
    if (!canApply()) return cancelled(status);

    if (savedSnapshot) {
      const fresh = await io.readCardStatusEnvelope({ host: readHost, transport: cardLink?.transport });
      const expected = projectIdentity(status);
      const actual = projectIdentity(fresh);
      if (!canApply() || !contextIsCurrent(fresh)
        || fresh?.cardId !== status?.cardId || fresh?.bootId !== status?.bootId
        || actual.id !== expected.id || actual.revision !== expected.revision || actual.fingerprint !== expected.fingerprint) {
        return cancelled(status);
      }
    }
    const applied = await actions.applyCardParts(
      reconstructInstalledCardState({ skeleton, patterns, zones, cardId: reconstructionCardId, firmwareInfo }),
      status,
      { canApply },
    );
    if (!applied?.ok) return { ok: false, reason: applied?.reason, message: applied?.message, status };
    return { ok: true, status };
  } catch (error) {
    return { ok: false, reason: '', error, status };
  }
}

async function runResolvedStrategy(deps, {
  probeOnly = false,
  selectionKey = '',
  autoIntent = '',
  probeSignature = '',
} = {}) {
  const { context, io, actions, authorization, ui, flight } = deps;
  const {
    cardLink,
    cardHost,
    currentProject,
    projectGeneration,
    activeCloudProjects = [],
    browserProjects = [],
    ready,
  } = context;
  if (!ready) return;
  if (flight.inFlight.current) {
    if (probeSignature) {
      flight.pendingProbe.current = { probeOnly, autoIntent, probeSignature };
    }
    return;
  }
  flight.inFlight.current = true;
  if (probeSignature) {
    flight.probeSignature.current = probeSignature;
    if (flight.pendingProbe.current?.probeSignature === probeSignature) {
      flight.pendingProbe.current = null;
    }
  }
  ui.report({ status: 'loading', message: 'Reading the exact project installed on this card…' });
  let replacementCommitted = false;
  let associationHandoffFailed = false;
  let replacementCloudSessionLost = false;
  // Only a run that is going to REPLACE the open project revokes the existing
  // card-edit grant. A probe is Studio looking around by itself, on a schedule
  // the owner never asked for, and it used to clear the grant up front and
  // re-issue nothing — the probe path returns before the authorize step. So
  // merely opening Card Home silently revoked card-edit authority, and any
  // owner whose authority had not yet been written into a verified
  // installation record could not get it back (Patterns re-derives it only
  // from `installation.verified === true`).
  //
  // Nothing is weakened by keeping it: a grant is bound to the exact card,
  // project, fingerprint and generation, and `readCurrent` in
  // cardEditAuthorization.js re-checks that binding exactly on every use and
  // drops the grant on TTL. A grant that no longer matches is already inert,
  // so clearing it eagerly bought no safety and cost the owner real authority.
  if (!probeOnly) authorization.clearCardEditAuthorization();
  try {
    const requestContext = {
      host: normalizeCardHost(cardLink?.host || cardHost),
      cardId: String(cardLink?.card?.id || '').trim(),
      firmwareVersion: String(cardLink?.card?.firmwareVersion || '').trim(),
      buildId: String(cardLink?.card?.buildId || '').trim(),
      bootId: String(cardLink?.validatedBootId || cardLink?.readiness?.bootId || '').trim(),
      operationGeneration: Number(cardLink?.operationGeneration || 0),
      revalidationGeneration: Number(cardLink?.revalidationGeneration || 0),
      projectGeneration,
      workspaceFingerprint: cardProjectFingerprint(currentProject),
    };
    const assertContextCurrent = ({ workspace = true } = {}) => {
      const latest = deps.getLatestContext() || {};
      const latestLink = latest.cardLink || {};
      const sharedLink = deps.getSharedCardLink();
      const contextFrom = (link, includeWorkspace = false) => ({
        host: normalizeCardHost(link.host || cardHost),
        cardId: String(link.card?.id || '').trim(),
        firmwareVersion: String(link.card?.firmwareVersion || '').trim(),
        buildId: String(link.card?.buildId || '').trim(),
        bootId: String(link.validatedBootId || link.readiness?.bootId || '').trim(),
        operationGeneration: Number(link.operationGeneration || 0),
        revalidationGeneration: Number(link.revalidationGeneration || 0),
        ...(includeWorkspace ? {
          projectGeneration: latest.projectGeneration,
          workspaceFingerprint: cardProjectFingerprint(latest.currentProject),
        } : {}),
      });
      if (!latest.ready
        || !sameCardResolutionContext(requestContext, contextFrom(latestLink, true), { workspace })
        || (sharedLink.card?.id && (
          !deps.isCardLinkConnected(sharedLink)
          || !sameCardResolutionContext(requestContext, contextFrom(sharedLink), { workspace: false })
        ))) {
        throw new Error('The card or open Studio project changed while resolving. Nothing was replaced.');
      }
    };
    const readExactCardSnapshot = async (expectedEvidence = null, { workspace = true } = {}) => {
      const [evidence, status] = await Promise.all([
        io.readCardProjectEvidence({ host: requestContext.host, transport: cardLink?.transport }),
        io.readCardStatusEnvelope({ host: requestContext.host, transport: cardLink?.transport }),
      ]);
      const exactReadiness = classifyCardReadiness(status, {
        expectedCard: {
          id: requestContext.cardId,
          firmwareVersion: requestContext.firmwareVersion,
          buildId: requestContext.buildId,
        },
        previousBootId: requestContext.bootId,
      });
      if (!requestContext.cardId
        || exactReadiness.patternAccess !== 'ready'
        || evidence.cardId !== requestContext.cardId
        || (requestContext.firmwareVersion && evidence.firmwareVersion !== requestContext.firmwareVersion)
        || (requestContext.buildId && evidence.buildId !== requestContext.buildId)) {
        throw new Error('The exact card is no longer Ready. Nothing was replaced.');
      }
      if (expectedEvidence && !sameCardProjectEvidence(expectedEvidence, evidence)) {
        throw new Error('The project installed on the card changed while Studio was resolving it. Nothing was replaced.');
      }
      assertContextCurrent({ workspace });
      return evidence;
    };
    const evidence = await readExactCardSnapshot();
    const authorizeResolvedProject = (project, generation, signedProductionProject = null) => {
      // Bind the installed project id from the STATUS envelope, because that
      // is the only payload Patterns can see when it claims this
      // authorization. Binding it from /api/firmware-info instead — which
      // carries the same id under `piece.id` — issued authorizations that
      // Patterns could never claim on firmware that predates `projectId` on
      // /api/status, and the handoff looped rather than opening.
      const statusProjectId = installedProjectIdFromCardStatus(cardLink?.readiness);
      if (!statusProjectId) {
        throw new Error('This card’s firmware does not report which project is installed, so Studio cannot open Patterns against it. Update the card from Install or update, then try again.');
      }
      if (evidence.projectId && evidence.projectId !== statusProjectId) {
        throw new Error('The card reported two different installed projects while Studio was resolving it. Nothing was opened in Patterns.');
      }
      const binding = {
        intent: authorization.getCardEditIntent(),
        cardId: evidence.cardId,
        firmwareVersion: evidence.firmwareVersion,
        buildId: evidence.buildId,
        bootId: requestContext.bootId,
        installedProjectId: statusProjectId,
        installedProjectFingerprint: evidence.projectFingerprint,
        studioProjectId: project?.id,
        studioProjectFingerprint: reconcileCardProjectFingerprint(
          cardProjectFingerprintVariants(project, connectedCardCapabilities(cardLink)),
          evidence.projectFingerprint,
        ),
        projectGeneration: generation,
      };
      const issued = signedProductionProject
        ? authorization.issueSignedProductionCardEditAuthorization(binding, signedProductionProject)
        : authorization.issueCardEditAuthorization(binding);
      if (!issued) {
        throw new Error('Studio could not authorize this exact card and project for Pattern commands. Nothing was opened in Patterns.');
      }
      // A fresh grant supersedes an earlier failed claim: whatever went
      // wrong last time, this card and this project are authorized now.
      authorization.clearAbandonedCardEditIntent();
    };

    const productionJobs = [];
    if (evidence.productionJobId || evidence.productionJobDigest) {
      const index = await io.loadProductionJobIndex();
      const entry = index.jobs.find(candidate => candidate.jobId === evidence.productionJobId);
      if (!entry || entry.digest !== evidence.productionJobDigest) {
        throw new Error('No verified production project matches the exact job digest reported by this card.');
      }
      productionJobs.push(await io.loadProductionJobFromIndexEntry(entry));
    }

    // Resolve sources in priority order. In particular, an already-open
    // exact project must remain usable when the online library is offline.
    let resolved = resolveCardProject({
      evidence,
      currentProject,
      productionJobs,
    });
    if (resolved.status === 'none') {
      const cloudMetadata = activeCloudProjects.filter(project => (
        cardProjectId(project?.embeddedProjectId) === cardProjectId(evidence.projectId)
      ));
      const cloudProjects = io.readCloudProject
        ? await Promise.all(cloudMetadata.map(async metadata => ({
            ...metadata,
            ...(await io.readCloudProject(metadata.id)),
          })))
        : [];
      const freshBrowserProjects = io.readBrowserProjects?.() || browserProjects;
      resolved = resolveCardProject({ evidence, cloudProjects, browserProjects: freshBrowserProjects });
    }
    // Source discovery may include production package fetches and multiple
    // cloud reads. Do not publish an offer/ambiguity from that stale window.
    await readExactCardSnapshot(evidence);
    if (resolved.status === 'ambiguous') {
      if (!selectionKey) {
        ui.report({
          status: 'ambiguous',
          message: 'More than one exact active match was found. Choose the project to load; Studio will verify it again before replacing anything.',
          matches: resolved.matches,
        });
        return;
      }
      resolved = resolved.matches.find(match => resolvedMatchKey(match) === selectionKey);
      if (!resolved) throw new Error('The selected exact match changed. Nothing was replaced.');
    }
    if (resolved.status !== 'match') {
      throw new Error('No active Studio project exactly matches the project identity on this card.');
    }
    if (selectionKey && resolvedMatchKey(resolved) !== selectionKey) {
      throw new Error('The selected exact match changed. Nothing was replaced.');
    }
    if (probeOnly) {
      ui.report({
        status: 'offer',
        message: 'Exact match found: loading it saves the current workspace, then continues to Patterns.',
        selectionKey: resolvedMatchKey(resolved),
        matchLabel: describeResolvedCardProject(resolved),
      });
      return;
    }
    if (autoIntent && resolved.source !== 'current') {
      ui.report({
        status: 'offer',
        message: 'Exact match found: loading it saves the current workspace before Studio opens the card project.',
        selectionKey: resolvedMatchKey(resolved),
        matchLabel: describeResolvedCardProject(resolved),
      });
      return;
    }
    if (resolved.source === 'current') {
      await readExactCardSnapshot(evidence);
      if (autoIntent && authorization.getCardEditIntent() !== autoIntent) {
        throw new Error('The requested pattern or look changed while Studio was resolving the card. Nothing was opened.');
      }
      authorizeResolvedProject(resolved.project, projectGeneration);
      ui.openPatterns();
      return;
    }

    ui.report({ status: 'saving', message: 'Saving current project…' });
    let savedCurrent;
    try {
      savedCurrent = await actions.saveBeforeCardProjectSwitch?.();
    } catch {
      savedCurrent = { ok: false, reason: 'authoritative-save-failed' };
    }
    if (!savedCurrent?.ok) {
      throw new Error(projectSwitchSaveFailureMessage(savedCurrent?.reason));
    }
    const assertSavedProjectStillCurrent = () => {
      if (!savedCurrent.snapshot
        || actions.isProjectSwitchSnapshotCurrent?.(savedCurrent.snapshot) !== true) {
        throw new Error(projectSwitchSaveFailureMessage('workspace-changed'));
      }
    };
    assertSavedProjectStillCurrent();
    await readExactCardSnapshot(evidence);
    assertSavedProjectStillCurrent();

    if (resolved.source === 'cloud') {
      const result = await actions.openMatchingCardProject?.(resolved.remoteId, evidence, {
        expectedRevision: resolved.candidate?.revision,
        currentProjectSaved: true,
        beforeMutation: async () => {
          await readExactCardSnapshot(evidence);
          assertSavedProjectStillCurrent();
        },
      });
      if (!result?.ok) {
        if (result?.replacementCommitted === true) {
          replacementCommitted = true;
          const associationResult = await actions.onMatchedProjectLoaded?.({
            source: 'unassociated',
            remoteId: resolved.remoteId,
          });
          if (!associationResult?.ok) {
            associationHandoffFailed = true;
            throw new Error(projectSwitchSaveFailureMessage('association-handoff-failed'));
          }
          replacementCloudSessionLost = true;
          throw new Error('The online project was loaded, but the session changed before Studio could associate it.');
        }
        throw new Error(result?.reason === 'precondition-changed'
          ? 'The card or current project changed after saving. Your current project is still open; retry.'
          : result?.reason === 'cancelled'
            ? 'The current Studio project was kept.'
            : 'The active online project changed or was archived before Studio could open it. Nothing was opened in Patterns.');
      }
      replacementCommitted = true;
      const associationResult = await actions.onMatchedProjectLoaded?.({
        source: 'cloud',
        remoteId: resolved.remoteId,
      });
      if (!associationResult?.ok) {
        associationHandoffFailed = true;
        throw new Error(projectSwitchSaveFailureMessage('association-handoff-failed'));
      }
      const verifiedEvidence = await readExactCardSnapshot(evidence, { workspace: false });
      const installed = actions.onMatchedProjectVerified?.({ evidence: verifiedEvidence, expectedMarker: result.marker });
      if (installed?.ok !== true) {
        throw new Error('The matching project loaded, but Studio could not bind its exact installed revision. Controls remain paused.');
      }
      authorizeResolvedProject(resolved.project, projectGeneration + 1);
      ui.openPatterns();
      return;
    }
    let revalidated = null;
    if (resolved.source === 'browser') {
      revalidated = resolveCardProject({
        evidence,
        browserProjects: io.readBrowserProjects?.() || [],
      });
    } else if (resolved.source === 'production') {
      const freshIndex = await io.loadProductionJobIndex();
      const freshEntry = freshIndex.jobs.find(candidate => candidate.jobId === evidence.productionJobId);
      const freshJobs = freshEntry?.digest === evidence.productionJobDigest
        ? [await io.loadProductionJobFromIndexEntry(freshEntry)]
        : [];
      revalidated = resolveCardProject({ evidence, productionJobs: freshJobs });
    }
    if (revalidated?.status !== 'match' || resolvedMatchKey(revalidated) !== resolvedMatchKey(resolved)) {
      throw new Error('The selected project changed while Studio was saving the current project. Nothing was replaced.');
    }
    resolved = revalidated;
    if (resolved.source === 'production') {
      // The index and signed package were both reread after confirmation;
      // bind their result to one last exact live card/workspace snapshot.
      await readExactCardSnapshot(evidence);
    }
    assertSavedProjectStillCurrent();

    let studioProject = resolved.project;
    if (resolved.source === 'production') {
      const snapshot = resolved.candidate.project.restoreSnapshot;
      const defaults = createDefaultProject();
      studioProject = {
        ...defaults,
        id: snapshot.id,
        name: snapshot.name,
        layout: { ...defaults.layout, ...snapshot.layout, starterPending: false },
        devices: { ...defaults.devices, ...snapshot.devices },
      };
    }
    const result = await actions.replaceProject(studioProject, { confirmDiscard: () => true });
    if (!result.ok) {
      ui.report({
        status: result.reason === 'cancelled' ? 'idle' : 'error',
        message: result.reason === 'cancelled' ? 'The current Studio project was kept.' : 'The matching card project could not be opened.',
      });
      return;
    }
    replacementCommitted = true;
    const associationResult = await actions.onMatchedProjectLoaded?.({
      source: resolved.source,
      expectedMarker: result.marker,
      recordId: resolved.recordId,
      recordSnapshot: resolved.source === 'browser'
        ? { recordId: resolved.recordId, record: resolved.candidate }
        : null,
      remoteId: resolved.remoteId,
    });
    if (!associationResult?.ok) {
      associationHandoffFailed = true;
      throw new Error(projectSwitchSaveFailureMessage('association-handoff-failed'));
    }
    const verifiedEvidence = await readExactCardSnapshot(evidence, { workspace: false });
    const installed = actions.onMatchedProjectVerified?.({ evidence: verifiedEvidence, expectedMarker: result.marker });
    if (installed?.ok !== true) {
      throw new Error('The matching project loaded, but Studio could not bind its exact installed revision. Controls remain paused.');
    }
    authorizeResolvedProject(studioProject, projectGeneration + 1, resolved.source === 'production' ? {
      jobId: resolved.candidate.jobId,
      jobDigest: resolved.candidate.digest,
      projectId: resolved.candidate.project.id,
      projectFingerprint: resolved.candidate.project.fingerprint,
    } : null);
    ui.openPatterns();
  } catch (error) {
    ui.report({
      status: 'error',
      message: associationHandoffFailed
        ? 'The matching project was loaded and your previous project was saved, but Studio could not establish a safe save destination for the loaded project. Saving is blocked; open another project or retry after browser storage is available.'
        : replacementCloudSessionLost
          ? 'The matching online project was loaded and your previous project was saved, but your session changed before Studio could associate the loaded project. Sign in again before saving online.'
        : replacementCommitted
        ? 'The matching project was loaded and your previous project was saved, but Studio could not complete the final card check. Reconnect the card before changing patterns.'
        : error?.message || 'The matching card project could not be loaded.',
    });
  } finally {
    flight.inFlight.current = false;
    const pendingProbe = flight.pendingProbe.current;
    if (pendingProbe && pendingProbe.probeSignature !== flight.probeSignature.current) {
      flight.pendingProbe.current = null;
      deps.requestProbe?.();
    }
  }
}

export async function guardedResolutionRun(deps, params = {}) {
  const strategy = params.strategy || 'resolved';
  if (strategy === 'reconstruct') return runReconstructStrategy(deps, params);
  return runResolvedStrategy(deps, { ...params, probeOnly: strategy === 'probe' });
}
