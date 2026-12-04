import { readCardOutputCapabilities } from './cardHardwareContract.js';
import { cardNameFromStatus, supportsCardName, supportsCardNameBridge } from './cardNameRules.js';

export const CARD_READINESS_CONTRACT_VERSION = 1;

function cleanText(value, maxLength) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function explicitBoolean(value) {
  return typeof value === 'boolean' ? value : null;
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function nonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function hasBoundedText(value, maxLength) {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  return text.length > 0 && text.length <= maxLength;
}

// The one place the installed project id is read out of a card status
// envelope. Both ends of a card-edit authorization must derive it the same
// way: the card screen issues the binding, and Patterns re-derives it to claim
// that binding. They used to read it from different payloads — the card from
// /api/firmware-info, which carries `piece.id`, and Patterns from the status
// envelope, which carries `projectId` and no `piece.id` at all. Firmware only
// began sending `projectId` on /api/status in 2026-08, so against a card
// flashed before that the card issued an authorization Patterns could never
// claim, and the handoff looped instead of opening.
export function installedProjectIdFromCardStatus(raw = {}) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return cleanText(source.projectId ?? source.piece?.id, 128);
}

// The timed-playlist status block the firmware adds to /api/status:
// { configured, playing, entryIndex, entryCount, patternId, remainingSeconds }.
// Never invented: a card that omits `playlist` entirely (firmware from before
// F2) reports `configured: false` and every other field at its empty default,
// which the Playlist screen reads as "not on the card yet" rather than a
// stale or guessed state.
function normalizeCardPlaylistStatus(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const entryCount = nonNegativeInteger(source.entryCount) ?? 0;
  const rawEntryIndex = nonNegativeInteger(source.entryIndex);
  // An index the card reports past its own entryCount cannot be trusted —
  // null (unknown), never clamped into a wrong-but-plausible position.
  const entryIndex = rawEntryIndex !== null && entryCount > 0 && rawEntryIndex < entryCount ? rawEntryIndex : null;
  return Object.freeze({
    configured: source.configured === true,
    playing: source.playing === true,
    entryIndex,
    entryCount,
    patternId: cleanText(source.patternId, 96),
    remainingSeconds: nonNegativeInteger(source.remainingSeconds),
  });
}

