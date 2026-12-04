import { captureCardMutation, fetchCardMutation } from './cardTransport.js';
// Client for pushing a runtime config from the designer to a live Lightweaver
// card. Mirrors the firmware's /api/config POST endpoint.
//
// Hostname resolution: the designer remembers the most recently used card.
// Mixed-content is a real concern when the designer runs on HTTPS (it does at
// led.mandalacodes.com) - fetches to plain HTTP local hosts will
// be blocked by the browser. The client surfaces that as a typed error the
// UI handles by showing a copy-paste fallback.

import { looksDroppedBySave, lookLossMessage, looksRemovedByOwner, saveWouldLoseLooks } from './lookLossGuard.js';
import {
  canPushDirectlyToCard,
  cardHostToUrl,
  discoverCardStatus,
  normalizeCardHost,
  readStoredCardHost,
  writeStoredCardHost,
} from './cardConnection.js';
import {
  hasCardBridgeInitialConfigAuthority,
  sendCardBridgeRequest,
} from './cardBridge.js';
import { guardDirectCardMutation, normalizeCardProjectEvidence } from './cardIdentity.js';
import {
  CardConfigCapacityError,
  prepareCardStoragePayload,
} from './cardStoragePayload.js';
import { connectedCardConfigLimitBytes } from './cardCapabilityEvidence.js';
import { classifyCardReadiness } from './cardReadiness.js';
import { assertCardOutputCapacity } from './cardHardwareContract.js';
import { stageCardWiringCandidate } from './cardWiringSafety.js';
import { runtimeConfigUsesKaleidoscope } from './cardKaleidoscope.js';
import { MAX_PRODUCTION_MAX_MILLIAMPS, MIN_PRODUCTION_MAX_MILLIAMPS, runtimeConfigUsesArrangementLines, runtimeConfigUsesSymmetry, runtimeConfigUsesWarmFade, runtimeConfigUsesZoneSets } from './cardRuntimeContract.js';
import { BENCH_DEFAULT_PORT_PIXELS, BENCH_PROJECT_ID } from './benchConfig.js';
import { hasColorJourneyRecipeCapability, runtimeConfigUsesColorJourney } from './colorJourneyNative.js';
import { runtimeConfigUsesShape, SHAPE_NEEDS_LAYOUT_MESSAGE, SHAPE_UNSUPPORTED_MESSAGE } from './shapePatternNative.js';
import { assignProductionWiringIdentity, productionWiringDigest } from './productionWiringIdentity.js';
import { WARM_FADE_UPDATE_MESSAGE } from './cardAction.js';
import { cardRewire } from './cardRewireRule.js';

export function getCardHostname() {
  return readStoredCardHost();
}

export function setCardHostname(host) {
  return writeStoredCardHost(host);
}

export function encodeCardConfigHandoffPayload(runtimePackage = {}) {
  const text = cardStorageJson(runtimePackage);
  if (typeof TextEncoder !== 'undefined' && typeof btoa === 'function') {
    const bytes = new TextEncoder().encode(text);
    let binary = '';
    const chunkSize = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      const chunk = bytes.subarray(offset, offset + chunkSize);
      binary += String.fromCharCode(...chunk);
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }
  return Buffer.from(text, 'utf8').toString('base64url');
}

export function cardStorageJson(runtimePackage = {}) {
  return prepareCardStoragePayload(runtimePackage).json;
}

export function decodeCardConfigHandoffPayload(payload = '') {
  const normalized = String(payload || '').replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
  if (typeof atob === 'function' && typeof TextDecoder !== 'undefined') {
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  }
  return Buffer.from(padded, 'base64').toString('utf8');
}

export function buildCardConfigHandoffUrl(host, runtimePackage = {}, { reboot = true } = {}) {
  const encoded = encodeCardConfigHandoffPayload(runtimePackage);
  const params = new URLSearchParams({ lwconfig: encoded });
  if (reboot) params.set('reboot', '1');
  return `${cardHostToUrl(host)}/#${params.toString()}`;
}

export class CardPushError extends Error {
  constructor(reason, message, cause, status = 0) {
    super(message);
    this.reason = reason; // 'mixed-content' | 'offline' | 'http' | 'unknown'
    // The card states WHY it refused, in the status code. Throwing that away
    // is how every refusal — a card still booting, an unknown zone, a pattern
    // it does not hold — arrived at the UI as one unrecognised failure with no
    // button on it.
    if (status) this.status = status;
    if (cause instanceof Error) this.cause = cause;
  }
}

export function assertCardKaleidoscopeSupport(runtimePackage, evidence) {
  if (!runtimeConfigUsesKaleidoscope(runtimePackage?.config || runtimePackage)) return true;
  if (!(Number(evidence?.capabilities?.kaleidoscopeReflectionPoints) >= 1)) {
    throw new CardPushError(
      'kaleidoscope-unsupported',
      'This card can preview streamed calibration frames, but its firmware cannot install standalone Kaleidoscope reflection points. Update the card firmware, then retry.',
    );
  }
  return true;
}

// Sides ride on two card config features: continuous zones and mirrored zones.
// A card whose firmware does not report `capabilities.symmetrySides` would
// ignore both silently and play each strip separately, so refuse to install.
export function assertCardSymmetrySupport(runtimePackage, evidence) {
  // A look that plays on its own set of zones needs firmware that holds sets;
  // older firmware would ignore `zoneSets` and play every look on the live zones.
  if (runtimeConfigUsesZoneSets(runtimePackage?.config || runtimePackage)
    && !(Number(evidence?.capabilities?.lookZoneSets) >= 1)) {
    throw new CardPushError('arrangement-unsupported', 'Update this card to play a different arrangement for each look in the playlist.');
  }
  if (!runtimeConfigUsesSymmetry(runtimePackage?.config || runtimePackage)) return true;
  if (!(Number(evidence?.capabilities?.symmetrySides) >= 1)) {
    throw new CardPushError('symmetry-unsupported', 'Update this card to play mirrored sides.');
  }
  // A layer that mirrors a layer drawn in several parts reads a source-only
  // line; older firmware would draw that line's own pattern over the layers.
  if (runtimeConfigUsesArrangementLines(runtimePackage?.config || runtimePackage)
    && !(Number(evidence?.capabilities?.layerArrangements) >= 1)) {
    throw new CardPushError('arrangement-unsupported', 'Update this card to play this arrangement: one of its mirrors copies a layer that plays in several parts.');
  }
  return true;
}

