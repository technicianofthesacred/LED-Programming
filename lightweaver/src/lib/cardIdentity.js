import { normalizeCardKaleidoscopeMappings } from './cardRuntimeContract.js';
import { classifyCardReadiness, isStaleFirmwareMismatch } from './cardReadiness.js';
import { supportsCardName } from './cardNameRules.js';

export const CARD_IDENTITY_STORAGE_KEY = 'lw_card_identity_v1';
export const CARD_IDENTITY_FORGOT_AT_KEY = 'lw_card_identity_forgot_at_v1';
const EXACT_WRITES_KEY_PREFIX = 'lw_card_exact_writes_v1:';
let volatileForgotAt = 0;

function cleanText(value, maxLength = 128) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function normalizeHost(value) {
  const text = cleanText(value, 255);
  if (!text) return '';
  try {
    return new URL(text.includes('://') ? text : `http://${text}`).hostname.toLowerCase();
  } catch {
    return text.replace(/^https?:\/\//i, '').split('/')[0].split(':')[0].toLowerCase();
  }
}

function normalizeOutputs(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 16).map((item = {}) => ({
    ...(cleanText(item.id, 64) ? { id: cleanText(item.id, 64) } : {}),
    gpio: Number.isFinite(Number(item.gpio ?? item.pin)) ? Number(item.gpio ?? item.pin) : null,
    count: Math.max(0, Number(item.count ?? item.pixels) || 0),
  })).filter(item => item.gpio !== null || item.count > 0);
}

// One label for every card surface. A numbered build reads "Build 411"; a card
// that predates numbered builds falls back to its short revision so the field
// is never blank.
export function cardBuildLabel(card = {}) {
  if (Number.isSafeInteger(Number(card.buildNumber)) && Number(card.buildNumber) > 0) {
    return `Build ${Number(card.buildNumber)}`;
  }
  const buildId = String(card.buildId || '').trim();
  return buildId ? `Build ${buildId.slice(0, 12)}` : '';
}

// The name the temporary Find-my-strips setup writes while it is on the card.
// Duplicated as a literal rather than imported from benchConfig.js, which
// imports the commissioning stack and would make this module's dependency graph
// circular. It is a scaffold label, never a name for anything the owner owns:
// adopting it made Studio call the owner's CARD "Lightweaver Bench Discovery"
// in the footer, the identity row, the Patterns section chip and the layer-mix
// name, and it stayed there long after the scaffold was replaced.
const BENCH_SCAFFOLD_NAME = 'Lightweaver Bench Discovery';

function scaffoldFreeName(value) {
  return value === BENCH_SCAFFOLD_NAME ? '' : value;
}

