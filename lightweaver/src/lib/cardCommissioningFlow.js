import { isCardWiringCandidateReadback } from './cardWiringSafety.js';
import { isCardLedType } from './cardHardwareContract.js';
import { classifyCardReadiness } from './cardReadiness.js';
import { isExactProbationWiringMutation } from './cardBridge.js';
import { usableCardStationIp } from './cardPostFlashNetwork.js';

export const CARD_COMMISSIONING_STAGES = Object.freeze([
  'connect-card',
  'install-safely',
  'set-up-card',
  'check-lights',
]);

export const CARD_COMMISSIONING_STORAGE_KEY = 'lw_card_commissioning_registry_v2';
export const CARD_COMMISSIONING_BACKUP_STORAGE_KEY = 'lw_card_commissioning_registry_v2_backup';
export const CARD_COMMISSIONING_ACTIVE_KEY = 'lw_card_commissioning_active_v2';
export const CARD_COMMISSIONING_CHANGED_EVENT = 'lightweaver-card-commissioning-changed';

const VERSION = 1;
const SOURCES = new Set(['web-serial', 'native-bridge']);
const OPERATIONS = new Set(['inspect-card', 'install-current-release', 'recover-current-release', 'release-usb', 'restart-card']);
export const POST_FLASH_DETECTIONS = Object.freeze(['', 'station', 'setup-ap', 'inconclusive']);
const CARD_RESTORATION_READBACKS = new WeakSet();
const CARD_WIRING_ACTIVATION_EVIDENCE = new WeakSet();
const REGISTRY_VERSION = 2;
const MAX_FLOWS = 12;
const MAX_BYTES = 384 * 1024;
const FLOW_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RESTORE_LEASE_MS = 2 * 60 * 1000;
const NODE_STORAGE_QUEUES = new WeakMap();
const IDB_COORDINATOR_DB = 'lightweaver-card-commissioning-v2';

function text(value, max = 128) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