export function assertCardColorJourneySupport(runtimePackage, evidence) {
  if (!runtimeConfigUsesColorJourney(runtimePackage)) return true;
  const config = runtimePackage?.config || runtimePackage;
  if (config.looks.some(look => look.nativeRecipe?.kind === 'color-journey' && !hasColorJourneyRecipeCapability(evidence, look.nativeRecipe.journey?.version))) {
    throw new CardPushError(
      'color-journey-unsupported',
      'This card firmware cannot install standalone Color Journeys. Update the card firmware, then retry.',
    );
  }
  return true;
}

// A shape look plays natively from a recipe and an LED position table. A card
// without `shapePatterns` would not read the recipe, and a config with no
// position table (no layout to read positions from) would play the calm
// fallback, so both stop the save with a sentence before anything is sent.
export function assertCardShapeSupport(runtimePackage, evidence) {
  const config = runtimePackage?.config || runtimePackage;
  if (!runtimeConfigUsesShape(config)) return true;
  if (!(Number(evidence?.capabilities?.shapePatterns) >= 1)) {
    const error = new CardPushError('shape-unsupported', SHAPE_UNSUPPORTED_MESSAGE);
    error.delivery = 'not-sent';
    throw error;
  }
  if (!config.shapeMap?.sha) {
    const error = new CardPushError('shape-layout-missing', SHAPE_NEEDS_LAYOUT_MESSAGE);
    error.delivery = 'not-sent';
    throw error;
  }
  return true;
}

export function assertCardWarmFadeSupport(runtimePackage, evidence) {
  if (!runtimeConfigUsesWarmFade(runtimePackage) || Number(evidence?.capabilities?.warmFade) >= 1) return true;
  const error = new CardPushError('warm-fade-unsupported', WARM_FADE_UPDATE_MESSAGE);
  error.delivery = 'not-sent';
  throw error;
}

function isMixedContentBlocked() {
  return typeof window !== 'undefined' && !canPushDirectlyToCard(window.location.protocol);
}

function selectedTransport(options = {}) {
  if (options.transport === 'bridge' || options.transport === 'direct') return options.transport;
  return isMixedContentBlocked() ? 'bridge' : 'direct';
}

function bridgeRequest(type, payload, requestOptions, options = {}) {
  const requestImpl = options.bridgeRequestImpl || sendCardBridgeRequest;
  return requestImpl(type, payload, requestOptions);
}

// What an owner reads when the card answers a project save with a refusal.
// The card's raw reply ("card returned 400: {"ok":false,"error":"nvs write
// failed; …"}") was shown as-is; seen on a real card 2026-11-19. The raw text
// stays on error.detail for the connection log.
export function cardConfigRefusalMessage(status, text = '') {
  let said = '';
  try { said = String(JSON.parse(text)?.error || ''); } catch { said = ''; }
  if (/nvs write failed|too large for card storage|exceed storage limit/i.test(said || text)) {
    return 'The card has no room to store this project, so it kept the one it already had. Remove a look from the playlist, then save again.';
  }
  if (said) return `The card did not accept this project. It said: ${said}`;
  return `The card did not accept this project (code ${status}). Nothing on the card was changed by Studio; try again.`;
}

// A server error is ambiguous: the save may or may not have been kept. The
// raw reply ("card returned 503: {\"ok\":false}") used to reach the owner.
export function cardConfigServerErrorMessage(status) {
  return `The card could not confirm the save (code ${status}). Check what the card shows, then try saving again.`;
}

/**
 * Card reads before a save run on a card that may be briefly quiet (its Wi-Fi
 * re-associating: 4–12 s on the real card). A read that got no answer is
 * asked again — `tries` in all, `intervalMs` apart — before Studio says
 * anything. A card that answered and refused is never retried.
 */
// Measured on the real card (2026-11-21): status answers in ~3.4 s when it is
// busy, and it goes quiet 4–12 s on its own. Each try gets 6 s, and three
// tries a second apart cover about 20 s before Studio says anything
// (todo/plans/false-failures.md, F-C1). Was 3 s per try, which failed every
// try against a card answering in 3.4 s.
export const CARD_READ_RETRY = Object.freeze({ tries: 3, intervalMs: 1000, timeoutMs: 6000 });
// A card settling after the restart that follows a Find my strips Save answers
// in ~13–14 s about half the time (D11, real card). A save to such a card
// passes this as `readTimeoutMs`, and every read inside the save honours it.
export const CARD_SLOW_READ_MS = 15000;
const saveReadMs = (options = {}) => Number(options.readTimeoutMs) || CARD_READ_RETRY.timeoutMs;

export function isCardSilenceError(error) {
  if (!error) return false;
  const status = Number(error.status);
  if (Number.isFinite(status) && status >= 400) return false;
  if (error.delivery === 'rejected') return false;
  if (error.name === 'AbortError' || error.name === 'TypeError') return true;
  // Only "no answer" is retried. A card that answered with the wrong
  // identity, an old firmware, or a refusal said something; asking again
  // would only hide it.
  const reason = String(error.reason || '');
  return ['', 'readback', 'timeout', 'offline', 'bridge-timeout', 'runtime-rejected', 'no-answer',
    'read-back-missing', 'unreachable'].includes(reason);
}