export function normalizeCardIdentity(payload = {}, host = '') {
  const source = payload && typeof payload === 'object' ? payload : {};
  const resolvedHost = normalizeHost(host || source.host || source.wifi?.ip || source.wifi?.hostname || source.piece?.hostname);
  const hostnameCandidate = cleanText(source.hostname || source.wifi?.hostname || source.piece?.hostname, 253).toLowerCase();
  const hostname = hostnameCandidate === 'lightweaver' || hostnameCandidate === 'lightweaver.local'
    ? '' : hostnameCandidate;
  const addressCandidate = cleanText(source.address || source.wifi?.ip || resolvedHost, 64);
  const address = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(addressCandidate) ? addressCandidate : '';
  const outputs = normalizeOutputs(source.outputs || source.configuredOutputs);
  const reportedPixels = Math.max(0, Number(source.pixelCount ?? source.pixels ?? source.led?.pixels) || 0);
  const outputPixels = outputs.reduce((sum, output) => sum + output.count, 0);
  const pixelCount = outputPixels || reportedPixels;
  return {
    id: cleanText(source.cardId || source.id || source.pieceId || source.piece?.cardId, 64),
    // A card that advertises `cardName` reports a name of its own there, which
    // is not the project's name; only older sources used `cardName` for that.
    name: scaffoldFreeName(cleanText(supportsCardName(source)
      ? source.name || source.pieceName || source.piece?.name
      : source.cardName || source.name || source.pieceName || source.piece?.name, 128)) || 'Lightweaver',
    firmwareVersion: cleanText(source.firmwareVersion, 48),
    buildId: cleanText(source.buildId || source.firmwareBuild || source.build, 96),
    // The comparable firmware identity the card compiles in as LW_BUILD_NUMBER.
    // 0 means the card predates the numbered builds or is a bench build, and
    // callers fall back to the short buildId.
    buildNumber: Number.isSafeInteger(Number(source.buildNumber)) && Number(source.buildNumber) > 0
      ? Number(source.buildNumber) : 0,
    bridgeVersion: Math.max(0, Number(source.bridgeVersion) || 0),
    host: resolvedHost,
    hostname,
    address,
    outputs,
    outputCount: outputs.length,
    pixelCount,
    gpioSummary: outputs
      .filter(output => output.gpio !== null)
      .map(output => `GPIO ${output.gpio} · ${output.count}`)
      .join(', '),
    limits: source.limits && typeof source.limits === 'object' ? { ...source.limits } : {},
    ...(cleanText(source.projectId || source.piece?.id, 128)
      ? { projectId: cleanText(source.projectId || source.piece?.id, 128) } : {}),
    ...(Number.isSafeInteger(Number(source.projectRevision)) && Number(source.projectRevision) >= 0
      ? { projectRevision: Number(source.projectRevision) } : {}),
    ...(cleanText(source.projectFingerprint, 64) ? { projectFingerprint: cleanText(source.projectFingerprint, 64) } : {}),
    ...(cleanText(source.productionJobId, 96) ? { productionJobId: cleanText(source.productionJobId, 96) } : {}),
    ...(cleanText(source.productionJobDigest, 64) ? { productionJobDigest: cleanText(source.productionJobDigest, 64).toLowerCase() } : {}),
  };
}

export function normalizeCardProjectEvidence(payload = {}) {
  const source = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  if (cleanText(source.app, 32) !== 'Lightweaver') {
    throw cardIdentityError('wrong-product', 'The endpoint did not return Lightweaver card identity.');
  }
  const identity = normalizeCardIdentity(source);
  if (!identity.id || !identity.firmwareVersion || !identity.buildId) {
    throw cardIdentityError('identity-missing', 'The Lightweaver card read-back is missing exact card or firmware identity.');
  }
  const hasRevision = source.projectRevision !== undefined && source.projectRevision !== null && source.projectRevision !== '';
  const fingerprint = cleanText(source.projectFingerprint, 65);
  const canonicalBlankProject = source.projectRevision === 0 && fingerprint === '';
  if ((hasRevision || fingerprint) && !canonicalBlankProject) {
    if (!Number.isSafeInteger(source.projectRevision) || source.projectRevision < 0 || source.projectRevision > 0xffffffff) {
      throw cardIdentityError('project-identity-invalid', 'The Lightweaver card returned an invalid project revision.');
    }
    if (!/^[a-f0-9]{16,64}$/.test(fingerprint)) {
      throw cardIdentityError('project-identity-invalid', 'The Lightweaver card returned an invalid project fingerprint.');
    }
  }
  const productionJobId = cleanText(source.productionJobId, 97);
  if (productionJobId && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/.test(productionJobId)) {
    throw cardIdentityError('project-identity-invalid', 'The Lightweaver card returned an invalid production job id.');
  }
  const productionJobDigest = cleanText(source.productionJobDigest, 65);
  if (productionJobDigest && !/^[a-f0-9]{64}$/.test(productionJobDigest)) {
    throw cardIdentityError('project-identity-invalid', 'The Lightweaver card returned an invalid production job digest.');
  }
  if (Boolean(productionJobId) !== Boolean(productionJobDigest)) {
    throw cardIdentityError('project-identity-invalid', 'The Lightweaver card returned a partial production job identity.');
  }
  const capabilities = normalizeEvidenceCapabilities(source.capabilities);
  const recipeCapabilities = normalizeRecipeCapabilities(source.recipeCapabilities);
  const hasMappings = Object.hasOwn(source, 'kaleidoscopeMappings');
  let kaleidoscopeMappings = [];
  if (hasMappings) {
    const totalPixels = identity.pixelCount || maximumMappedPixel(source.kaleidoscopeMappings);
    try {
      kaleidoscopeMappings = normalizeCardKaleidoscopeMappings(
        source.kaleidoscopeMappings,
        totalPixels,
        Array.isArray(source.zones) ? source.zones : undefined,
      );
    } catch (error) {
      throw cardIdentityError('project-identity-invalid', `The Lightweaver card returned invalid Kaleidoscope mappings: ${error.message}`);
    }
  }
  return {
    app: 'Lightweaver',
    cardId: identity.id,
    firmwareVersion: identity.firmwareVersion,
    buildId: identity.buildId,
    ...(identity.projectId ? { projectId: identity.projectId } : {}),
    // Which life of the card answered. A save restarts the card, and only an
    // answer from the NEW boot proves the restart happened and the saved
    // project survived it.
    ...(cleanText(source.bootId, 96) ? { bootId: cleanText(source.bootId, 96) } : {}),
    ...(identity.projectRevision !== undefined ? { projectRevision: identity.projectRevision } : {}),
    ...(identity.projectFingerprint ? { projectFingerprint: identity.projectFingerprint } : {}),
    ...(identity.productionJobId ? { productionJobId: identity.productionJobId } : {}),
    ...(identity.productionJobDigest ? { productionJobDigest: identity.productionJobDigest } : {}),
    ...(capabilities ? { capabilities } : {}),
    ...(source.limits && typeof source.limits === 'object' ? { limits: identity.limits } : {}),
    ...(recipeCapabilities ? { recipeCapabilities } : {}),
    ...(hasMappings ? { kaleidoscopeMappings } : {}),
    // The card's own answer to "is what I am holding the temporary
    // Find-my-strips setup?". It was dropped here, so every consumer fell back
    // to matching the bench PROJECT ID — and a project derived from discovery
    // keeps that id after it is properly installed. A fully verified card was
    // therefore branded a temporary setup for the rest of its life. Carried
    // only when the card actually reported it, so older firmware still falls
    // back to the id.
    ...(typeof source.provisionalSetup === 'boolean' ? { provisionalSetup: source.provisionalSetup } : {}),
  };
}