export function cardIdFromEspMac(value = '') {
  const normalized = String(value || '').trim().toLowerCase().replace(/:/g, '');
  if (!/^[0-9a-f]{12}$/.test(normalized)) return '';

  // esptool-js prints the eFuse bytes in network MAC order, while Arduino's
  // ESP.getEfuseMac() exposes the same six bytes as a little-endian integer.
  // Firmware card IDs use that integer representation, so reverse whole bytes
  // here to make the USB identity match the card's HTTP identity exactly.
  const firmwareOrder = normalized.match(/../g).reverse().join('');
  return `lw-${firmwareOrder}`;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function canonicalPhysicalOutputs(value) {
  if (!Array.isArray(value) || value.length < 1) {
    throw new Error('The wiring candidate is missing its exact physical outputs');
  }
  return value.map((output, outputIndex) => {
    const id = text(output?.id, 64);
    const pin = Number(output?.pin);
    const pixels = Number(output?.pixels);
    if (!id || !Number.isSafeInteger(pin) || pin < 0 || pin > 48
      || !Number.isSafeInteger(pixels) || pixels < 1) {
      throw new Error(`The wiring candidate output ${outputIndex + 1} is invalid`);
    }
    const segments = Array.isArray(output?.segments)
      ? output.segments.map((segment, segmentIndex) => {
          const segmentId = text(segment?.id, 64);
          const count = Number(segment?.count);
          const direction = text(segment?.direction || 'forward', 16);
          if (!segmentId || !Number.isSafeInteger(count) || count < 1
            || !['forward', 'reverse'].includes(direction)) {
            throw new Error(`The wiring candidate segment ${segmentIndex + 1} is invalid`);
          }
          return { id: segmentId, count, direction };
        })
      : [];
    return { id, pin, pixels, segments };
  });
}

function candidateWiringIdentity(readback = {}) {
  const wiringRevision = Number(readback.wiringRevision);
  const wiringDigest = text(readback.wiringDigest, 64).toLowerCase();
  const ledType = text(readback.ledType, 16).toUpperCase();
  const colorOrder = text(readback.colorOrder, 8).toUpperCase();
  const maxMilliamps = Number(readback.maxMilliamps);
  if (!Number.isSafeInteger(wiringRevision) || wiringRevision < 1
    || !/^[a-f0-9]{64}$/.test(wiringDigest)
    || !isCardLedType(ledType)
    || !/^(RGB|RBG|GRB|GBR|BRG|BGR)$/.test(colorOrder)
    || !Number.isSafeInteger(maxMilliamps) || maxMilliamps < 100 || maxMilliamps > 20000) {
    throw new Error('The wiring candidate is missing its exact wiring, color, or current-limit identity');
  }
  return {
    wiringRevision,
    wiringDigest,
    ledType,
    colorOrder,
    maxMilliamps,
    outputs: canonicalPhysicalOutputs(readback.candidateOutputs || readback.outputs),
  };
}

function sameCandidateOutputs(actual, expected) {
  try {
    return JSON.stringify(canonicalPhysicalOutputs(actual))
      === JSON.stringify(canonicalPhysicalOutputs(expected));
  } catch {
    return false;
  }
}

function cardRestoreSnapshot(project = {}) {
  return clone({
    version: project.version,
    id: project.id,
    name: project.name,
    layout: {
      strips: project.layout?.strips || [],
      patchBoard: project.layout?.patchBoard || null,
      wiring: project.layout?.wiring || null,
    },
    devices: {
      standaloneController: project.devices?.standaloneController || {},
    },
  });
}

function migratePersistedFlow(value) {
  const flow = clone(value);
  if (!flow?.project || typeof flow.project !== 'object') return flow;
  const legacyGeneration = flow.project.generation === undefined;
  if (legacyGeneration) flow.project.generation = 0;
  if (flow.project.pendingWiring === undefined) {
    flow.project.pendingWiring = null;
    if (legacyGeneration && text(flow.project.pendingActivationId, 128)) {
      flow.project.wiringEvidenceState = 'legacy-inconclusive';
    }
  }
  return flow;
}

function defaultStorage() {
  try { return globalThis?.window?.localStorage || globalThis?.localStorage || null; }
  catch { return null; }
}

function defaultSessionStorage() {
  try { return globalThis?.window?.sessionStorage || globalThis?.sessionStorage || null; }
  catch { return null; }
}

function makeFlowId() {
  const bytes = new Uint8Array(16);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  return [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function fingerprintCommissioningProject(project) {
  const source = stableJson(project);
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < source.length; index += 1) {
    hash ^= BigInt(source.charCodeAt(index));
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, '0');
}

function validProjectRecord(record) {
  return Boolean(record && typeof record === 'object' && text(record.id, 128) && record.project && typeof record.project === 'object');
}

export function beginCardCommissioning({
  source,
  operation,
  strategy = 'clean-recovery',
  compatibilityVerified = false,
  routineUpdate = false,
  projectRecord,
  projectRevision,
  projectGeneration = 0,
  installTarget = null,
  productionJobId = '',
  productionJobDigest = '',
  flowType = productionJobId || productionJobDigest ? 'production-job' : 'studio-project',
  flowId = makeFlowId(),
  now = Date.now(),
} = {}) {
  if (!SOURCES.has(source)) throw new Error('A supported commissioning source is required');
  if (!OPERATIONS.has(operation)) throw new Error('A supported card operation is required');
  if (!validProjectRecord(projectRecord)) throw new Error('Save the Studio project before changing card firmware');
  if (!Number.isSafeInteger(projectGeneration) || projectGeneration < 0) {
    throw new Error('A valid Studio project generation is required');
  }
  const normalizedJobDigest = text(productionJobDigest, 64).toLowerCase();
  const normalizedJobId = text(productionJobId, 96);
  if ((normalizedJobId || normalizedJobDigest) && flowType !== 'production-job') throw new Error('Production job identity requires the production-job flow type');
  if (flowType === 'production-job' && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/.test(normalizedJobId)) throw new Error('A production-job flow requires a valid production job id');
  if (flowType === 'production-job' && !/^[a-f0-9]{64}$/.test(normalizedJobDigest)) throw new Error('A production-job flow requires a valid production job digest');
  const snapshot = cardRestoreSnapshot(projectRecord.project);
  const preserve = strategy === 'preserve-in-place' && compatibilityVerified === true && routineUpdate === true && operation === 'install-current-release';
  return {
    version: VERSION,
    registryGeneration: 0,
    flowType: flowType === 'production-job' ? 'production-job' : 'studio-project',
    flowId: text(flowId, 96),
    source,
    operation,
    strategy: preserve ? 'preserve-in-place' : 'clean-recovery',
    stage: 'install-safely',
    createdAt: Number(now),
    updatedAt: Number(now),
    networkState: preserve ? 'preserved' : 'unknown',
    installTarget: installTarget ? {
      id: text(installTarget.id || installTarget.cardId, 64),
      firmwareVersion: text(installTarget.firmwareVersion, 48),
      buildId: text(installTarget.buildId, 96),
      buildNumber: Number.isSafeInteger(installTarget.buildNumber) ? installTarget.buildNumber : null,
      previousBootId: text(installTarget.previousBootId, 96),
    } : null,
    usbWifiAttempt: null,
    expectedCard: null,
    acceptedResultId: '',
    cardAcknowledgedAt: null,
    lastConnectionIssue: '',
    postFlashDetection: '',
    stationHost: '',
    project: {
      recordId: text(projectRecord.id, 128),
      recordUpdatedAt: Number(projectRecord.updatedAt) || Number(now),
      revision: Math.max(0, Number(projectRevision) || 0),
      generation: projectGeneration,
      fingerprint: fingerprintCommissioningProject(snapshot),
      productionJobId: normalizedJobId,
      productionJobDigest: normalizedJobDigest,
      snapshot,
      savedInBrowser: true,
      restoredAt: null,
      restoredFingerprint: '',
      pendingActivationId: '',
      pendingWiring: null,
      wiringEvidenceState: '',
    },
  };
}

export function commissioningFlowMatchesProject(flow, {
  project,
  revision,
  generation,
  restored = false,
} = {}) {
  try {
    requireFlow(flow);
    if (!project || typeof project !== 'object') return false;
    if (!Number.isSafeInteger(revision) || !Number.isSafeInteger(generation)) return false;
    if (flow.project.fingerprint !== fingerprintCommissioningProject(cardRestoreSnapshot(project))) return false;
    if (restored === true) return true;
    return flow.project.revision === revision && flow.project.generation === generation;
  } catch {
    return false;
  }
}

export function selectCardCommissioningStage(flow, stage, { card = null, now = Date.now() } = {}) {
  requireFlow(flow);
  if (!CARD_COMMISSIONING_STAGES.includes(stage)) throw new Error('Unknown card setup stage');
  const next = {
    ...clone(flow),
    updatedAt: Math.max(Number(now), Number(flow.updatedAt)),
  };
  if (!next.expectedCard && card) {
    const expectedCard = {
      id: text(card.id || card.cardId, 64),
      firmwareVersion: text(card.firmwareVersion, 48),
      buildId: text(card.buildId, 96),
    };
    if (expectedCard.id && expectedCard.firmwareVersion && expectedCard.buildId) {
      next.expectedCard = expectedCard;
    }
  }
  const candidate = { ...next, stage };
  try {
    requireFlow(candidate);
    return candidate;
  } catch {
    // Lights cannot be saved before the project is on the card. The screen can
    // still open that step; the persisted flow stays on a legal stage.
    return next;
  }
}

export function completeCardInstall(flow, result = {}, { now = Date.now() } = {}) {
  requireFlow(flow);
  if (flow.stage !== 'install-safely' && flow.stage !== 'set-up-card') throw new Error('Card installation is not awaiting a verified result');
  if (result.operation && result.operation !== flow.operation) throw new Error('The install result does not match the active commissioning operation');
  if (flow.source === 'native-bridge') {
    if (text(result.flowId, 96) !== flow.flowId) throw new Error('The Bridge result does not match the active commissioning flow');
    if (text(result.projectFingerprint, 32) !== flow.project.fingerprint) throw new Error('The Bridge result does not match the active project fingerprint');
    if (!/^[A-Za-z0-9_-]{16,96}$/.test(result.acceptedResultId || '')) throw new Error('The Bridge result is missing its accepted result identity');
  }
  const expectedCard = {
    id: text(result.cardId || result.expectedCardId, 64),
    firmwareVersion: text(result.firmwareVersion, 48),
    buildId: text(result.buildId, 96),
  };
  if (!expectedCard.id || !expectedCard.firmwareVersion || !expectedCard.buildId) {
    throw new Error('The verified install result is missing exact card or firmware identity');
  }
  if (result.expectedCardId && text(result.expectedCardId, 64) !== expectedCard.id) {
    throw new Error('The Bridge result does not match the expected card');
  }
  // What the card ACTUALLY did after the flash, observed on the USB serial port
  // Studio just used (see cardPostFlashNetwork.js). Without it Studio asserted
  // "the card is a blank hotspot" and sent owners to 192.168.4.1 even when the
  // card's saved credentials had survived and it was already on the LAN.
  const detection = normalizePostFlashNetwork(result.postFlashNetwork);
  const preserved = flow.strategy === 'preserve-in-place';
  return {
    ...clone(flow),
    stage: 'set-up-card',
    updatedAt: Math.max(Number(now), Number(flow.updatedAt)),
    networkState: preserved
      ? 'preserved'
      : detection.state === 'station' ? 'station-detected' : 'setup-required',
    postFlashDetection: detection.state,
    stationHost: preserved ? '' : detection.stationIp,
    expectedCard,
    usbWifiAttempt: null,
    acceptedResultId: flow.source === 'native-bridge' ? text(result.acceptedResultId, 96) : '',
    cardAcknowledgedAt: null,
  };
}

// The request identity is saved before credentials are written over USB. It is
// deliberately the only attempt data in browser storage: never persist an SSID
// or password here. A lost USB response can then be reconciled by exact card,
// release, boot, and the card-echoed random request identity.
export function recordCardUsbWifiAttempt(flow, { id, bootId, generation = null } = {}, { now = Date.now() } = {}) {
  requireFlow(flow);
  if (flow.source !== 'web-serial' || !['install-current-release', 'inspect-card'].includes(flow.operation)
    || flow.stage !== 'install-safely' || !flow.installTarget?.id
    || !Number.isSafeInteger(flow.installTarget.buildNumber)
    || !/^[a-f0-9-]{36}$/i.test(id || '') || !text(bootId, 96)
    || (generation !== null && (!Number.isSafeInteger(generation) || generation < 1))) {
    throw new Error('USB Wi-Fi attempt lacks an exact install identity');
  }
  return { ...clone(flow), updatedAt: Math.max(Number(now), flow.updatedAt),
    usbWifiAttempt: { id, bootId, generation } };
}

// A `station` classification is only load-bearing when it carries a usable LAN
// address; without one Studio has nowhere to send the owner, so it degrades to
// the honest "could not tell" state rather than hiding the hotspot path.
function normalizePostFlashNetwork(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { state: '', stationIp: '' };
  }
  const state = text(value.state, 24);
  if (!POST_FLASH_DETECTIONS.includes(state) || state === '') return { state: '', stationIp: '' };
  if (state !== 'station') return { state, stationIp: '' };
  const stationIp = usableCardStationIp(value.stationIp);
  return stationIp ? { state: 'station', stationIp } : { state: 'inconclusive', stationIp: '' };
}

// The serial evidence said "already on the LAN", but the owner is looking at a
// setup hotspot. Their eyes win: drop back to the hotspot path and record the
// detection as inconclusive so Studio stops asserting either story.
export function returnCardToSetupNetworkPath(flow, { now = Date.now() } = {}) {
  requireFlow(flow);
  if (flow.stage !== 'set-up-card' || flow.networkState !== 'station-detected') {
    throw new Error('The card is not on a detected home-network address');
  }
  return {
    ...clone(flow),
    updatedAt: Math.max(Number(now), Number(flow.updatedAt)),
    networkState: 'setup-required',
    postFlashDetection: 'inconclusive',
    stationHost: '',
  };
}

export function confirmCardSetupNetworkJoined(flow, { now = Date.now() } = {}) {
  requireFlow(flow);
  if (flow.stage !== 'set-up-card' || !['setup-required', 'setup-joined'].includes(flow.networkState)) {
    throw new Error('The card is not waiting for its setup network');
  }
  return {
    ...clone(flow),
    updatedAt: Math.max(Number(now), Number(flow.updatedAt)),
    networkState: 'setup-joined',
  };
}

export function acknowledgeCommissionedCard(flow, card = {}, { now = Date.now() } = {}) {
  requireFlow(flow);
  if (flow.stage !== 'set-up-card') return { ok: false, reason: 'not-awaiting-card' };
  if (!flow.expectedCard?.id || text(card.id || card.cardId, 64) !== flow.expectedCard.id) return { ok: false, reason: 'wrong-card' };
  if (text(card.firmwareVersion, 48) !== flow.expectedCard.firmwareVersion) return { ok: false, reason: 'wrong-firmware-version' };
  if (text(card.buildId || card.firmwareBuild || card.build, 96) !== flow.expectedCard.buildId) return { ok: false, reason: 'wrong-firmware-build' };
  return {
    ok: true,
    flow: {
      ...clone(flow),
      updatedAt: Math.max(Number(now), Number(flow.updatedAt)),
      cardAcknowledgedAt: Math.max(Number(now), Number(flow.updatedAt)),
      networkState: 'connected',
      lastConnectionIssue: '',
    },
  };
}

export function preflightCardCommissioningMutation(flow, status = null, { allowInitialConfig = false } = {}) {
  requireFlow(flow);
  if (!flow.cardAcknowledgedAt || !['set-up-card', 'check-lights'].includes(flow.stage)) {
    return { ok: false, reason: 'mutation-not-authorized' };
  }
  if (!status || typeof status !== 'object' || Array.isArray(status)) {
    return { ok: false, reason: 'checking-card' };
  }
  const readiness = classifyCardReadiness(status, { expectedCard: flow.expectedCard });
  if (readiness.reason === 'unexpected-card') return { ok: false, reason: 'wrong-card' };
  if (readiness.reason === 'unexpected-firmware-version') return { ok: false, reason: 'wrong-firmware-version' };
  if (readiness.reason === 'unexpected-firmware-build') return { ok: false, reason: 'wrong-firmware-build' };
  if (allowInitialConfig && flow.stage === 'set-up-card' && readiness.state === 'blank') {
    return { ok: true, readiness, authority: 'initial-config' };
  }
  if (!readiness.connected) {
    return {
      ok: false,
      reason: readiness.state === 'checking' || readiness.state === 'revalidating'
        ? 'checking-card'
        : 'card-not-ready',
    };
  }
  return { ok: true, readiness };
}

// Candidate verdicts are the only mutations allowed while the newly booted
// wiring is in probation. Playback readiness is deliberately false then.
export function preflightCardCommissioningWiringVerdict(flow, status, wiring, bootId, { mutation = 'wiring-confirm' } = {}) {
  requireFlow(flow);
  const activationId = text(flow.project?.pendingActivationId, 128);
  const expected = flow.project?.pendingWiring;
  if (flow.stage !== 'check-lights' || !flow.cardAcknowledgedAt || !activationId
    || !bootId || status?.bootId !== bootId
    || !isExactProbationWiringMutation(mutation, { activationId }, status, wiring, {
      cardId: flow.expectedCard?.id,
      buildId: flow.expectedCard?.buildId,
    })
    || status.firmwareVersion !== flow.expectedCard.firmwareVersion
    || wiring.firmwareVersion !== flow.expectedCard.firmwareVersion
    || status.projectId !== flow.project.snapshot?.id
    || status.projectRevision !== flow.project.revision
    || status.projectFingerprint !== flow.project.fingerprint
    || !Number.isFinite(wiring.remainingMs) || wiring.remainingMs <= 0) {
    return { ok: false, reason: 'candidate-not-verified' };
  }
  // Discarding this exact live candidate does not require the older Studio
  // flow to remember its geometry. Making it permanent still does.
  if (mutation !== 'wiring-rollback' && (!expected
    || flow.project.wiringEvidenceState === 'legacy-inconclusive'
    || wiring.wiringRevision !== expected.wiringRevision
    || wiring.wiringDigest !== expected.wiringDigest
    || wiring.ledType !== expected.ledType
    || wiring.colorOrder !== expected.colorOrder
    || wiring.maxMilliamps !== expected.maxMilliamps
    || !sameCandidateOutputs(wiring.candidateOutputs, expected.outputs))) {
    return { ok: false, reason: 'candidate-not-verified' };
  }
  return { ok: true, authority: 'exact-wiring-verdict' };
}

// Reality-driven auto-advance: when a background LAN poll finds the expected
// card answering /api/status in station transport (proving it left its setup AP
// and rejoined home WiFi), advance the exact same verified transition the manual
// "Reconnect installed card" button uses. This runs a STRICTER check than the
// manual path — it additionally requires wifi.transport === 'station' so an AP-mode
// card can never be mistaken for an on-home-network card — then delegates identity
// verification (exact id + firmwareVersion + buildId) to acknowledgeCommissionedCard.
export function acknowledgeCommissionedCardFromStatus(flow, status = {}, { now = Date.now() } = {}) {
  requireFlow(flow);
  if (flow.stage !== 'set-up-card') return { ok: false, reason: 'not-awaiting-card' };
  const wifi = status?.wifi;
  const transport = String(wifi?.transport || '').toLowerCase();
  if (
    transport !== 'station'
    || wifi?.transition !== 'station'
    || wifi?.transitionPending !== false
  ) return { ok: false, reason: 'not-on-home-network' };
  const identityAcknowledgement = acknowledgeCommissionedCard(flow, {
    id: status.cardId || status.id,
    firmwareVersion: status.firmwareVersion,
    buildId: status.buildId || status.firmwareBuild || status.build,
  }, { now });
  if (!identityAcknowledgement.ok) return identityAcknowledgement;
  const readiness = classifyCardReadiness(status, { expectedCard: flow.expectedCard });
  return readiness.connected || readiness.state === 'blank'
    ? identityAcknowledgement
    : { ok: false, reason: 'not-on-home-network' };
}

const SETUP_AP_HOST = '192.168.4.1';

function transportConnected(link = {}) {
  return link?.state === 'connected-bridge' || link?.state === 'connected-direct';
}

function usableReconnectHost(value = '') {
  const host = String(value || '').trim();
  if (!host || host === SETUP_AP_HOST) return '';
  if (usableCardStationIp(host)) return host;
  return /\.local$/i.test(host) ? host : '';
}

// After the owner leaves the setup hotspot, "Reconnect installed card" must
// never open 192.168.4.1. That address only answers while this device is still
// on Lightweaver-XXXX; once the laptop is back on home Wi-Fi it hangs forever
// and Studio looks stuck even though the card is already at a station IP.
export function commissioningReconnectHost(flow, link = {}, {
  storedHost = '',
  history = [],
  pairedAddress = '',
} = {}) {
  return commissioningReconnectHosts(flow, link, { storedHost, history, pairedAddress })[0];
}

export function commissioningReconnectHosts(flow, link = {}, {
  storedHost = '',
  history = [],
  pairedAddress = '',
} = {}) {
  const authoritative = [link?.handoffCorrelation?.host, flow?.stationHost];
  const remembered = [
    pairedAddress,
    link?.host,
    storedHost,
    ...(Array.isArray(history) ? history : []),
  ];
  // A reachable station IP beats an unresolved mDNS name regardless of which
  // browser field held it. The exact USB handoff and flow station host retain
  // priority because they describe this commissioning attempt directly.
  const candidates = [
    ...authoritative,
    ...remembered.filter(value => usableCardStationIp(value)),
    ...remembered,
    'lightweaver.local',
  ];
  const hosts = [];
  for (const candidate of candidates) {
    const host = usableReconnectHost(candidate);
    if (host && !hosts.includes(host)) hosts.push(host);
  }
  return hosts;
}

// HTTPS Studio cannot poll the LAN, so the only evidence that the card is back
// on home Wi-Fi is the bridge/direct link that already holds a station status
// envelope. The old gate also demanded command-ready (which a factory-blank
// card never is) and a fresh AP-join acknowledgement timestamp (which is
// older than the "I've joined" click). Both blocked the exact next step.
// A status belongs to the currently tracked card page only when the response
// came from this flow, host, and WindowProxy lifecycle. A reload or retarget
// invalidates a previous response even if the host and card ID look identical.
export function selectCurrentCommissioningBridgeStatus(flow, evidence, bridgeState) {
  if (!flow?.flowId || !evidence?.status || evidence.flowId !== flow.flowId
    || !bridgeState?.open || !bridgeState.verified
    || evidence.host !== bridgeState.host
    || evidence.lifecycle !== bridgeState.lifecycle) return null;
  return evidence.status;
}

export function selectCommissioningCardAcknowledgement(flow, link = {}, {
  now = Date.now(), requireFreshBridgeStatus = false, bridgeStatus = null, bridgeState = null,
} = {}) {
  try { requireFlow(flow); } catch { return { ok: false, reason: 'not-awaiting-card' }; }
  if (flow.stage !== 'set-up-card' || flow.cardAcknowledgedAt) {
    return { ok: false, reason: 'not-awaiting-card' };
  }
  if (requireFreshBridgeStatus) {
    const status = selectCurrentCommissioningBridgeStatus(flow, bridgeStatus, bridgeState);
    return status ? acknowledgeCommissionedCardFromStatus(flow, status, { now })
      : { ok: false, reason: 'checking-card' };
  }
  const exactStationAuthority = link?.handoffStationVerified === true
    && link?.handoffFlowId === flow.flowId;
  if (!transportConnected(link) && !exactStationAuthority) {
    return { ok: false, reason: 'card-not-ready' };
  }
  return acknowledgeCommissionedCardFromStatus(flow, link?.readiness || {}, { now });
}

export function commissioningInitialConfigAuthority(flow, link = {}) {
  if (!flow?.cardAcknowledgedAt || link?.cardBlank !== true) return false;
  if (link?.handoffStationVerified === true && link?.handoffFlowId === flow.flowId) return true;
  return link?.state === 'connected-bridge' || link?.state === 'connected-direct';
}

export function commissioningAutoReconnectHost(flow, {
  setupReach = '',
  reconnectHost = '',
  linkHost = '',
  linkState = '',
} = {}) {
  if (!flow || flow.stage !== 'set-up-card' || flow.cardAcknowledgedAt) return '';
  if (flow.networkState !== 'setup-joined') return '';
  if (setupReach !== 'unreachable') return '';
  const host = String(reconnectHost || '').trim();
  if (!host || host === SETUP_AP_HOST) return '';
  if (transportConnected({ state: linkState }) && String(linkHost || '').trim() === host) return '';
  return host;
}

// One decision for both the public bridge retry and direct-LAN discovery.
// Completion comes only from the existing exact-card acknowledgement path;
// returning from onReconnect is never treated as proof that a card joined.
export function planCommissioningReconnectAttempt(flow, link = {}, {
  direct = false,
  setupReach = '',
  usbInspectionReleasedForSetup = false,
  setupApPageOpen = false,
  stationPageOpen = false,
  freshSetupApStatus = null,
  storedHost = '',
  history = [],
  attempt = 0,
  startedAt = Date.now(),
  now = Date.now(),
  maxAttempts = 4,
  deadlineMs = 30_000,
} = {}) {
  const attempts = Math.max(0, Math.trunc(Number(attempt) || 0));
  if (!flow || flow.stage !== 'set-up-card' || flow.cardAcknowledgedAt) {
    return { state: 'inactive', reason: 'not-awaiting-card', attempts };
  }
  // Releasing USB restarts the application. Neither the link nor any saved
  // handoff from the previous boot can establish its new network route.
  if (usbInspectionReleasedForSetup) {
    return { state: 'inactive', reason: 'awaiting-runtime-after-usb', attempts };
  }
  if (selectCommissioningCardAcknowledgement(flow, link, { now }).ok) {
    return { state: 'connected', reason: 'exact-card-status', attempts };
  }
  // The correlated station page owns verification and its one acknowledgement.
  // A generic fallback retry would navigate that same named tab to another
  // host, revoke its correlation, and strand a successful USB Wi-Fi join.
  const handoff = link?.handoffCorrelation;
  if (link?.handoffFlowId === flow.flowId
    && usableReconnectHost(handoff?.host) && handoff.host === link.host
    && handoff?.expectedCardId === flow.expectedCard?.id
    && handoff?.expectedFirmwareVersion === flow.expectedCard?.firmwareVersion
    && handoff?.expectedBuildId === flow.expectedCard?.buildId) {
    return { state: 'inactive', reason: 'station-handoff-active', attempts };
  }
  // A saved station address is only a route from an earlier boot. When the
  // tracked AP page is answering for this exact card on a fresh factory boot,
  // leave that page in place so its Wi-Fi form remains usable. While the AP
  // page is open but the first status read is still in flight, wait for that
  // read before considering any remembered station route.
  const wifi = freshSetupApStatus?.wifi;
  if (setupApPageOpen && freshSetupApStatus?.cardId === flow.expectedCard?.id
    && freshSetupApStatus?.firmwareVersion === flow.expectedCard?.firmwareVersion
    && freshSetupApStatus?.buildId === flow.expectedCard?.buildId
    && Boolean(freshSetupApStatus?.bootId)
    && wifi?.transport === 'ap' && wifi?.transition === 'setup-ap'
    && wifi?.apActive === true && wifi?.configured === false
    && !wifi?.stationIp) {
    return { state: 'inactive', reason: 'setup-ap-current', attempts };
  }
  if (setupApPageOpen && !freshSetupApStatus) {
    return { state: 'inactive', reason: 'checking-setup-ap', attempts };
  }
  if (stationPageOpen) {
    return { state: 'inactive', reason: 'checking-station-page', attempts };
  }
  const retryEligible = flow.networkState === 'station-detected'
    || (flow.networkState === 'setup-joined' && (direct || setupReach === 'unreachable'));
  if (!retryEligible) return { state: 'inactive', reason: 'network-path-pending', attempts };
  const boundedMax = Math.max(1, Math.trunc(Number(maxAttempts) || 0));
  if (attempts >= boundedMax) return { state: 'exhausted', reason: 'attempt-limit', attempts };
  const start = Number(startedAt);
  const elapsed = Number(now) - (Number.isFinite(start) ? start : Number(now));
  if (elapsed >= Math.max(1, Number(deadlineMs) || 0)) {
    return { state: 'exhausted', reason: 'deadline', attempts };
  }
  const hosts = commissioningReconnectHosts(flow, link, { storedHost, history });
  return {
    state: 'retry',
    reason: attempts === 0 ? 'initial' : 'retry',
    host: hosts[attempts % hosts.length],
    attempts,
    nextAttempt: attempts + 1,
  };
}

export function commissioningShouldSuppressConnectOverlay(flow) {
  return Boolean(flow?.stage === 'set-up-card' && !flow?.cardAcknowledgedAt);
}

// commissioningShouldAutoRestore lived here and decided when public Studio
// would write the saved project to a blank card BY ITSELF. Removed 2026-08-31
// on Adrian's call: that write spends the one-shot blank-card authority, and
// spending it is the owner's decision, so it waits for the Restore button.
// Finding the card again once it rejoins home Wi-Fi stays automatic — see
// commissioningAutoReconnectHost above, which is the friction that mattered.

export function interruptedInstallMissingCardId(flow) {
  return flow?.source === 'web-serial' && flow.stage === 'install-safely' && !flow.installTarget?.id;
}

// Leave only this tab's incomplete install. Its project and the shared registry
// remain available to other tabs; returning to connection grants no card access.
export function leaveIncompleteCardInstall(flowId, { sessionStorage = defaultSessionStorage(), storage = defaultStorage() } = {}) {
  const active = readCardCommissioning({ sessionStorage, storage });
  if (!flowId || active?.flowId !== flowId || !interruptedInstallMissingCardId(active)) return false;
  sessionStorage.removeItem(CARD_COMMISSIONING_ACTIVE_KEY);
  notify(null);
  return true;
}

export function resumeInstalledCardAfterInterruption(flow, card = {}, { now = Date.now(), stationIp = '' } = {}) {
  requireFlow(flow);
  if (interruptedInstallMissingCardId(flow)) return { ok: false, reason: 'missing-install-card-id' };
  if (flow.source !== 'web-serial' || flow.stage !== 'install-safely' || !flow.installTarget) {
    return { ok: false, reason: 'not-resumable' };
  }
  const actual = {
    id: text(card.id || card.cardId, 64),
    firmwareVersion: text(card.firmwareVersion, 48),
    buildId: text(card.buildId || card.firmwareBuild || card.build, 96),
  };
  if (actual.id !== flow.installTarget.id) return { ok: false, reason: 'wrong-card' };
  if (actual.firmwareVersion !== flow.installTarget.firmwareVersion) return { ok: false, reason: 'wrong-firmware-version' };
  if (actual.buildId !== flow.installTarget.buildId) return { ok: false, reason: 'wrong-firmware-build' };
  if (flow.installTarget.previousBootId && card.bootId === flow.installTarget.previousBootId) {
    return { ok: false, reason: 'stale-boot' };
  }
  return { ok: true, flow: completeCardInstall(flow, {
    operation: flow.operation,
    cardId: actual.id,
    firmwareVersion: actual.firmwareVersion,
    buildId: actual.buildId,
    postFlashNetwork: stationIp ? { state: 'station', stationIp } : undefined,
  }, { now }) };
}

export function adaptCardRestorationReadback({ method, endpoint, response } = {}) {
  if (method !== 'GET' || endpoint !== '/api/firmware-info' || !response || typeof response !== 'object' || Array.isArray(response)) {
    throw new Error('Project restoration requires an independent firmware-info GET read-back');
  }
  const evidence = Object.freeze({
    source: 'firmware-info-readback',
    method: 'GET',
    cardId: text(response.cardId || response.id, 64),
    firmwareVersion: text(response.firmwareVersion, 48),
    buildId: text(response.buildId || response.firmwareBuild || response.build, 96),
    projectRevision: Number(response.projectRevision),
    projectFingerprint: text(response.projectFingerprint, 64),
    productionJobId: text(response.productionJobId, 96),
    productionJobDigest: text(response.productionJobDigest, 64).toLowerCase(),
  });
  CARD_RESTORATION_READBACKS.add(evidence);
  return evidence;
}

export function bindCardWiringActivationEvidence(status = {}, readback = {}) {
  if (!status || status.state !== 'staged' || status.ok !== true || !status.raw
    || text(status.raw.activationId, 128) !== text(status.activationId, 128)
    || !text(status.activationId, 128)) {
    throw new Error('The wiring candidate requires the normalized card-issued activation response');
  }
  if (!isCardWiringCandidateReadback(readback) || readback.state !== 'staged'
    || text(readback.activationId, 128) !== text(status.activationId, 128)) {
    throw new Error('The wiring candidate requires an independent exact candidate-status GET read-back');
  }
  const evidence = Object.freeze({
    source: 'card-activation-with-readback',
    activationId: text(status.activationId, 128),
    cardId: readback.cardId,
    firmwareVersion: readback.firmwareVersion,
    buildId: readback.buildId,
    projectRevision: readback.projectRevision,
    projectFingerprint: readback.projectFingerprint,
    productionJobId: readback.productionJobId,
    productionJobDigest: readback.productionJobDigest,
    pendingWiring: Object.freeze(candidateWiringIdentity(readback)),
  });
  CARD_WIRING_ACTIVATION_EVIDENCE.add(evidence);
  return evidence;
}

export function markCardProjectRestored(flow, acknowledgement = {}, { now = Date.now() } = {}) {
  requireFlow(flow);
  if (flow.stage !== 'set-up-card' || !flow.cardAcknowledgedAt) throw new Error('The exact installed card must acknowledge its firmware before restoration');
  if (!CARD_RESTORATION_READBACKS.has(acknowledgement)) {
    throw new Error('Project restoration requires an independent card read-back');
  }
  if (text(acknowledgement.cardId, 64) !== flow.expectedCard.id) throw new Error('Project restoration was not acknowledged by the expected card');
  if (text(acknowledgement.firmwareVersion, 48) !== flow.expectedCard.firmwareVersion) throw new Error('Project restoration read-back has the wrong firmware version');
  if (text(acknowledgement.buildId, 96) !== flow.expectedCard.buildId) throw new Error('Project restoration read-back has the wrong firmware build');
  if (Number(acknowledgement.projectRevision) !== flow.project.revision) throw new Error('The card did not acknowledge the saved Studio project revision');
  if (text(acknowledgement.projectFingerprint, 32) !== flow.project.fingerprint) throw new Error('The card did not acknowledge the saved Studio project revision');
  if (flow.flowType === 'production-job' && (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/.test(flow.project.productionJobId || '')
    || text(acknowledgement.productionJobId, 96) !== flow.project.productionJobId
    || !/^[a-f0-9]{64}$/.test(flow.project.productionJobDigest || '')
    || text(acknowledgement.productionJobDigest, 64).toLowerCase() !== flow.project.productionJobDigest)) {
    throw new Error('The card did not acknowledge the exact production job identity');
  }
  return {
    ...clone(flow),
    stage: 'check-lights',
    updatedAt: Math.max(Number(now), Number(flow.updatedAt)),
    project: {
      ...clone(flow.project),
      restoredAt: Math.max(Number(now), Number(flow.updatedAt)),
      restoredFingerprint: flow.project.fingerprint,
    },
  };
}

export function stageCardProjectForPhysicalCheck(flow, acknowledgement = {}, { now = Date.now() } = {}) {
  requireFlow(flow);
  if (flow.stage !== 'set-up-card' || !flow.cardAcknowledgedAt) throw new Error('The exact installed card must acknowledge its firmware before restoration');
  if (!CARD_WIRING_ACTIVATION_EVIDENCE.has(acknowledgement)) throw new Error('The wiring candidate requires card-issued activation evidence with independent read-back');
  if (text(acknowledgement.cardId, 64) !== flow.expectedCard.id) throw new Error('Project restoration was not staged on the expected card');
  if (text(acknowledgement.firmwareVersion, 48) !== flow.expectedCard.firmwareVersion) throw new Error('The staged project read-back has the wrong firmware version');
  if (text(acknowledgement.buildId, 96) !== flow.expectedCard.buildId) throw new Error('The staged project read-back has the wrong firmware build');
  if (Number(acknowledgement.projectRevision) !== flow.project.revision) throw new Error('The staged project read-back has the wrong project revision');
  if (text(acknowledgement.projectFingerprint, 32) !== flow.project.fingerprint) throw new Error('The staged project is not the saved Studio revision');
  if (flow.flowType === 'production-job'
    && (text(acknowledgement.productionJobId, 96) !== flow.project.productionJobId
      || text(acknowledgement.productionJobDigest, 64).toLowerCase() !== flow.project.productionJobDigest)) {
    throw new Error('The staged project read-back has the wrong production job identity');
  }
  const activationId = text(acknowledgement.activationId, 128);
  if (!activationId) throw new Error('The card did not return a wiring activation identifier');
  return {
    ...clone(flow),
    stage: 'check-lights',
    updatedAt: Math.max(Number(now), Number(flow.updatedAt)),
    project: {
      ...clone(flow.project),
      pendingActivationId: activationId,
      pendingWiring: clone(acknowledgement.pendingWiring),
      wiringEvidenceState: '',
    },
  };
}

export function returnCardProjectToSetupAfterLightCheck(flow, { now = Date.now() } = {}) {
  requireFlow(flow);
  if (flow.stage !== 'check-lights' || !text(flow.project.pendingActivationId, 128)) {
    throw new Error('The card setup is not awaiting a temporary wiring light check');
  }
  return {
    ...clone(flow),
    stage: 'set-up-card',
    updatedAt: Math.max(Number(now), Number(flow.updatedAt)),
    project: {
      ...clone(flow.project),
      restoredAt: null,
      restoredFingerprint: '',
      pendingActivationId: '',
      pendingWiring: null,
      wiringEvidenceState: '',
    },
  };
}

function requireFlow(flow) {
  if (!flow || flow.version !== VERSION || !CARD_COMMISSIONING_STAGES.includes(flow.stage)) {
    throw new Error('Invalid card commissioning progress');
  }
  if (flow.flowType !== undefined && !['studio-project', 'production-job'].includes(flow.flowType)) throw new Error('Invalid card commissioning type');
  if (!Number.isSafeInteger(flow.registryGeneration ?? 0) || (flow.registryGeneration ?? 0) < 0) throw new Error('Invalid card commissioning generation');
  if (flow.flowType === 'production-job' && (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/.test(flow.project?.productionJobId || '')
    || !/^[a-f0-9]{64}$/.test(flow.project?.productionJobDigest || ''))) throw new Error('Invalid card commissioning production job');
  if (flow.flowType !== 'production-job' && ((flow.project?.productionJobId || '') !== '' || (flow.project?.productionJobDigest || '') !== '')) {
    throw new Error('Invalid card commissioning production type invariant');
  }
  if (!/^[A-Za-z0-9_-]{16,96}$/.test(flow.flowId || '') || !SOURCES.has(flow.source) || !OPERATIONS.has(flow.operation)
    || !['clean-recovery', 'preserve-in-place'].includes(flow.strategy)
    || !Number.isSafeInteger(flow.createdAt) || !Number.isSafeInteger(flow.updatedAt)
    || flow.createdAt < 0 || flow.updatedAt < flow.createdAt
    || !['unknown', 'preserved', 'setup-required', 'setup-joined', 'station-detected', 'connected'].includes(flow.networkState)
    || (flow.acceptedResultId !== undefined && flow.acceptedResultId !== '' && !/^[A-Za-z0-9_-]{16,96}$/.test(flow.acceptedResultId))
    || !flow.project || !text(flow.project.recordId, 128)
    || !Number.isSafeInteger(flow.project.revision) || flow.project.revision < 0
    || !Number.isSafeInteger(flow.project.generation) || flow.project.generation < 0
    || !/^[a-f0-9]{16}$/.test(flow.project.fingerprint || '')) {
    throw new Error('Invalid card commissioning progress');
  }
  const postFlashDetection = flow.postFlashDetection ?? '';
  const stationHost = flow.stationHost ?? '';
  if (!POST_FLASH_DETECTIONS.includes(postFlashDetection)) throw new Error('Invalid card commissioning network detection');
  if (stationHost !== '' && usableCardStationIp(stationHost) !== stationHost) throw new Error('Invalid card commissioning network address');
  // 'station-detected' is what suppresses the hotspot instructions entirely, so
  // it may never exist without both the serial proof and a reachable address.
  if (flow.networkState === 'station-detected' && (postFlashDetection !== 'station' || !stationHost)) {
    throw new Error('Invalid card commissioning network detection');
  }
  if (flow.project.productionJobDigest !== undefined && flow.project.productionJobDigest !== ''
    && !/^[a-f0-9]{64}$/.test(flow.project.productionJobDigest)) throw new Error('Invalid card commissioning production job');
  if (flow.project.productionJobId !== undefined && flow.project.productionJobId !== ''
    && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/.test(flow.project.productionJobId)) throw new Error('Invalid card commissioning production job');
  if (!flow.project?.snapshot || fingerprintCommissioningProject(flow.project.snapshot) !== flow.project.fingerprint) {
    throw new Error('The saved commissioning project revision is invalid');
  }
  if (text(flow.project.pendingActivationId, 128)) {
    if (flow.project.pendingWiring === null
      && flow.project.wiringEvidenceState === 'legacy-inconclusive') {
      // Older staged flows did not retain an authoritative wiring identity.
      // They may still roll back/retry, but cannot pass final confirmation.
    } else {
      const expected = candidateWiringIdentity(flow.project.pendingWiring || {});
      if (stableJson(expected) !== stableJson(flow.project.pendingWiring)) {
        throw new Error('The saved commissioning wiring identity is invalid');
      }
    }
  } else if (flow.project.pendingWiring !== undefined && flow.project.pendingWiring !== null) {
    throw new Error('The saved commissioning wiring identity has no active transaction');
  }
  if (flow.project.wiringEvidenceState !== undefined
    && flow.project.wiringEvidenceState !== ''
    && !(text(flow.project.pendingActivationId, 128)
      && flow.project.pendingWiring === null
      && flow.project.wiringEvidenceState === 'legacy-inconclusive')) {
    throw new Error('The saved commissioning wiring evidence state is invalid');
  }
  if (flow.usbWifiAttempt != null) {
    const attempt = flow.usbWifiAttempt;
    if (flow.source !== 'web-serial' || !['install-current-release', 'inspect-card'].includes(flow.operation)
      || flow.stage !== 'install-safely' || !Number.isSafeInteger(flow.installTarget?.buildNumber)
      || !attempt || typeof attempt !== 'object' || Array.isArray(attempt)
      || Object.keys(attempt).some(key => !['id', 'bootId', 'generation'].includes(key))
      || !/^[a-f0-9-]{36}$/i.test(attempt.id || '') || !text(attempt.bootId, 96)
      || (attempt.generation !== null && (!Number.isSafeInteger(attempt.generation) || attempt.generation < 1))) {
      throw new Error('Invalid USB Wi-Fi recovery identity');
    }
  }
  if (flow.stage !== 'install-safely') {
    const expected = flow.expectedCard || {};
    if (!/^lw-[a-f0-9]{12}$/.test(expected.id || '') || !text(expected.firmwareVersion, 48)
      || !/^[a-f0-9]{40}$/.test(expected.buildId || '')) throw new Error('Invalid card commissioning identity');
  }
  if (flow.stage === 'check-lights' && !flow.project.restoredAt && !text(flow.project.pendingActivationId, 128)) {
    throw new Error('Invalid card commissioning restoration');
  }
  return flow;
}

function notify(flow) {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(CARD_COMMISSIONING_CHANGED_EVENT, { detail: { flowId: flow?.flowId || '' } }));
  }
}