/**
 * An mDNS name (lightweaver.local) that does not resolve fails at once with a
 * network error. That is not a quiet card: asking again only holds back the
 * fallback that finds the card by its address (192.168.4.1), by about 6 s.
 * A slow answer from a .local card (a timeout) is still asked again.
 */
export function isMdnsCardHost(host) {
  const name = String(host || '').trim().replace(/^https?:\/\//i, '').replace(/[/:].*$/, '');
  return /\.local\.?$/i.test(name);
}

export function isUnresolvedMdnsFailure(host, error) {
  return isMdnsCardHost(host) && error?.name === 'TypeError';
}

/** True only when the card gave no answer at all — never for an answer that said no. */
export function cardGaveNoAnswer(error) {
  if (!error) return false;
  if (error.name === 'AbortError' || error.name === 'TypeError') return true;
  return ['readback', 'timeout', 'offline', 'bridge-timeout', 'no-answer', 'read-back-missing', 'unreachable', 'restart-timeout']
    .includes(String(error.reason || ''));
}

export async function withCardReadRetry(read, {
  tries = CARD_READ_RETRY.tries,
  intervalMs = CARD_READ_RETRY.intervalMs,
  shouldRetry = isCardSilenceError,
  onRetry = () => {},
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  let lastError = null;
  for (let attempt = 0; attempt < Math.max(1, tries); attempt += 1) {
    if (attempt > 0) {
      onRetry(attempt, lastError);
      await sleep(intervalMs);
    }
    try {
      return await read();
    } catch (error) {
      lastError = error;
      if (!shouldRetry(error)) throw error;
    }
  }
  throw lastError;
}

/** The card answered, and has no room to store the change beside what it holds. */
export const CARD_STORAGE_FULL_MESSAGE = 'The card has no room to store this change next to what it holds now, so nothing was changed. If it is running the temporary Find-my-strips setup, clear that setup, then save again.';

export const CARD_DID_NOT_ANSWER_MESSAGE = 'The card did not answer. Check it has power and is on this Wi-Fi, then try again.';

async function postConfigToHost(host, runtimePackage, options = {}) {
  const url = `${cardHostToUrl(host)}/api/config`;
  const body = options.preparedPayload?.json || cardStorageJson(runtimePackage);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), options.timeoutMs || 6000);
  try {
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    const r = await fetchCardMutation(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: ctrl.signal,
    }, fetchImpl, options.writeBinding);
    if (!r.ok) {
      const text = await r.text().catch(() => '');
      const refused = r.status >= 400 && r.status < 500 && r.status !== 423;
      const error = new CardPushError('http', refused ? cardConfigRefusalMessage(r.status, text) : cardConfigServerErrorMessage(r.status), null, r.status);
      error.detail = `card returned ${r.status}: ${text || 'no body'}`;
      // A received client-error response is a refusal, not a lost save reply.
      // Server errors stay ambiguous: persistence may already have occurred.
      if (r.status >= 400 && r.status < 500) error.delivery = 'rejected';
      throw error;
    }
    const json = await r.json().catch(() => ({ ok: true }));
    const shouldReboot = json?.state !== 'staged' && (options.reboot === true ||
      json?.requiresReboot === true ||
      (options.reboot === 'if-needed' && await cardNeedsConfigReboot(host, runtimePackage, options)));
    if (shouldReboot) {
      // The save itself is already accepted and stored. Firmware restarts on
      // its own within 5 s of an accepted save (kConfigRestartFallbackMs), so
      // a reboot request the card is already too busy restarting to answer is
      // not a failed save — it was reported as "did not answer" before.
      let rebootRequest = 'sent';
      try { await requestCardReboot(host, options); } catch { rebootRequest = 'unconfirmed'; }
      return { ...json, rebooting: true, rebootRequest };
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

function normalizeOutputsForCompare(outputs = []) {
  return Array.isArray(outputs)
    ? outputs.map(output => ({
        pin: Number(output?.pin ?? output?.gpio),
        pixels: Number(output?.pixels ?? output?.pixelCount ?? output?.count),
      }))
    : [];
}

function outputPinsMatch(a = [], b = []) {
  const left = normalizeOutputsForCompare(a);
  const right = normalizeOutputsForCompare(b);
  if (left.length !== right.length) return false;
  return left.every((output, index) => output.pin === right[index]?.pin);
}

function outputsMatch(a = [], b = []) {
  const left = normalizeOutputsForCompare(a);
  const right = normalizeOutputsForCompare(b);
  if (left.length !== right.length) return false;
  return left.every((output, index) => (
    output.pin === right[index]?.pin &&
    output.pixels === right[index]?.pixels
  ));
}

function targetRuntimeOutputs(runtimePackage = {}) {
  return normalizeOutputsForCompare((runtimePackage.config || runtimePackage)?.led?.outputs);
}

function targetRuntimePiece(runtimePackage = {}) {
  return (runtimePackage.config || runtimePackage)?.piece || {};
}

function normalizePieceId(value = '') {
  return String(value || '').trim().toLowerCase();
}

export function cardConfigNeedsRebootFromInfo(current = {}, runtimePackage = {}) {
  const targetOutputs = targetRuntimeOutputs(runtimePackage);
  if (!targetOutputs.length) return false;
  return !outputsMatch(current?.outputs, targetOutputs);
}

export function cardConfigPinLayoutChangedFromInfo(current = {}, runtimePackage = {}) {
  const targetOutputs = targetRuntimeOutputs(runtimePackage);
  if (!targetOutputs.length) return false;
  return !outputPinsMatch(current?.outputs, targetOutputs);
}

// The schema limit is not the running buffer size. Crossing the allocation
// on an installed card must keep its working setup available during reboot.
export function cardPixelAllocationNeedsTest(current = {}, runtimePackage = {}) {
  if (current?.provisionalSetup === true || current?.knownGoodProject === false) return false;
  const allocated = Number(current?.pixelCapacity?.allocatedBoot ?? current?.capacity?.allocatedPixels ?? current?.allocatedPixels);
  const outputs = targetRuntimeOutputs(runtimePackage);
  return Number.isSafeInteger(allocated) && allocated > 0
    && outputs.reduce((sum, output) => sum + output.pixels, 0) > allocated;
}

export function assertCardPixelAllocationCanBeTested(current, runtimePackage) {
  if (cardPixelAllocationNeedsTest(current, runtimePackage) && current.pixelCapacity?.candidateRollback !== true) {
    const error = new CardPushError('allocation-test-needs-update', 'Update the card firmware before testing this longer count. The card still has its working setup.');
    error.delivery = 'not-sent';
    throw error;
  }
}

export function cardConfigRequiresWiringTest(current = {}, runtimePackage = {}, capabilities = current?.capabilities) {
  return cardConfigStructuralWiringChangedFromInfo(current, runtimePackage, capabilities)
    || cardPixelAllocationNeedsTest(current, runtimePackage);
}

// Whether this save is a rewire the card will stage for the light test. The
// rule itself lives in cardRewireRule.js and mirrors the firmware; this reads
// the card's reported capabilities from the same evidence unless told others.
export function cardConfigStructuralWiringChangedFromInfo(current = {}, runtimePackage = {}, capabilities = current?.capabilities) {
  return cardRewire(current, runtimePackage, capabilities).staged;
}

export async function assignCardWiringIdentityForChange(config, current = {}, { cryptoImpl } = {}) {
  if (!cardConfigRequiresWiringTest(current, config)) return config;
  const currentRevision = Number(current.wiringRevision) || 0;
  const revision = Number(config.wiringRevision) > currentRevision
    ? Number(config.wiringRevision) : currentRevision + 1;
  const expectedDigest = await productionWiringDigest(config.led, cryptoImpl);
  if (config.wiringDigest && config.wiringDigest !== expectedDigest) {
    throw new CardPushError('wiring-identity-mismatch', 'The prepared wiring digest does not match this project. Nothing was sent.');
  }
  return assignProductionWiringIdentity(config, { cryptoImpl, revision });
}

// During probation the card may report the candidate geometry and revision as
// its current status. Preparing a fresh install from that status must recover
// the existing candidate's identity, not increment it or leave it blank.
// A mismatch returns false so the deployment coordinator keeps its strict
// candidate-conflict decision and performs no configuration write.
export async function assignExactCandidateWiringIdentity(config, candidate = {}, expected = {}, { cryptoImpl } = {}) {
  const active = candidate.hasCandidate === true || ['staged', 'testing'].includes(candidate.state)
    || candidate.candidateState === 'awaiting-confirmation';
  if (!active || candidate.app !== 'Lightweaver' || !candidate.activationId
      || !expected.cardId || candidate.cardId !== expected.cardId
      || !expected.buildId || candidate.buildId !== expected.buildId
      || Number(candidate.projectRevision) !== Number(config.projectRevision)
      || !config.projectFingerprint || candidate.projectFingerprint !== config.projectFingerprint
      || !Number.isSafeInteger(candidate.wiringRevision) || candidate.wiringRevision < 1
      || !/^[a-f0-9]{64}$/.test(candidate.wiringDigest || '')) return false;
  const digest = await productionWiringDigest(config.led, cryptoImpl);
  if (digest !== candidate.wiringDigest || (config.wiringDigest && config.wiringDigest !== digest)
      || (config.wiringRevision && config.wiringRevision !== candidate.wiringRevision)) return false;
  config.wiringRevision = candidate.wiringRevision;
  config.wiringDigest = digest;
  return true;
}

export function shouldDirectApplyLedCountChange(current = {}, runtimePackage = {}) {
  return !cardConfigPinLayoutChangedFromInfo(current, runtimePackage)
    && !cardConfigStructuralWiringChangedFromInfo(current, runtimePackage)
    && cardConfigNeedsRebootFromInfo(current, runtimePackage);
}

function cardConfigProjectMismatchFromInfo(current = {}, runtimePackage = {}) {
  const currentPieceId = normalizePieceId(current?.piece?.id);
  const targetPieceId = normalizePieceId(targetRuntimePiece(runtimePackage)?.id);
  return Boolean(currentPieceId && targetPieceId && currentPieceId !== targetPieceId);
}

function isPromotableDiscoveryBench(current = {}) {
  const pieceId = normalizePieceId(current?.piece?.id || current?.projectId);
  if (pieceId !== BENCH_PROJECT_ID) return false;
  if (current?.provisionalSetup === true) return true;
  const outputs = Array.isArray(current?.outputs) ? current.outputs : [];
  return outputs.length > 0 && outputs.every(output => (
    Math.trunc(Number(output?.pixels ?? output?.pixelCount ?? output?.count) || 0) === BENCH_DEFAULT_PORT_PIXELS
  ));
}

function summarizeOutputs(outputs = []) {
  const normalized = normalizeOutputsForCompare(outputs);
  const total = normalized.reduce((sum, output) => sum + output.pixels, 0);
  return `${total} LEDs / ${normalized.length || 0} output${normalized.length === 1 ? '' : 's'}`;
}

function layoutMismatchError(current = {}, runtimePackage = {}) {
  if (cardPixelAllocationNeedsTest(current, runtimePackage)) {
    const error = new CardPushError('requires-light-test', 'This count is larger than the card’s current LED allocation. Use Save to card in Layout to test it before keeping it.');
    error.delivery = 'not-sent';
    return error;
  }
  const targetOutputs = targetRuntimeOutputs(runtimePackage);
  const currentSummary = summarizeOutputs(current?.outputs);
  const targetSummary = summarizeOutputs(targetOutputs);
  const err = new CardPushError(
    'layout-mismatch',
    `Stopped before saving: this would change the card output layout from ${currentSummary} to ${targetSummary}. Use Settings or Send split preview when you intentionally want to change LED wiring.`,
  );
  err.layout = { current: currentSummary, target: targetSummary };
  err.rewireReasons = cardRewire(current, runtimePackage, current?.capabilities).reasons;
  err.delivery = 'not-sent';
  return err;
}

function projectMismatchError(current = {}, runtimePackage = {}) {
  const currentPiece = current?.piece || {};
  const targetPiece = targetRuntimePiece(runtimePackage);
  const currentName = currentPiece.name || currentPiece.id || 'another Studio project';
  const targetName = targetPiece.name || targetPiece.id || 'this Studio project';
  const err = new CardPushError(
    'project-mismatch',
    `Stopped before saving: this card is paired with ${currentName}, but the open Studio project is ${targetName}. Open the matching project or intentionally recommission the card from Settings.`,
  );
  err.pieces = { current: currentName, target: targetName };
  return err;
}

async function readFirmwareInfoToHost(host, timeoutMs = 1200, fetchImpl = fetch, onError = () => {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${cardHostToUrl(host)}/api/firmware-info`, { method: 'GET', cache: 'no-store', signal: ctrl.signal });
    if (!response.ok) return null;
    return await response.json().catch(() => null);
  } catch (error) {
    onError(error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function readCardProjectEvidence({ host, timeoutMs = CARD_READ_RETRY.timeoutMs, transport, fetchImpl = fetch } = {}) {
  if (transport === 'bridge' || (transport !== 'direct' && isMixedContentBlocked())) {
    const response = await sendCardBridgeRequest('firmware-info', { cache: 'no-store', nonce: Date.now() }, { host, timeoutMs, retryOnTimeout: true });
    return normalizeCardProjectEvidence(response);
  }
  const result = await readFirmwareInfoToHost(host, timeoutMs, fetchImpl);
  if (!result) throw new CardPushError('readback', 'The card did not return independent firmware and project evidence.');
  return normalizeCardProjectEvidence(result);
}

// Count preparation needs the full live firmware-info envelope, including
// controls and output colour fields that project-identity normalization omits.
export async function readCardFirmwareInfoEnvelope({ host, timeoutMs = CARD_READ_RETRY.timeoutMs, transport, fetchImpl = fetch } = {}) {
  if (transport === 'bridge' || (transport !== 'direct' && isMixedContentBlocked())) {
    return sendCardBridgeRequest('firmware-info', { cache: 'no-store', nonce: Date.now() }, {
      host, timeoutMs, retryOnTimeout: true,
    });
  }
  const result = await readFirmwareInfoToHost(host, timeoutMs, fetchImpl);
  if (!result) throw new CardPushError('readback', 'The card did not return fresh firmware-info evidence.');
  return result;
}

export async function readCardStatusEnvelope({ host, timeoutMs = CARD_READ_RETRY.timeoutMs, transport, fetchImpl = fetch } = {}) {
  if (transport === 'bridge' || (transport !== 'direct' && isMixedContentBlocked())) {
    return sendCardBridgeRequest('status', { cache: 'no-store', nonce: Date.now() }, {
      host,
      timeoutMs,
      retryOnTimeout: false,
    });
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${cardHostToUrl(host)}/api/status`, {
      method: 'GET', cache: 'no-store', signal: ctrl.signal,
    });
    if (!response?.ok) throw new CardPushError('readback', 'The card did not return a fresh status envelope.');
    const result = await response.json().catch(() => null);
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      throw new CardPushError('readback', 'The card returned an invalid status envelope.');
    }
    return result;
  } finally {
    clearTimeout(timer);
  }
}