function normalizeRecipeCapabilities(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const result = {};
  for (const [key, expectedVersion] of [['colorJourney', 1], ['colorJourneyV2', 2], ['colorJourneyV3', 3]]) {
    const capability = value[key];
    if (!capability || typeof capability !== 'object' || Array.isArray(capability)) continue;
    result[key] = {
      version: Number(capability.version),
      maxPixels: Number(capability.maxPixels),
      ...(expectedVersion >= 2 ? { maxPhaseSpans: Number(capability.maxPhaseSpans) } : {}),
      ...(expectedVersion === 3 ? { maxPhaseErrorTicks: Number(capability.maxPhaseErrorTicks) } : {}),
      phaseEncoding: cleanText(capability.phaseEncoding, 32),
      restart: cleanText(capability.restart, 32),
    };
  }
  return result;
}

function normalizeEvidenceCapabilities(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const capability = Number(value.kaleidoscopeReflectionPoints);
  return {
    ...(Object.hasOwn(value, 'kaleidoscopeReflectionPoints')
      ? { kaleidoscopeReflectionPoints: Number.isFinite(capability) && capability >= 1 ? 1 : 0 }
      : {}),
    ...(Object.hasOwn(value, 'ownerNoTouch')
      ? { ownerNoTouch: Number.isFinite(Number(value.ownerNoTouch)) && Number(value.ownerNoTouch) >= 1 ? 1 : 0 }
      : {}),
    ...(Object.hasOwn(value, 'symmetrySides')
      ? { symmetrySides: Number.isFinite(Number(value.symmetrySides)) && Number(value.symmetrySides) >= 1 ? 1 : 0 }
      : {}),
    ...(Object.hasOwn(value, 'layerArrangements')
      ? { layerArrangements: Number.isFinite(Number(value.layerArrangements)) && Number(value.layerArrangements) >= 1 ? 1 : 0 }
      : {}),
    ...(Object.hasOwn(value, 'lookZoneSets')
      ? { lookZoneSets: Number.isFinite(Number(value.lookZoneSets)) && Number(value.lookZoneSets) >= 1 ? 1 : 0 }
      : {}),
    ...(Object.hasOwn(value, 'frameReadback')
      ? { frameReadback: Number.isFinite(Number(value.frameReadback)) && Number(value.frameReadback) >= 1 ? 1 : 0 }
      : {}),
    ...(Object.hasOwn(value, 'shapePatterns')
      ? { shapePatterns: Number.isFinite(Number(value.shapePatterns)) && Number(value.shapePatterns) >= 1 ? 1 : 0 }
      : {}),
    ...(Object.hasOwn(value, 'soundLevels')
      ? { soundLevels: Number.isFinite(Number(value.soundLevels)) && Number(value.soundLevels) >= 1 ? 1 : 0 }
      : {}),
    ...(Object.hasOwn(value, 'cardMic')
      ? { cardMic: Number.isFinite(Number(value.cardMic)) && Number(value.cardMic) >= 1 ? 1 : 0 }
      : {}),
    ...(Object.hasOwn(value, 'warmFade')
      ? { warmFade: Number.isFinite(Number(value.warmFade)) && Number(value.warmFade) >= 1 ? 1 : 0 }
      : {}),
    ...([1, 2].includes(value.sequenceMedia?.version) && Number.isSafeInteger(value.sequenceMedia.maxBytes)
      && Number.isSafeInteger(value.sequenceMedia.chunkBytes)
      ? { sequenceMedia: {
          version: value.sequenceMedia.version, maxBytes: value.sequenceMedia.maxBytes,
          chunkBytes: value.sequenceMedia.chunkBytes,
          storageReady: value.sequenceMedia.storageReady === true,
        } } : {}),
    ...(value.outputTopology?.version === 1 && Array.isArray(value.outputTopology.outputPins)
      ? { outputTopology: {
          version: 1, outputPins: value.outputTopology.outputPins.filter(Number.isSafeInteger),
          sequenceVersion: value.outputTopology.sequenceVersion, experimental: value.outputTopology.experimental === true,
        } } : {}),
    ...(value.physicalFrameOrder?.version === 1
      ? { physicalFrameOrder: { version: 1 } } : {}),
  };
}