function emptyRegistry() { return { version: REGISTRY_VERSION, revision: 0, flows: {} }; }

function parseRegistry(storage, now = Date.now()) {
  const raw = storage?.getItem?.(CARD_COMMISSIONING_STORAGE_KEY);
  if (!raw) return { registry: emptyRegistry(), error: 'missing' };
  try {
    if (raw.length > MAX_BYTES) throw new Error('oversize registry');
    const parsed = JSON.parse(raw);
    if (parsed?.version !== REGISTRY_VERSION || !Number.isSafeInteger(parsed.revision) || parsed.revision < 0
      || !parsed.flows || typeof parsed.flows !== 'object') throw new Error('bad registry');
    if (Object.keys(parsed.flows).length > MAX_FLOWS) throw new Error('oversize registry');
    const flows = {};
    let leaseError = false;
    for (const [flowId, entry] of Object.entries(parsed.flows)) {
      if (!entry?.flow || !Number.isSafeInteger(entry.expiresAt) || entry.expiresAt <= now || entry.expiresAt > now + FLOW_TTL_MS
        || flowId !== entry.flow.flowId) continue;
      const flow = migratePersistedFlow(entry.flow);
      requireFlow(flow);
      let restoreLease = null;
      if (entry.restoreLease) {
        const lease = entry.restoreLease;
        const valid = lease && lease.flowId === flowId && lease.cardId === flow.expectedCard?.id
          && lease.projectFingerprint === flow.project.fingerprint && /^[A-Za-z0-9_-]{16,96}$/.test(lease.id || '')
          && Number.isSafeInteger(lease.flowGeneration) && lease.flowGeneration === (flow.registryGeneration ?? 0)
          && ['claimed', 'mutating'].includes(lease.state) && Number.isSafeInteger(lease.expiresAt)
          && lease.expiresAt > now && lease.expiresAt <= now + RESTORE_LEASE_MS
          && (lease.state !== 'mutating' || /^[A-Za-z0-9_-]{16,96}$/.test(lease.fencingToken || ''));
        if (valid) restoreLease = lease;
        else leaseError = true;
      }
      let restoreAttempt = null;
      if (entry.restoreAttempt) {
        const attempt = entry.restoreAttempt;
        const valid = attempt.flowId === flowId && attempt.cardId === flow.expectedCard?.id
          && attempt.projectFingerprint === flow.project.fingerprint
          && Number.isSafeInteger(attempt.flowGeneration) && attempt.flowGeneration === (flow.registryGeneration ?? 0)
          && /^[A-Za-z0-9_-]{16,96}$/.test(attempt.id || '') && /^[A-Za-z0-9_-]{16,96}$/.test(attempt.fencingToken || '')
          && attempt.phase === 'post-started' && Number.isSafeInteger(attempt.startedAt) && attempt.startedAt >= flow.createdAt
          && (attempt.activationId === '' || /^[A-Za-z0-9_-]{1,128}$/.test(attempt.activationId || ''));
        if (!valid) throw new Error('invalid restore attempt');
        restoreAttempt = attempt;
      }
      flows[flowId] = { flow, tabId: text(entry.tabId, 96), expiresAt: Number(entry.expiresAt), restoreLease, restoreAttempt };
    }
    return { registry: { version: REGISTRY_VERSION, revision: parsed.revision, flows }, error: leaseError ? 'invalid-lease' : '' };
  } catch { return { registry: emptyRegistry(), error: 'corrupt' }; }
}