export function normalizeCardReadiness(raw = {}) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const app = cleanText(source.app, 32);
  const cardId = cleanText(source.cardId ?? source.id, 64);
  const firmwareVersion = cleanText(source.firmwareVersion, 48);
  const buildId = cleanText(source.buildId, 96);
  // The comparable half of the card's firmware identity — LW_BUILD_NUMBER, on
  // /api/status and /api/firmware-info alike. It was omitted here while
  // firmwareVersion and buildId were normalized, so anything re-learning a
  // card's firmware from a readiness envelope could carry only two of the three
  // fields forward and left the third still describing the previous build.
  // 0 means the card predates numbered builds or is a bench build, exactly as
  // `normalizeCardIdentity` reports it.
  const buildNumber = Number.isSafeInteger(Number(source.buildNumber)) && Number(source.buildNumber) > 0
    ? Number(source.buildNumber)
    : 0;
  const bootId = cleanText(source.bootId, 96);
  const runtimePhase = cleanText(source.runtimePhase, 32).toLowerCase();
  const mode = cleanText(source.mode, 32).toLowerCase();
  const runtimeSource = cleanText(source.source ?? source.runtimeSource, 32).toLowerCase();
  const projectId = installedProjectIdFromCardStatus(source);
  const projectFingerprint = cleanText(source.projectFingerprint, 64).toLowerCase();
  // The third leg of the installed-project identity the firmware publishes
  // alongside projectId/projectFingerprint. It was omitted here while the other
  // two were normalized, so every consumer reading identity off the normalized
  // envelope silently lost `exactRevision` and could never conclude the card
  // holds the open project. Null when the card did not say — never 0, which is
  // a real revision a card can legitimately report.
  const projectRevision = nonNegativeInteger(source.projectRevision);
  const contractVersion = Number.isSafeInteger(source.provisioningContractVersion)
    ? source.provisioningContractVersion
    : null;
  const contractSupported = contractVersion === CARD_READINESS_CONTRACT_VERSION;
  const limits = source.limits && typeof source.limits === 'object' ? source.limits : {};
  const capacity = source.capacity && typeof source.capacity === 'object' ? source.capacity : {};
  const pixelCapacity = source.pixelCapacity && typeof source.pixelCapacity === 'object'
    ? source.pixelCapacity
    : {};
  const outputInitialization = source.outputInitialization && typeof source.outputInitialization === 'object'
    ? source.outputInitialization
    : {};
  // The firmware publishes this as `safeMode` on both /api/status and
  // /api/firmware-info (runtimeSafeModeActive, LightweaverRuntimeApi.h). Cards
  // flashed before that omit it entirely, and their silence must keep
  // classifying exactly as it did — see the note on `safeMode` below.
  const safeModeClaim = source.safeMode;
  const rawCardId = source.cardId ?? source.id;
  const identityValid = app === 'Lightweaver'
    && hasBoundedText(rawCardId, 64)
    && /^lw-[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(cardId)
    && hasBoundedText(source.firmwareVersion, 48)
    && hasBoundedText(source.buildId, 96);

  return Object.freeze({
    app,
    provisioningContractVersion: contractVersion,
    contractVersion,
    contractSupported,
    identityValid,
    cardId,
    firmwareVersion,
    buildId,
    buildNumber,
    bootId,
    runtimePhase,
    mode,
    source: runtimeSource,
    outputs: Array.isArray(source.outputs) && source.outputs.length <= 16 ? source.outputs.map(output => ({
      id: cleanText(output?.id, 64), pin: nonNegativeInteger(output?.pin ?? output?.gpio), pixels: positiveInteger(output?.pixels ?? output?.count),
      // The strip runs on this output, when the card says them. Only written
      // when present, so readiness from a card that does not keep its shape.
      ...(Array.isArray(output?.segments) && output.segments.length > 0 && output.segments.length <= 64
        ? { segments: output.segments.map(segment => ({
            id: cleanText(segment?.id, 64),
            count: nonNegativeInteger(segment?.count),
            direction: segment?.direction === 'reverse' ? 'reverse' : 'forward',
          })) }
        : {}),
    })) : null,
    currentPatternId: cleanText(source.currentPatternId, 96),
    outputSourceClass: cleanText(source.lwOutput?.sourceClass ?? source.outputSourceClass, 32),
    projectId,
    projectName: cleanText(source.projectName || source.piece?.name, 128),
    projectFingerprint,
    projectRevision,
    knownGoodProject: explicitBoolean(source.knownGoodProject),
    commandReady: explicitBoolean(source.commandReady),
    // Firmware updates have their own storage/transport eligibility. A blank
    // card may truthfully allow updates while command/playback remain locked;
    // a damaged store can explicitly refuse them without being mistaken for a
    // playable readiness failure.
    firmwareUpdateReady: explicitBoolean(source.firmwareUpdateReady),
    // Firmware 1.2.6+: nothing on the card needs touching. Written only when the
    // card says so, so readiness from an older card keeps exactly its old shape.
    ...(Number(source.capabilities?.ownerNoTouch) >= 1 ? { ownerNoTouch: true } : {}),
    // Firmware 1.2.21+: the card has a name of its own, apart from the project's.
    // Written only when the card advertises it, so an older card keeps its shape.
    ...(supportsCardName(source) ? {
      cardNameSupported: true,
      ...(supportsCardNameBridge(source) ? { cardNameBridgeSupported: true } : {}),
      ...(cardNameFromStatus(source) ? { cardName: cardNameFromStatus(source) } : {}),
    } : {}),
    // Firmware 1.3.2+: the card's own microphone (INMP441 on GPIO 39, 40, 42).
    // Written only when the card advertises it, so an older card keeps its shape.
    ...(Number(source.capabilities?.cardMic) >= 1 ? { cardMic: cardMicState(source.mic) } : {}),
    // Reported separately from `commandReady` by the firmware. Playback is
    // entirely on-card, so it stays admitted while the radio reassociates.
    // Firmware from before that split omits the field, which normalizes to
    // null and means "no separate claim" — never "not ready".
    playbackReady: explicitBoolean(source.playbackReady),
    outputReady: explicitBoolean(source.outputReady),
    // The card's OWN pixel ceiling, from the `limits` block both /api/status
    // (LightweaverStorage.cpp) and /api/firmware-info (main.cpp) publish. It is
    // not a constant across the field: a card flashed before LW_MAX_PIXELS was
    // raised still answers 1024, and a config built past what it answers comes
    // back refused. Null when the card did not say, so a caller falls back to
    // its own contract bound instead of quietly adopting this Studio build's
    // ceiling as if the card had claimed it.
    ...readCardOutputCapabilities(source),
    maxPixels: positiveInteger(limits.pixels),
    schemaMaxPixels: positiveInteger(pixelCapacity.schemaLimit)
      ?? positiveInteger(capacity.schemaMaxPixels)
      ?? positiveInteger(limits.pixels),
    requestedPixels: nonNegativeInteger(source.led?.pixels)
      ?? nonNegativeInteger(capacity.requestedPixels),
    allocatedPixels: positiveInteger(pixelCapacity.allocatedBoot)
      ?? positiveInteger(capacity.allocatedPixels),
    driverReady: explicitBoolean(source.outputDriverReady)
      ?? explicitBoolean(capacity.driverReady),
    projectOutputReady: explicitBoolean(source.projectOutputReady)
      ?? explicitBoolean(capacity.projectOutputReady),
    outputInitialization: Object.freeze({
      ok: explicitBoolean(outputInitialization.ok),
      code: cleanText(outputInitialization.code, 64),
      message: cleanText(outputInitialization.message, 192),
    }),
    // True only when the card explicitly says it booted safe defaults because
    // it could not READ a project it still holds (RuntimeLoadResult.safeMode,
    // LightweaverStorage.h — the same state /api/wiring/status already reports
    // as 'safe-mode'). Such a card publishes exactly the absence a freshly
    // erased one does, so this flag is the only thing that tells "nothing to
    // lose" apart from "the owner's artwork is still in NVS, just unread".
    // Absence is not damage: every card in the field today omits the field, and
    // its silence has to keep classifying exactly as it did before.
    safeMode: safeModeClaim === true,
    playlist: normalizeCardPlaylistStatus(source.playlist),
  });
}