function maximumMappedPixel(value) {
  if (!Array.isArray(value)) return 0;
  return value.reduce((maximum, mapping) => Math.max(
    maximum,
    ...(Array.isArray(mapping?.spans)
      ? mapping.spans.map(span => Number(span?.start) + Number(span?.count))
      : [0]),
  ), 0);
}

// Setup-hotspot name. The firmware derives both identities from the SAME eFuse
// MAC, so the exact SSID is a pure function of the card id Studio already holds
// — no extra firmware field is required:
//
//   apSsid()        (LightweaverWeb.cpp)  "Lightweaver-" + %04X of (mac & 0xffff)
//   runtimeCardId() (main.cpp)            "lw-"          + %012llx of (mac & 0xffffffffffff)
//
// The low 16 bits are the last four hex characters of the 12-digit card id, so
// uppercasing that suffix reproduces the SSID byte for byte. Only derive it
// from a card id that actually has the firmware's shape; anything else (a
// remembered nickname, a test fixture, a truncated id) returns '' so callers
// fall back to honest copy instead of naming a network that does not exist.
export const SETUP_NETWORK_SSID_PREFIX = 'Lightweaver-';
const FIRMWARE_CARD_ID_PATTERN = /^lw-([0-9a-f]{12})$/i;

export function setupNetworkSsidForCardId(cardId = '') {
  const source = typeof cardId === 'string' ? cardId : cleanText(cardId?.id || cardId?.cardId, 64);
  const match = FIRMWARE_CARD_ID_PATTERN.exec(cleanText(source, 64));
  if (!match) return '';
  return `${SETUP_NETWORK_SSID_PREFIX}${match[1].slice(-4).toUpperCase()}`;
}