async function cardNeedsConfigReboot(host, runtimePackage, options = {}) {
  const current = await readFirmwareInfoToHost(host, Math.min(options.timeoutMs || 6000, 1200));
  return current ? cardConfigNeedsRebootFromInfo(current, runtimePackage) : false;
}

async function resolveConfigRebootForCard(host, runtimePackage, options = {}) {
  const timeoutMs = Math.min(options.timeoutMs || 6000, saveReadMs(options));
  const transport = selectedTransport(options);
  let unresolvedName = false;
  const readOnce = () => (transport === 'bridge'
    ? bridgeRequest('firmware-info', {}, {
        host,
        timeoutMs,
        retryOnTimeout: true,
      }, options).catch(() => null)
    : readFirmwareInfoToHost(host, timeoutMs, options.fetchImpl || globalThis.fetch, error => {
      unresolvedName = isUnresolvedMdnsFailure(host, error);
    }));
  // An unanswered read here used to fall through as "no current layout", which
  // also skipped the layout and project checks. Ask a quiet card again — but
  // not a .local name that does not resolve (see isMdnsCardHost).
  let current = await readOnce();
  for (let retry = 1; !current && !unresolvedName && retry < (options.readTries ?? CARD_READ_RETRY.tries); retry += 1) {
    await new Promise(resolve => setTimeout(resolve, options.readRetryMs ?? CARD_READ_RETRY.intervalMs));
    current = await readOnce();
  }
  return rebootPlanFromCurrent(current, runtimePackage, options);
}