function activeFlowId(sessionStorage, explicitFlowId) {
  return text(explicitFlowId || sessionStorage?.getItem?.(CARD_COMMISSIONING_ACTIVE_KEY), 96);
}

function persistRegistry(storage, registry) {
  const encoded = JSON.stringify(registry);
  if (encoded.length > MAX_BYTES) throw new Error('Commissioning storage is full. Finish or clear an older card setup, then retry.');
  storage.setItem(CARD_COMMISSIONING_STORAGE_KEY, encoded);
  if (storage.getItem(CARD_COMMISSIONING_STORAGE_KEY) !== encoded) throw new Error('Commissioning storage verification failed. Nothing was changed.');
}

function withIndexedDbCoordinator(indexedDB, callback) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(IDB_COORDINATOR_DB, 1);
    open.onupgradeneeded = () => { if (!open.result.objectStoreNames.contains('mutex')) open.result.createObjectStore('mutex'); };
    open.onerror = () => reject(open.error || new Error('IndexedDB coordinator could not open.'));
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('mutex', 'readwrite');
      const store = tx.objectStore('mutex');
      let result;
      let callbackError = null;
      const request = store.get('registry');
      request.onerror = () => { callbackError = request.error || new Error('IndexedDB coordinator failed.'); try { tx.abort(); } catch {} };
      request.onsuccess = () => {
        try {
          result = callback(() => {});
          if (result?.then) throw new Error('Commissioning mutation callback must remain synchronous.');
          store.put(makeFlowId(), 'registry');
        } catch (error) { callbackError = error; try { tx.abort(); } catch {} }
      };
      tx.oncomplete = () => { db.close(); resolve(result); };
      tx.onabort = tx.onerror = () => { db.close(); reject(callbackError || tx.error || new Error('IndexedDB coordinator failed.')); };
    };
  });
}