// Copy helper: the exact SSID when Studio can prove it, otherwise a truthful
// description of what the owner is looking for. Never invents a suffix.
export const GENERIC_SETUP_NETWORK_LABEL = `the card’s own Wi-Fi network (its name starts with “${SETUP_NETWORK_SSID_PREFIX}”)`;

export function setupNetworkLabelForCardId(cardId = '') {
  return setupNetworkSsidForCardId(cardId) || GENERIC_SETUP_NETWORK_LABEL;
}

export function compareCardIdentity(expected = {}, actual = {}) {
  const expectedId = cleanText(expected?.id || expected?.cardId, 64);
  const actualId = cleanText(actual?.id || actual?.cardId, 64);
  if (!expectedId || !actualId) return { ok: false, reason: 'missing-identity' };
  if (expectedId !== actualId) return { ok: false, reason: 'wrong-card' };
  return { ok: true, reason: '' };
}

function defaultStorage() {
  try {
    return globalThis?.window?.localStorage || globalThis?.localStorage || null;
  } catch {
    return null;
  }
}

function cardIdentityError(reason, message) {
  const error = new Error(message);
  error.reason = reason;
  return error;
}

export function cardRequiresExactWrites(cardId, { storage = defaultStorage() } = {}) {
  const id = cleanText(cardId, 64);
  if (!id) return false;
  if (!storage?.getItem) return typeof window !== 'undefined';
  try {
    const active = readPersistedCardIdentity({ storage });
    return (active?.id === id && active.exactWritesRequired === true)
      || storage.getItem(EXACT_WRITES_KEY_PREFIX + id) != null;
  } catch {
    return true;
  }
}

export function activeCardRequiresExactWrites() {
  const paired = readPersistedCardIdentity();
  return paired?.exactWritesRequired === true || cardRequiresExactWrites(paired?.id);
}

export function persistCardIdentity(identity = {}, {
  storage = defaultStorage(),
  acknowledgedAt = new Date().toISOString(),
} = {}) {
  const id = cleanText(identity.id, 64);
  if (!storage?.setItem || !id) return false;
  const previous = readPersistedCardIdentity({ storage });
  const exactWritesRequired = identity.exactWritesRequired === true || cardRequiresExactWrites(id, { storage });
  const pickerSelectionId = cleanText(identity.pickerSelectionId, 80)
    || (previous?.id === id ? cleanText(previous.pickerSelectionId, 80) : '');
  const stable = {
    version: 1,
    id,
    name: cleanText(identity.name, 128),
    hostname: cleanText(identity.hostname, 253).toLowerCase(),
    address: /^\d{1,3}(?:\.\d{1,3}){3}$/.test(cleanText(identity.address, 64)) ? cleanText(identity.address, 64) : '',
    firmwareVersion: cleanText(identity.firmwareVersion, 48),
    buildId: cleanText(identity.buildId, 96),
    buildNumber: Number.isSafeInteger(Number(identity.buildNumber)) && Number(identity.buildNumber) > 0
      ? Number(identity.buildNumber) : 0,
    acknowledgedAt: cleanText(acknowledgedAt, 64),
    ...(exactWritesRequired ? { exactWritesRequired: true } : {}),
    ...(pickerSelectionId ? { pickerSelectionId } : {}),
  };
  try {
    // This setting survives another selection or Forget. A later legacy
    // re-pair of the same hardware must still require receiver-side identity.
    if (exactWritesRequired && storage.getItem(EXACT_WRITES_KEY_PREFIX + id) == null) {
      storage.setItem(EXACT_WRITES_KEY_PREFIX + id, '1');
    }
    storage.setItem(CARD_IDENTITY_STORAGE_KEY, JSON.stringify(stable));
    return true;
  } catch {
    return false;
  }
}

export function readPersistedCardIdentity({ storage = defaultStorage() } = {}) {
  if (!storage?.getItem) return null;
  try {
    const value = JSON.parse(storage.getItem(CARD_IDENTITY_STORAGE_KEY) || 'null');
    return value?.version === 1 && cleanText(value.id, 64) ? value : null;
  } catch {
    return null;
  }
}