function rebootPlanFromCurrent(current, runtimePackage, options = {}) {
  const layoutChanged = current ? cardConfigRequiresWiringTest(current, runtimePackage) : false;
  const outputsChanged = current ? cardConfigNeedsRebootFromInfo(current, runtimePackage) : false;
  const projectChanged = current ? cardConfigProjectMismatchFromInfo(current, runtimePackage) : false;
  const reboot = options.reboot === true ||
    (options.reboot === 'if-needed' && outputsChanged);
  return { reboot, current, layoutChanged, projectChanged };
}

// Save to card keeps the power ceiling the card already holds (Adrian,
// 2026-12-04). Every project carries "no limit" (NO_POWER_LIMIT_MILLIAMPS),
// and a save used to send it as is: the bench card running from a Mac's USB
// port went from 2000 to 20000 mA, and the change also counted as a rewire.
// A card that holds its own ceiling (maxMilliampsSource "config") keeps it; a
// card on the firmware default (a blank card) takes the project's.
// The owner removes a held ceiling on purpose from Card Home: the next save
// to that card sends the project's own ceiling instead. Kept for this page
// only; a reload forgets an unsaved request.
const ceilingReleases = new Set();
export function releaseCardPowerCeiling(cardId, release = true) {
  const id = String(cardId || '').trim();
  if (!id) return;
  if (release) ceilingReleases.add(id); else ceilingReleases.delete(id);
}
export function cardPowerCeilingReleased(cardId) {
  return ceilingReleases.has(String(cardId || '').trim());
}
export function heldCardPowerCeiling(report) {
  const held = Number(report?.maxMilliamps ?? report?.led?.maxMilliamps);
  return report?.maxMilliampsSource === 'config' && Number.isSafeInteger(held)
    && held >= MIN_PRODUCTION_MAX_MILLIAMPS && held < MAX_PRODUCTION_MAX_MILLIAMPS ? held : null;
}