function classifiedResult(state, normalized, reason, additions = {}) {
  const patternAccess = state === 'connected' ? 'ready' : state === 'blank' ? 'blank' : 'recovery';
  return Object.freeze({
    ...normalized,
    state,
    patternAccess,
    // Defaults to the command gate. Only the two terminal branches below —
    // reached after every contract, identity, blank, and boot check has
    // passed — may widen it, so an unexpected or unproven card is never
    // admitted for playback either.
    playbackAccess: patternAccess,
    connected: false,
    blank: null,
    reason,
    ...additions,
  });
}

// `identity-mismatch` covers three different findings, and only ONE of them
// means what callers were saying about it. `unexpected-card` is a genuinely
// different card id — the thing worth stopping for, because writing to it
// would be writing to someone else's piece. `unexpected-firmware-version` and
// `unexpected-firmware-build` are the SAME card id reporting firmware that
// differs from the note Studio wrote down, which happens every time a card is
// updated. Callers that treated all three the same told owners "A different
// Lightweaver card answered at this address" about the card in front of them.
const CARD_MIC_STATES = new Set(['off', 'pins-in-use', 'failed', 'starting', 'listening', 'absent']);

/** The card's microphone state from /api/status `mic`; anything unknown reads as 'off'. */
export function cardMicState(value) {
  return CARD_MIC_STATES.has(value) ? value : 'off';
}

export function isDifferentCardMismatch(readiness) {
  return readiness?.state === 'identity-mismatch' && readiness.reason === 'unexpected-card';
}

export function isStaleFirmwareMismatch(readiness) {
  return readiness?.state === 'identity-mismatch'
    && (readiness.reason === 'unexpected-firmware-version' || readiness.reason === 'unexpected-firmware-build');
}