export function adoptExpectedCardIdentity(identity = {}, options = {}) {
  return persistCardIdentity(identity, options);
}

// The remembered card answered with the SAME id and different firmware. That is
// an update, not a swap — Studio's own note is what is out of date, and the
// note is the only thing that changes here. The pairing, the host, the name and
// everything else the record carries are preserved exactly.
//
// F13, found on Adrian's card 2026-09-07: after the preserving Wi-Fi update
// 1524 → 1548 the stored record held the OLD buildId beside a buildNumber that
// had already moved to the new build — a firmware identity that described no
// build that has ever existed, written by a caller that updated part of it.
// So the three firmware fields move TOGETHER or not at all: a reader that sees
// a buildNumber can trust the buildId beside it names the same build.
//
// Returns the refreshed record, the unchanged record when nothing moved, or
// null when this is not the remembered card (a different id is never
// re-learned here — `isDifferentCardMismatch` is the gate for that, and it
// stops).
export function refreshExpectedCardFirmware(observed = {}, {
  storage = defaultStorage(),
  acknowledgedAt = new Date().toISOString(),
} = {}) {
  const remembered = readPersistedCardIdentity({ storage });
  const observedId = cleanText(observed?.id ?? observed?.cardId, 64);
  if (!remembered?.id || !observedId || remembered.id !== observedId) return null;
  const firmwareVersion = cleanText(observed.firmwareVersion, 48);
  const buildId = cleanText(observed.buildId, 96);
  // A card that cannot name both halves of its firmware has told us nothing
  // worth writing down; keep the note we already have rather than blanking it.
  if (!firmwareVersion || !buildId) return null;
  if (remembered.firmwareVersion === firmwareVersion && remembered.buildId === buildId) return remembered;
  const written = persistCardIdentity({
    ...remembered,
    firmwareVersion,
    buildId,
    // Whole or nothing: a build that reports no number (a bench build) stores 0
    // rather than leaving the previous release's number standing beside a
    // buildId it does not belong to.
    buildNumber: Number.isSafeInteger(Number(observed.buildNumber)) && Number(observed.buildNumber) > 0
      ? Number(observed.buildNumber)
      : 0,
  }, { storage, acknowledgedAt });
  return written ? readPersistedCardIdentity({ storage }) : null;
}

// Classify a card status for a card Studio has already paired with.
//
// `classifyCardReadiness` reports three different findings as
// `identity-mismatch`, and only one of them means a stranger answered. Every
// gate used to treat all three alike, so the state a successful firmware update
// ALWAYS produces — same card id, firmware Studio has not written down yet —
// was refused at every transport, and the owner was sent back through pairing
// and setup for a card that was sitting right there, healthy, on the build the
// official updater had just installed.
//
// Here a same-id firmware difference is what it is: compatible evidence. The
// remembered firmware is re-learned whole, and the status is re-classified
// against the refreshed note so every downstream verdict — blank, safe mode,
// boot change, runtime readiness — is reached exactly as it would have been had
// the note never been stale. Nothing else is relaxed: a different card id still
// returns `identity-mismatch`/`unexpected-card`, an unsupported contract or an
// invalid identity still returns `checking`, and `firmware-too-old` refusals
// elsewhere are untouched — a genuinely incompatible firmware still blocks.
export function classifyPairedCardReadiness(raw = {}, options = {}) {
  const { storage, acknowledgedAt, ...classifyOptions } = options;
  const classified = classifyCardReadiness(raw, classifyOptions);
  if (!isStaleFirmwareMismatch(classified)) return classified;
  // Re-learn against the persisted record when this IS that record's card;
  // otherwise (a caller comparing against a locally held expectation, e.g. a
  // handoff correlation or an injected test expectation) accept the live
  // firmware for this classification only and write nothing.
  const refreshed = refreshExpectedCardFirmware({
    id: classified.cardId,
    firmwareVersion: classified.firmwareVersion,
    buildId: classified.buildId,
    buildNumber: classified.buildNumber,
  }, {
    ...(storage === undefined ? {} : { storage }),
    ...(acknowledgedAt === undefined ? {} : { acknowledgedAt }),
  });
  const expectedCard = refreshed || {
    ...(classifyOptions.expectedCard || {}),
    firmwareVersion: classified.firmwareVersion,
    buildId: classified.buildId,
  };
  return classifyCardReadiness(raw, { ...classifyOptions, expectedCard });
}