export function keepCardPowerCeiling(runtimePackage, current) {
  const held = Number(current?.maxMilliamps);
  const led = runtimePackage?.config?.led;
  if (!led || cardPowerCeilingReleased(current?.cardId) || current?.maxMilliampsSource !== 'config' || !Number.isSafeInteger(held)
    || held < MIN_PRODUCTION_MAX_MILLIAMPS || held > MAX_PRODUCTION_MAX_MILLIAMPS
    || Number(led.maxMilliamps) === held) return runtimePackage;
  return { ...runtimePackage, config: { ...runtimePackage.config, led: { ...led, maxMilliamps: held } } };
}

export async function requestCardReboot(host, options = {}) {
  const binding = options.writeBinding || captureCardMutation(host);
  await guardDirectCardMutation(host, { fetchImpl: options.fetchImpl, timeoutMs: Math.min(options.timeoutMs || 6000, 1200) });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.min(options.timeoutMs || 6000, 1200));
  try {
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    const response = await fetchCardMutation(`${cardHostToUrl(host)}/api/reboot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: ctrl.signal,
    }, fetchImpl, binding);
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new CardPushError('http', `card returned ${response.status}: ${text || 'reboot was rejected'}`, null, response.status);
    }
  } finally {
    clearTimeout(timer);
  }
}

function normalizeConfigPushError(host, err, transport = '') {
  if (err instanceof CardConfigCapacityError) return err;
  if (err instanceof CardPushError) return err;
  // A wiring-safety refusal is the card's own answer ("candidate storage
  // failed" when there is no room for a staged copy). It used to fall through
  // to "the card did not answer", which made Studio treat the save as
  // unconfirmed and report a read-back mismatch (F-F1, real card 2026-11-22).
  if (err?.name === 'CardWiringSafetyError' && err.reason) {
    const said = String(err.response?.error || err.message || '');
    // Both of the real card's no-room answers: the staged copy does not fit
    // ("candidate storage failed", 2026-11-22) and the project does not fit
    // ("nvs write failed; previous project remains intact …", 2026-11-19, D8).
    const storageFull = /candidate storage failed|nvs write failed|too large for card storage|has room for|no room|storage (is )?full|exceed storage/i.test(said);
    const refusal = new CardPushError(storageFull ? 'card-storage-full' : err.reason,
      storageFull ? CARD_STORAGE_FULL_MESSAGE : (err.message || 'The card refused this change.'), err, err.status);
    if (Number(err.status) >= 400 && Number(err.status) < 500) refusal.delivery = 'rejected';
    else if (storageFull || err.response?.ok === false) refusal.delivery = 'rejected';
    refusal.response = err.response;
    return refusal;
  }
  if (transport === 'bridge' && err?.reason) {
    return new CardPushError(err.reason, err.message || 'The card bridge refused this configuration.', err);
  }
  if (transport === 'bridge' || (!transport && isMixedContentBlocked())) {
    return new CardPushError(
      'mixed-content',
      'Browser blocked the connection (mixed content). Use the copy-paste fallback or open the designer over plain HTTP.',
      err,
    );
  }
  if (err && err.name === 'AbortError') {
    return new CardPushError('offline', `Timed out reaching ${cardHostToUrl(host)}`, err);
  }
  return new CardPushError('offline', CARD_DID_NOT_ANSWER_MESSAGE, err);
}

// POST the runtime config to the card. Returns the parsed JSON echo on
// success; throws CardPushError on failure with a typed reason.
async function readCardLooksForGuard(host, { useBridge, options }) {
  if (typeof options.readCardPatternsImpl === 'function') return options.readCardPatternsImpl({ host });
  if (useBridge) return bridgeRequest('patterns', {}, { host, timeoutMs: Math.min(options.timeoutMs || 6000, saveReadMs(options)) }, options);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), saveReadMs(options));
  try {
    const response = await (options.fetchImpl || globalThis.fetch)(`${cardHostToUrl(host)}/api/patterns`, { cache: 'no-store', signal: ctrl.signal });
    return response.ok ? await response.json() : null;
  } finally {
    clearTimeout(timer);
  }
}

export async function pushConfigToCard(runtimePackage, options = {}) {
  if (runtimePackage?.mediaAssets?.length && options.mediaVerified !== true) {
    throw new CardPushError('recording-media-required',
      'Recordings must be verified on the card before the Playlist configuration is installed. Use Install playlist on card.');
  }
  // Prepare before discovery, bridge messaging, or direct HTTP so an
  // over-capacity configuration never causes an external side effect.
  let preparedPayload = prepareCardStoragePayload(runtimePackage, { maxBytes: options.maxBytes ?? connectedCardConfigLimitBytes() });
  const host = options.host || getCardHostname();
  options = { ...options, writeBinding: captureCardMutation(host, options.expectedCardId) };
  const transport = selectedTransport(options);
  const useBridge = transport === 'bridge';
  const initialConfigAuthorityImpl = options.initialConfigAuthorityImpl || hasCardBridgeInitialConfigAuthority;
  const initialBridgeConfig = useBridge && initialConfigAuthorityImpl({
    host,
    flowId: options.commissioningFlowId,
  });
  // A factory-blank card has no known-good layout to protect or compare. The
  // exact final handoff envelope already proves card/version/build/boot and
  // grants one lifecycle-scoped config write. Keep that write atomic: no
  // firmware-info preflight and no wiring candidate can intervene between the
  // proof and the complete first project.
  if (initialBridgeConfig) {
    assertCardOutputCapacity(runtimePackage, options.cardEvidence);
    assertCardKaleidoscopeSupport(runtimePackage, options.cardEvidence);
    assertCardColorJourneySupport(runtimePackage, options.cardEvidence);
    assertCardShapeSupport(runtimePackage, options.cardEvidence);
    assertCardSymmetrySupport(runtimePackage, options.cardEvidence);
    assertCardWarmFadeSupport(runtimePackage, options.cardEvidence);
    try {
      return await bridgeRequest('config', preparedPayload.config, {
        host,
        timeoutMs: options.timeoutMs || 6000,
        reboot: options.reboot === true,
        commissioningFlowId: options.commissioningFlowId,
      }, options);
    } catch (err) {
      throw normalizeConfigPushError(host, err, transport);
    }
  }
  let exactIdentity = null;
  if (!useBridge) {
    try {
      // A quiet card (Wi-Fi re-associating, 4–12 s) is asked again before
      // the save is refused as "Nothing was sent".
      exactIdentity = await withCardReadRetry(() => guardDirectCardMutation(host, {
        fetchImpl: options.fetchImpl,
        timeoutMs: Math.min(options.timeoutMs || 6000, saveReadMs(options)),
      }), {
        tries: options.readTries ?? CARD_READ_RETRY.tries,
        intervalMs: options.readRetryMs ?? CARD_READ_RETRY.intervalMs,
        shouldRetry: error => isCardSilenceError(error) && !isUnresolvedMdnsFailure(host, error),
      });
    } catch (cause) {
      const error = cause?.reason
        ? new CardPushError(cause.reason, cause.message, cause, cause.status)
        : normalizeConfigPushError(host, cause, transport);
      error.delivery = 'not-sent';
      error.message = `Stopped before saving: ${error.message}. Nothing was sent. Reconnect the card and retry.`;
      throw error;
    }
    if (options.factoryBlank === true) {
      if (!exactIdentity?.id || !exactIdentity.firmwareVersion || !exactIdentity.buildId) {
        throw new CardPushError(
          'blank-authority',
          'Stopped before saving: Studio could not prove the exact paired card and firmware for this blank-card write.',
        );
      }
      if (runtimeConfigUsesKaleidoscope(runtimePackage) || runtimeConfigUsesColorJourney(runtimePackage)
          || runtimeConfigUsesSymmetry(runtimePackage) || runtimeConfigUsesWarmFade(runtimePackage)) {
        const capabilityEvidence = options.cardEvidence || await readCardProjectEvidence({
          host,
          transport: 'direct',
          timeoutMs: Math.min(options.timeoutMs || 6000, 1500),
          fetchImpl: options.fetchImpl || globalThis.fetch,
        });
        if (capabilityEvidence.cardId !== exactIdentity.id) {
          throw new CardPushError('wrong-card', 'The card capability evidence did not match the exact paired card.');
        }
        assertCardKaleidoscopeSupport(runtimePackage, capabilityEvidence);
        assertCardColorJourneySupport(runtimePackage, capabilityEvidence);
        assertCardShapeSupport(runtimePackage, capabilityEvidence);
        assertCardSymmetrySupport(runtimePackage, capabilityEvidence);
        assertCardWarmFadeSupport(runtimePackage, capabilityEvidence);
      }
      const status = await readCardStatusEnvelope({
        host,
        transport: 'direct',
        timeoutMs: Math.min(options.timeoutMs || 6000, 1500),
        fetchImpl: options.fetchImpl || globalThis.fetch,
      });
      assertCardOutputCapacity(runtimePackage, status);
      const readiness = classifyCardReadiness(status, { expectedCard: exactIdentity });
      if (readiness.state !== 'blank' || readiness.blank !== true) {
        throw new CardPushError(
          'blank-authority',
          'Stopped before saving: this exact card did not return fresh factory-blank authority.',
        );
      }
      try {
        return await postConfigToHost(host, runtimePackage, {
          ...options,
          reboot: options.reboot === true,
          preparedPayload,
        });
      } catch (err) {
        throw normalizeConfigPushError(host, err, transport);
      }
    }
  }
  let rebootPlan = await resolveConfigRebootForCard(host, runtimePackage, options);
  const keptCeiling = keepCardPowerCeiling(runtimePackage, rebootPlan.current);
  if (keptCeiling !== runtimePackage) {
    runtimePackage = keptCeiling;
    preparedPayload = prepareCardStoragePayload(runtimePackage, { maxBytes: options.maxBytes ?? connectedCardConfigLimitBytes() });
    rebootPlan = rebootPlanFromCurrent(rebootPlan.current, runtimePackage, options);
  }
  assertCardOutputCapacity(runtimePackage, rebootPlan.current);
  assertCardPixelAllocationCanBeTested(rebootPlan.current, runtimePackage);
  assertFreshKaleidoscopeEvidence(runtimePackage, rebootPlan.current, exactIdentity);
  assertCardColorJourneySupport(runtimePackage, rebootPlan.current);
  assertCardShapeSupport(runtimePackage, rebootPlan.current);
  assertCardSymmetrySupport(runtimePackage, rebootPlan.current);
  assertCardWarmFadeSupport(runtimePackage, rebootPlan.current);
  if (rebootPlan.projectChanged && options.allowProjectChange !== true
      && !isPromotableDiscoveryBench(rebootPlan.current)) {
    throw projectMismatchError(rebootPlan.current, runtimePackage);
  }
  if (rebootPlan.layoutChanged && options.allowLayoutChange !== true) {
    throw layoutMismatchError(rebootPlan.current, runtimePackage);
  }
  // A save must not quietly wipe looks off the card (L1, live 2738 on the
  // real card: five of six looks lost). Same project only: replacing a
  // different project is the owner's confirmed choice. If the card's looks
  // cannot be read, the save is not blocked on that. A card that did not
  // answer its own identity read (an unresolved .local name, say) is not asked
  // for its looks either: the save fails over without an extra dead request
  // (tests/card-installer-package.mjs pins that sequence).
  if (!rebootPlan.projectChanged && rebootPlan.current && options.allowLookRemoval !== true) {
    const cardPatterns = await readCardLooksForGuard(host, { useBridge, options }).catch(() => null);
    if (cardPatterns) {
      const dropped = looksDroppedBySave(cardPatterns, preparedPayload);
      if (saveWouldLoseLooks(dropped, { removedByOwner: looksRemovedByOwner() })) {
        const error = new CardPushError('looks-would-drop', lookLossMessage(dropped));
        error.delivery = 'not-sent';
        error.droppedLooks = dropped;
        throw error;
      }
    }
  }
  // Physical output changes are never written over the running/known-good
  // layout. The card owns a separate candidate slot and issues the activation
  // identifier that the UI must use for test, confirmation, or rollback.
  if (rebootPlan.layoutChanged) {
    try {
      await assignCardWiringIdentityForChange(preparedPayload.config, rebootPlan.current);
      return await stageCardWiringCandidate(preparedPayload.config, {
        host,
        timeoutMs: options.timeoutMs || 6000,
        transport,
        fetchImpl: options.fetchImpl,
        bridgeRequestImpl: options.bridgeRequestImpl,
      });
    } catch (err) {
      throw normalizeConfigPushError(host, err, transport);
    }
  }
  const pushOptions = {
    ...options,
    reboot: options.reboot === 'if-needed' ? rebootPlan.reboot : options.reboot,
    preparedPayload,
  };
  if (useBridge) {
    try {
      return await bridgeRequest(
        'config',
        preparedPayload.config,
        {
          host,
          timeoutMs: options.timeoutMs || 6000,
          reboot: pushOptions.reboot,
          commissioningFlowId: options.commissioningFlowId,
        },
        options,
      );
    } catch (err) {
      throw normalizeConfigPushError(host, err, transport);
    }
  }
  try {
    return await postConfigToHost(host, runtimePackage, pushOptions);
  } catch (err) {
    if (err?.delivery === 'rejected') throw err;
    if (options.autoDiscover !== false) {
      const found = await discoverCardStatus({
        preferredHost: host,
        timeoutMs: Math.min(options.timeoutMs || 6000, 900),
      });
      if (found.connected && normalizeCardHost(found.host) !== normalizeCardHost(host)) {
        try {
          await guardDirectCardMutation(found.host, { fetchImpl: options.fetchImpl, timeoutMs: Math.min(options.timeoutMs || 6000, 1500) });
          const retryRebootPlan = await resolveConfigRebootForCard(found.host, runtimePackage, options);
          assertCardOutputCapacity(runtimePackage, retryRebootPlan.current);
          assertCardPixelAllocationCanBeTested(retryRebootPlan.current, runtimePackage);
          assertFreshKaleidoscopeEvidence(runtimePackage, retryRebootPlan.current);
          assertCardColorJourneySupport(runtimePackage, retryRebootPlan.current);
          assertCardShapeSupport(runtimePackage, retryRebootPlan.current);
          assertCardSymmetrySupport(runtimePackage, retryRebootPlan.current);
          assertCardWarmFadeSupport(runtimePackage, retryRebootPlan.current);
          if (retryRebootPlan.projectChanged && options.allowProjectChange !== true
              && !isPromotableDiscoveryBench(retryRebootPlan.current)) {
            throw projectMismatchError(retryRebootPlan.current, runtimePackage);
          }
          if (retryRebootPlan.layoutChanged && options.allowLayoutChange !== true) {
            throw layoutMismatchError(retryRebootPlan.current, runtimePackage);
          }
          if (retryRebootPlan.layoutChanged) {
            await assignCardWiringIdentityForChange(preparedPayload.config, retryRebootPlan.current);
            return await stageCardWiringCandidate(preparedPayload.config, {
              host: found.host, timeoutMs: options.timeoutMs || 6000, transport,
              fetchImpl: options.fetchImpl, bridgeRequestImpl: options.bridgeRequestImpl,
            });
          }
          const retryOptions = {
            ...options,
            reboot: options.reboot === 'if-needed' ? retryRebootPlan.reboot : options.reboot,
            preparedPayload,
          };
          return await postConfigToHost(found.host, runtimePackage, retryOptions);
        } catch (retryErr) {
          if (retryErr instanceof CardPushError) throw retryErr;
          throw normalizeConfigPushError(found.host, retryErr, transport);
        }
      }
    }
    throw normalizeConfigPushError(host, err, transport);
  }
}

function assertFreshKaleidoscopeEvidence(runtimePackage, rawEvidence, expectedIdentity = null) {
  if (!runtimeConfigUsesKaleidoscope(runtimePackage)) return true;
  let evidence;
  try {
    evidence = normalizeCardProjectEvidence(rawEvidence);
  } catch {
    assertCardKaleidoscopeSupport(runtimePackage, null);
  }
  if (expectedIdentity?.id && evidence.cardId !== expectedIdentity.id) {
    throw new CardPushError('wrong-card', 'The card capability evidence did not match the exact paired card.');
  }
  return assertCardKaleidoscopeSupport(runtimePackage, evidence);
}