export function classifyCardReadiness(raw = {}, {
  expectedCardId = '',
  expectedCard = null,
  previousBootId = '',
} = {}) {
  const normalized = normalizeCardReadiness(raw);
  if (!normalized.contractSupported) {
    return classifiedResult('checking', normalized, 'unsupported-contract');
  }
  if (!normalized.identityValid) {
    return classifiedResult('checking', normalized, 'identity-invalid');
  }
  if (
    normalized.knownGoodProject === null
    || normalized.commandReady === null
    || normalized.outputReady === null
    || !normalized.bootId
  ) {
    return classifiedResult('checking', normalized, 'evidence-incomplete');
  }
  const expected = cleanText(expectedCard?.id ?? expectedCard?.cardId ?? expectedCardId, 64);
  if (expected && normalized.cardId !== expected) {
    return classifiedResult('identity-mismatch', normalized, 'unexpected-card', {
      blank: null,
    });
  }
  const expectedFirmwareVersion = cleanText(expectedCard?.firmwareVersion, 48);
  if (expectedFirmwareVersion && normalized.firmwareVersion !== expectedFirmwareVersion) {
    return classifiedResult('identity-mismatch', normalized, 'unexpected-firmware-version');
  }
  const expectedBuildId = cleanText(expectedCard?.buildId, 96);
  if (expectedBuildId && normalized.buildId !== expectedBuildId) {
    return classifiedResult('identity-mismatch', normalized, 'unexpected-firmware-build');
  }
  // A safe-mode card still HOLDS the owner's project — the read failed, the
  // stored config did not vanish — but it reports the same absence an erased
  // card does (knownGoodProject false, defaults source, no project identity),
  // so the blank branch below would match it. Blank is the one classification
  // that unlocks strip discovery's one-shot config write, which the firmware
  // exempts from wiring staging precisely because a blank card has no layout to
  // protect. Letting a damaged card through would overwrite stored artwork with
  // the bench sentinel, with no probation and no warning. Recovery is the only
  // honest destination until somebody has looked at it.
  if (normalized.safeMode) {
    return classifiedResult('not-ready', normalized, 'safe-mode', {
      blank: false,
      // Playback is not a write. A card sitting on safe defaults can still be
      // lit, and refusing that would report a card as dead when it is only
      // unread.
      ...(normalized.playbackReady === true ? { playbackAccess: 'ready' } : {}),
    });
  }
  if (
    normalized.knownGoodProject === false
    && !normalized.projectId
    && !normalized.projectFingerprint
    && (normalized.mode === 'factory-flash' || normalized.source === 'defaults')
  ) {
    return classifiedResult('blank', normalized, 'factory', { blank: true });
  }
  const previousBoot = cleanText(previousBootId, 96);
  if (previousBoot && normalized.bootId !== previousBoot) {
    return classifiedResult('revalidating', normalized, 'boot-changed', { blank: false });
  }
  // Patterns, brightness, and scenes run entirely on-card, so the firmware
  // admits them through `playbackReady` rather than `commandReady`. While the
  // radio reassociates, a lit and healthy card reports commandReady=false and
  // runtimePhase='recovering' (both fold in the WiFi transition) but keeps
  // playbackReady=true — and its own /json/state, /api/control, frame, and
  // recover-lights handlers keep answering off exactly that flag. So the
  // command gate below still governs config, wiring, and credential writes,
  // while playback follows the card's separate claim.
  //
  // playbackReady=true already implies configValid, knownGoodProject,
  // outputReady, a serving web stack, and no local transition, so it is a
  // complete statement and needs no extra conditions here. Firmware without
  // the field reports null and falls through to the command gate unchanged.
  if (
    normalized.runtimePhase !== 'ready'
    || normalized.knownGoodProject !== true
    || !normalized.commandReady
    || !normalized.outputReady
  ) {
    return classifiedResult('not-ready', normalized, 'runtime-not-ready', {
      blank: false,
      ...(normalized.playbackReady === true ? { playbackAccess: 'ready' } : {}),
    });
  }
  return classifiedResult('connected', normalized, '', {
    connected: true,
    blank: false,
    // Never wider than the command gate: an explicit playback refusal still
    // stops playback even when the command gate is open.
    ...(normalized.playbackReady === false ? { playbackAccess: 'recovery' } : {}),
  });
}