export function cardIdentityForgotAfter(timestamp, { storage = defaultStorage() } = {}) {
  const acknowledgedAt = Number(timestamp);
  if (!Number.isFinite(acknowledgedAt) || acknowledgedAt <= 0) return true;
  if (volatileForgotAt >= acknowledgedAt) return true;
  // An unreadable revocation record must never grant temporary setup authority.
  if (!storage?.getItem) return true;
  try {
    const record = storage.getItem(CARD_IDENTITY_FORGOT_AT_KEY);
    if (record === null) return false;
    const forgottenAt = Number(record);
    return !Number.isFinite(forgottenAt) || forgottenAt <= 0 || forgottenAt >= acknowledgedAt;
  } catch { return true; }
}

function defaultSessionStorage() {
  try { return globalThis?.window?.sessionStorage || globalThis?.sessionStorage || null; }
  catch { return null; }
}

export function forgetExpectedCardIdentity({ storage = defaultStorage(), sessionStorage = defaultSessionStorage(), now = Date.now } = {}) {
  if (!storage?.removeItem) return false;
  const forgottenAt = Number(now());
  try {
    // An explicit Forget also revokes an in-flight commissioning flow's
    // temporary exact-card identity. A later, newly acknowledged flow may
    // still finish setup without inheriting the forgotten pairing.
    if (!storage.setItem) throw new Error('revocation storage unavailable');
    storage.setItem(CARD_IDENTITY_FORGOT_AT_KEY, String(forgottenAt));
  } catch {
    // Quota failure must not prevent the owner from forgetting a paired card.
    volatileForgotAt = Math.max(volatileForgotAt, forgottenAt);
  }
  try { sessionStorage?.removeItem?.('lw_card_commissioning_active_v2'); } catch {}
  try {
    storage.removeItem(CARD_IDENTITY_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}

export function requireExpectedCardIdentity(actual = {}, {
  expected = null,
  storage = defaultStorage(),
} = {}) {
  const remembered = expected || readPersistedCardIdentity({ storage });
  if (!remembered?.id) {
    throw cardIdentityError('identity-missing', 'Pair this Lightweaver card before sending hardware commands.');
  }
  const comparison = compareCardIdentity(remembered, actual);
  if (!comparison.ok) {
    throw cardIdentityError(
      comparison.reason,
      comparison.reason === 'wrong-card'
        ? 'The card at this address is not the Lightweaver paired with this Studio.'
        : 'The card did not report a stable identity.',
    );
  }
  return actual;
}

export async function verifyExpectedCardAtHost(host, {
  fetchImpl = (...args) => fetch(...args),
  storage = defaultStorage(),
  expected = null,
  timeoutMs = 1500,
  endpoints = ['firmware-info', 'status'],
} = {}) {
  const resolvedHost = normalizeHost(host);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    let lastPayload = null;
    for (const endpoint of endpoints) {
      const response = await fetchImpl(`http://${resolvedHost}/api/${endpoint}`, { signal: ctrl.signal });
      if (!response?.ok) continue;
      lastPayload = await response.json().catch(() => null);
      const identity = normalizeCardIdentity(lastPayload || {}, resolvedHost);
      if (identity.id) return requireExpectedCardIdentity(identity, { expected, storage });
    }
    throw cardIdentityError(
      lastPayload ? 'identity-missing' : 'firmware-too-old',
      'This card firmware cannot provide the stable identity required for hardware commands.',
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function guardDirectCardMutation(host, options = {}) {
  // Pure Node contract tests inject transports without a browser identity
  // store. Browser hardware paths always have window/localStorage and enforce.
  const storage = options.storage ?? defaultStorage();
  if (!storage && typeof window === 'undefined') return null;
  return verifyExpectedCardAtHost(host, { ...options, storage });
}