function withNodeCoordinator(storage, callback) {
  const previous = NODE_STORAGE_QUEUES.get(storage) || Promise.resolve();
  const current = previous.catch(() => {}).then(() => callback(() => {}));
  NODE_STORAGE_QUEUES.set(storage, current.catch(() => {}));
  return current;
}

async function withRegistryMutation({ storage, locks = globalThis.navigator?.locks, indexedDB = globalThis.indexedDB } = {}, callback) {
  if (locks?.request) return locks.request('lightweaver.card-commissioning-registry.v2', { mode: 'exclusive' }, () => callback(() => {}));
  if (indexedDB?.open) return withIndexedDbCoordinator(indexedDB, callback);
  if (typeof window === 'undefined' && storage) return withNodeCoordinator(storage, callback);
  throw new Error('Atomic card setup storage is unavailable in this browser.');
}

export function inspectCardCommissioning({ storage = defaultStorage(), sessionStorage = defaultSessionStorage(), flowId, now = Date.now() } = {}) {
  if (!storage?.getItem) return { flow: null, error: 'unavailable' };
  const parsed = parseRegistry(storage, now);
  const id = activeFlowId(sessionStorage, flowId) || (!sessionStorage?.getItem ? Object.keys(parsed.registry.flows)[0] : '');
  if (!id) return { flow: null, error: parsed.error === 'corrupt' ? 'corrupt' : 'missing' };
  return { flow: parsed.registry.flows[id]?.flow || null, error: parsed.registry.flows[id] ? parsed.error : (parsed.error === 'corrupt' ? 'corrupt' : 'missing') };
}

export async function writeCardCommissioning(flow, { storage = defaultStorage(), sessionStorage = defaultSessionStorage(), tabId = '', now = Date.now, locks, indexedDB } = {}) {
  if (!storage?.setItem) return false;
  requireFlow(flow);
  return withRegistryMutation({ storage, locks, indexedDB }, assertOwner => {
    const timestamp = now();
    const serializable = clone(flow);
    const { registry } = parseRegistry(storage, timestamp);
    const baseRevision = registry.revision;
    const existing = registry.flows[flow.flowId];
    const callerGeneration = flow.registryGeneration ?? 0;
    const authoritativeGeneration = existing?.flow?.registryGeneration ?? 0;
    if (existing && callerGeneration !== authoritativeGeneration) throw new Error('This card setup state is stale. Reload its authoritative progress before continuing.');
    if (!existing && callerGeneration !== 0) throw new Error('This card setup generation has no authoritative registry entry.');
    serializable.registryGeneration = authoritativeGeneration + 1;
    registry.flows[flow.flowId] = {
      flow: serializable, tabId: text(tabId, 96), expiresAt: timestamp + FLOW_TTL_MS,
      restoreLease: flow.stage === 'check-lights' ? null : existing?.restoreLease || null,
      restoreAttempt: flow.stage === 'check-lights' ? null : existing?.restoreAttempt || null,
    };
    const overflow = Object.keys(registry.flows).length - MAX_FLOWS;
    if (overflow > 0) {
      const evictable = Object.entries(registry.flows)
        .filter(([id, entry]) => id !== flow.flowId && !entry.restoreLease && !entry.restoreAttempt)
        .sort((a, b) => Number(a[1].flow.updatedAt) - Number(b[1].flow.updatedAt));
      if (evictable.length < overflow) throw new Error('Card setup storage is full with active restores. Finish or recover an active setup before starting another.');
      for (const [id] of evictable.slice(0, overflow)) delete registry.flows[id];
    }
    registry.revision = baseRevision + 1;
    assertOwner?.();
    if (parseRegistry(storage, timestamp).registry.revision !== baseRevision) throw new Error('Card setup registry changed during mutation.');
    persistRegistry(storage, registry);
    flow.registryGeneration = serializable.registryGeneration;
    sessionStorage?.setItem?.(CARD_COMMISSIONING_ACTIVE_KEY, flow.flowId);
    notify(serializable);
    return true;
  });
}

export function readCardCommissioning(options = {}) {
  return inspectCardCommissioning(options).flow;
}

export async function claimCardRestoration(flow, { storage = defaultStorage(), sessionStorage = defaultSessionStorage(), ownerId = makeFlowId(), now = Date.now, locks, indexedDB } = {}) {
  requireFlow(flow);
  return withRegistryMutation({ storage, locks, indexedDB }, assertOwner => {
  const timestamp = now();
  const { registry } = parseRegistry(storage, timestamp);
  const baseRevision = registry.revision;
  const entry = registry.flows[flow.flowId];
  const authoritative = entry?.flow;
  const authoritativeGeneration = authoritative?.registryGeneration ?? 0;
  if (!entry || authoritative.project.fingerprint !== flow.project.fingerprint || authoritative.expectedCard?.id !== flow.expectedCard?.id) return { ok: false, reason: 'missing-flow' };
  if ((flow.registryGeneration ?? 0) !== authoritativeGeneration) return { ok: false, reason: 'stale-flow' };
  if (authoritative.stage !== 'set-up-card' || !authoritative.cardAcknowledgedAt
    || authoritative.project.restoredAt || authoritative.project.pendingActivationId) return { ok: false, reason: 'not-eligible' };
  if (entry.restoreAttempt) return { ok: false, reason: 'recovery-required' };
  if (entry.restoreLease && Number(entry.restoreLease.expiresAt) > timestamp) return { ok: false, reason: 'restore-in-progress' };
  const lease = { id: ownerId, state: 'claimed', flowId: flow.flowId, flowGeneration: authoritativeGeneration, cardId: flow.expectedCard.id, projectFingerprint: flow.project.fingerprint, expiresAt: timestamp + RESTORE_LEASE_MS };
  entry.restoreLease = lease;
  registry.revision = baseRevision + 1;
  assertOwner?.();
  if (parseRegistry(storage, timestamp).registry.revision !== baseRevision) throw new Error('Card setup registry changed during restore claim.');
  persistRegistry(storage, registry);
  sessionStorage?.setItem?.(CARD_COMMISSIONING_ACTIVE_KEY, flow.flowId);
  const verified = parseRegistry(storage, timestamp).registry.flows[flow.flowId]?.restoreLease;
  return verified?.id === ownerId ? { ok: true, lease } : { ok: false, reason: 'restore-in-progress' };
  });
}

export async function claimCardLightCheckMutation(flow, {
  storage = defaultStorage(), sessionStorage = defaultSessionStorage(), ownerId = makeFlowId(),
  now = Date.now, locks, indexedDB,
} = {}) {
  requireFlow(flow);
  return withRegistryMutation({ storage, locks, indexedDB }, assertOwner => {
    const timestamp = now();
    const { registry } = parseRegistry(storage, timestamp);
    const baseRevision = registry.revision;
    const entry = registry.flows[flow.flowId];
    const authoritative = entry?.flow;
    const authoritativeGeneration = authoritative?.registryGeneration ?? 0;
    if (!entry || authoritative.project.fingerprint !== flow.project.fingerprint
      || authoritative.expectedCard?.id !== flow.expectedCard?.id) return { ok: false, reason: 'missing-flow' };
    if ((flow.registryGeneration ?? 0) !== authoritativeGeneration) return { ok: false, reason: 'stale-flow' };
    if (authoritative.stage !== 'check-lights' || !authoritative.cardAcknowledgedAt) {
      return { ok: false, reason: 'not-eligible' };
    }
    if (entry.restoreLease && Number(entry.restoreLease.expiresAt) > timestamp) {
      return { ok: false, reason: 'light-check-in-progress' };
    }
    const lease = {
      id: ownerId, state: 'claimed', flowId: flow.flowId,
      flowGeneration: authoritativeGeneration, cardId: flow.expectedCard.id,
      projectFingerprint: flow.project.fingerprint, expiresAt: timestamp + RESTORE_LEASE_MS,
    };
    entry.restoreLease = lease;
    registry.revision = baseRevision + 1;
    assertOwner?.();
    if (parseRegistry(storage, timestamp).registry.revision !== baseRevision) {
      throw new Error('Card setup registry changed during light-check claim.');
    }
    persistRegistry(storage, registry);
    sessionStorage?.setItem?.(CARD_COMMISSIONING_ACTIVE_KEY, flow.flowId);
    const verified = parseRegistry(storage, timestamp).registry.flows[flow.flowId]?.restoreLease;
    return verified?.id === ownerId ? { ok: true, lease } : { ok: false, reason: 'light-check-in-progress' };
  });
}

export async function beginCardLightCheckMutation(flow, lease, {
  storage = defaultStorage(), now = Date.now, locks, indexedDB,
} = {}) {
  requireFlow(flow);
  return withRegistryMutation({ storage, locks, indexedDB }, assertOwner => {
    const timestamp = now();
    const { registry } = parseRegistry(storage, timestamp);
    const baseRevision = registry.revision;
    const entry = registry.flows[flow.flowId];
    if (!entry?.restoreLease || entry.restoreLease.id !== lease?.id || entry.restoreLease.state !== 'claimed'
      || (flow.registryGeneration ?? 0) !== (entry.flow.registryGeneration ?? 0)
      || entry.restoreLease.flowGeneration !== (entry.flow.registryGeneration ?? 0)
      || entry.flow.stage !== 'check-lights' || !entry.flow.cardAcknowledgedAt) {
      return { ok: false, reason: 'light-check-claim-lost' };
    }
    const fencingToken = makeFlowId();
    entry.restoreLease = { ...entry.restoreLease, state: 'mutating', fencingToken };
    registry.revision = baseRevision + 1;
    assertOwner?.();
    if (parseRegistry(storage, timestamp).registry.revision !== baseRevision) {
      throw new Error('Card setup registry changed before the light-check mutation.');
    }
    persistRegistry(storage, registry);
    return { ok: true, fencingToken };
  });
}

export function verifyCardLightCheckMutation(flow, leaseId, fencingToken, {
  storage = defaultStorage(), now = Date.now(),
} = {}) {
  const entry = parseRegistry(storage, now).registry.flows[flow?.flowId];
  const lease = entry?.restoreLease;
  return Boolean(lease && lease.id === leaseId && lease.state === 'mutating'
    && lease.fencingToken === fencingToken
    && lease.flowGeneration === (entry.flow.registryGeneration ?? 0)
    && (flow.registryGeneration ?? 0) === (entry.flow.registryGeneration ?? 0)
    && entry.flow.stage === 'check-lights' && entry.flow.cardAcknowledgedAt
    && lease.cardId === flow.expectedCard?.id
    && lease.projectFingerprint === flow.project?.fingerprint && lease.expiresAt > now);
}

export async function beginCardRestorationMutation(flow, lease, { storage = defaultStorage(), now = Date.now, locks, indexedDB } = {}) {
  requireFlow(flow);
  return withRegistryMutation({ storage, locks, indexedDB }, assertOwner => {
    const timestamp = now();
    const { registry } = parseRegistry(storage, timestamp);
    const baseRevision = registry.revision;
    const entry = registry.flows[flow.flowId];
    if (!entry?.restoreLease || entry.restoreLease.id !== lease?.id || entry.restoreLease.state !== 'claimed'
      || (flow.registryGeneration ?? 0) !== (entry.flow.registryGeneration ?? 0) || entry.restoreLease.flowGeneration !== (entry.flow.registryGeneration ?? 0)
      || entry.flow.stage !== 'set-up-card' || !entry.flow.cardAcknowledgedAt) return { ok: false, reason: 'restore-claim-lost' };
    const fencingToken = makeFlowId();
    entry.restoreLease = { ...entry.restoreLease, state: 'mutating', fencingToken };
    entry.restoreAttempt = {
      id: entry.restoreLease.id, fencingToken, phase: 'post-started', flowId: flow.flowId,
      flowGeneration: entry.flow.registryGeneration ?? 0,
      cardId: flow.expectedCard.id, projectFingerprint: flow.project.fingerprint,
      startedAt: timestamp, activationId: '',
    };
    registry.revision = baseRevision + 1;
    assertOwner?.();
    if (parseRegistry(storage, timestamp).registry.revision !== baseRevision) throw new Error('Card setup registry changed before project restore.');
    persistRegistry(storage, registry);
    return { ok: true, fencingToken };
  });
}

export function verifyCardRestorationMutation(flow, leaseId, fencingToken, { storage = defaultStorage(), now = Date.now() } = {}) {
  const entry = parseRegistry(storage, now).registry.flows[flow?.flowId];
  const lease = entry?.restoreLease;
  return Boolean(lease && lease.id === leaseId && lease.state === 'mutating' && lease.fencingToken === fencingToken
    && lease.flowGeneration === (entry.flow.registryGeneration ?? 0) && (flow.registryGeneration ?? 0) === (entry.flow.registryGeneration ?? 0)
    && entry.flow.stage === 'set-up-card' && entry.flow.cardAcknowledgedAt
    && lease.cardId === flow.expectedCard?.id && lease.projectFingerprint === flow.project?.fingerprint && lease.expiresAt > now);
}

export function readCardRestorationAttempt(flow, { storage = defaultStorage(), now = Date.now() } = {}) {
  requireFlow(flow);
  return clone(parseRegistry(storage, now).registry.flows[flow.flowId]?.restoreAttempt || null);
}

export function readCardRestorationLease(flow, { storage = defaultStorage(), now = Date.now() } = {}) {
  requireFlow(flow);
  return clone(parseRegistry(storage, now).registry.flows[flow.flowId]?.restoreLease || null);
}

export async function recordCardRestorationResponse(flow, leaseId, fencingToken, response = {}, { storage = defaultStorage(), now = Date.now, locks, indexedDB } = {}) {
  return withRegistryMutation({ storage, locks, indexedDB }, assertOwner => {
    const timestamp = now();
    const { registry } = parseRegistry(storage, timestamp);
    const baseRevision = registry.revision;
    const entry = registry.flows[flow.flowId];
    const attempt = entry?.restoreAttempt;
    if (!attempt || attempt.id !== leaseId || attempt.fencingToken !== fencingToken) return false;
    attempt.activationId = text(response.activationId, 128);
    registry.revision = baseRevision + 1;
    assertOwner?.();
    if (parseRegistry(storage, timestamp).registry.revision !== baseRevision) throw new Error('Card setup registry changed after project restore response.');
    persistRegistry(storage, registry);
    return true;
  });
}

export async function releaseCardRestoration(flowId, leaseId, { storage = defaultStorage(), now = Date.now, locks, indexedDB } = {}) {
  return withRegistryMutation({ storage, locks, indexedDB }, assertOwner => {
  const timestamp = now();
  const { registry } = parseRegistry(storage, timestamp);
  const baseRevision = registry.revision;
  const entry = registry.flows[text(flowId, 96)];
  if (!entry?.restoreLease || entry.restoreLease.id !== leaseId) return false;
  entry.restoreLease = null;
  registry.revision = baseRevision + 1;
  assertOwner?.();
  if (parseRegistry(storage, timestamp).registry.revision !== baseRevision) throw new Error('Card setup registry changed during restore release.');
  persistRegistry(storage, registry);
  return true;
  });
}

export async function clearCardCommissioning({ storage = defaultStorage(), sessionStorage = defaultSessionStorage(), flowId, now = Date.now, locks, indexedDB } = {}) {
  if (!storage?.removeItem) return false;
  return withRegistryMutation({ storage, locks, indexedDB }, assertOwner => {
  const timestamp = now();
  const id = activeFlowId(sessionStorage, flowId);
  const { registry } = parseRegistry(storage, timestamp);
  const baseRevision = registry.revision;
  if (id) delete registry.flows[id];
  registry.revision = baseRevision + 1;
  assertOwner?.();
  if (parseRegistry(storage, timestamp).registry.revision !== baseRevision) throw new Error('Card setup registry changed during clear.');
  persistRegistry(storage, registry);
  sessionStorage?.removeItem?.(CARD_COMMISSIONING_ACTIVE_KEY);
  notify(null);
  return true;
  });
}


// A browser connection callback may keep waiting for a popup or stale host.
// Its completion cannot hold the setup retry budget or survive unmount.
export function waitForCommissioningReconnect(connect, { timeoutMs = 4000, signal } = {}) {
  return new Promise(resolve => {
    let timer;
    let finished = false;
    const finish = result => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      resolve(result);
    };
    const cancel = () => finish('cancelled');
    if (signal?.aborted) { cancel(); return; }
    signal?.addEventListener('abort', cancel, { once: true });
    timer = setTimeout(() => finish('timeout'), Math.max(0, timeoutMs));
    try { Promise.resolve(connect()).then(() => finish('settled'), () => finish('settled')); }
    catch { finish('settled'); }
  });
}
