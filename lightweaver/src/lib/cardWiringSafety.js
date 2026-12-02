import { captureCardMutation, fetchCardMutation } from './cardTransport.js';
import {
  canPushDirectlyToCard,
  cardHostToUrl,
  isLocalCardHost,
  normalizeCardHost,
  readStoredCardHost,
} from './cardConnection.js';
import { sendCardBridgeRequest } from './cardBridge.js';
import { isCardLedType } from './cardHardwareContract.js';
import { guardDirectCardMutation } from './cardIdentity.js';
import { CARD_TRANSPORTS } from './cardTransport.js';

export const CARD_WIRING_STATES = Object.freeze([
  'factory',
  'known-good',
  'staged',
  'testing',
  'rolled-back',
  'safe-mode',
]);
const CANDIDATE_STATUS_READBACKS = new WeakSet();

const STATE_ALIASES = Object.freeze({
  none: 'known-good',
  armed: 'staged',
  booting: 'testing',
  'awaiting-confirmation': 'testing',
  rollback: 'rolled-back',
  rolled_back: 'rolled-back',
  safe_mode: 'safe-mode',
});

const ENDPOINTS = Object.freeze({
  'wiring-status': { method: 'GET', path: '/api/wiring/status', retryOnTimeout: true },
  'wiring-candidate': { method: 'POST', path: '/api/wiring/candidate', retryOnTimeout: false },
  'wiring-activate': { method: 'POST', path: '/api/wiring/activate', retryOnTimeout: false },
  'wiring-confirm': { method: 'POST', path: '/api/wiring/confirm', retryOnTimeout: true },
  'wiring-rollback': { method: 'POST', path: '/api/wiring/rollback', retryOnTimeout: true },
  'wiring-discover': { method: 'POST', path: '/api/wiring/discover', retryOnTimeout: false },
});

function readTransportOptions(transport) {
  if (transport === CARD_TRANSPORTS.BRIDGE) return { route: 'bridge' };
  if (transport === CARD_TRANSPORTS.DIRECT) {
    return { route: 'direct', request: { credentials: 'omit', targetAddressSpace: 'local' } };
  }
  if (transport === CARD_TRANSPORTS.LOCAL) {
    return { route: 'direct', request: { credentials: 'omit' } };
  }
}

export class CardWiringSafetyError extends Error {
  constructor(reason, message, { cause = null, status = 0, response = null } = {}) {
    super(message);
    this.name = 'CardWiringSafetyError';
    this.reason = reason;
    if (cause instanceof Error) this.cause = cause;
    if (status) this.status = status;
    if (response) this.response = response;
  }
}

function wiringError(reason, message, details = {}) {
  return new CardWiringSafetyError(reason, message, details);
}

function normalizeState(rawState) {
  const value = String(rawState || '').trim().toLowerCase();
  const state = STATE_ALIASES[value] || value;
  if (!CARD_WIRING_STATES.includes(state)) {
    throw wiringError(
      'invalid-response',
      `Card returned an unknown wiring safety state: ${value || '(missing)'}.`,
    );
  }
  return state;
}

export function normalizeCardWiringStatus(response = {}) {
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    throw wiringError('invalid-response', 'Card returned an invalid wiring safety response.');
  }
  if (response.ok === false) {
    throw wiringError(
      'card-rejected',
      response.error || response.message || 'Card rejected the wiring safety request.',
      { response },
    );
  }
  const outputs = response.outputs ?? response.currentOutputs ?? [];
  if (!Array.isArray(outputs)) {
    throw wiringError('invalid-response', 'Card wiring status did not contain a valid output list.');
  }
  const remaining = Number(
    response.remainingMs ??
    response.probationRemainingMs ??
    response.remainingProbationMs ??
    0,
  );
  return {
    ...(response.app ? { app: String(response.app) } : {}),
    ok: response.ok !== false,
    state: normalizeState(response.state),
    candidateState: String(response.candidateState || ''),
    hasCandidate: response.hasCandidate === true,
    bootedCandidate: response.bootedCandidate === true,
    activationId: String(response.activationId || ''),
    outputs: outputs.map(output => ({ ...output })),
    ...(Array.isArray(response.candidateOutputs) ? { candidateOutputs: response.candidateOutputs.map(output => ({ ...output })) } : {}),
    ...(response.colorOrder || response.led?.colorOrder ? { colorOrder: String(response.colorOrder || response.led?.colorOrder) } : {}),
    remainingMs: Number.isFinite(remaining) ? Math.max(0, Math.floor(remaining)) : 0,
    nextStep: String(response.nextStep || response.action || ''),
    ...(response.cardId || response.id ? { cardId: String(response.cardId || response.id) } : {}),
    ...(response.firmwareVersion ? { firmwareVersion: String(response.firmwareVersion) } : {}),
    ...(response.buildId || response.firmwareBuild || response.build ? { buildId: String(response.buildId || response.firmwareBuild || response.build) } : {}),
    ...(response.projectRevision !== undefined ? { projectRevision: Number(response.projectRevision) } : {}),
    ...(response.projectFingerprint ? { projectFingerprint: String(response.projectFingerprint) } : {}),
    ...(response.productionJobId ? { productionJobId: String(response.productionJobId) } : {}),
    ...(response.productionJobDigest ? { productionJobDigest: String(response.productionJobDigest).toLowerCase() } : {}),
    ...(response.wiringRevision !== undefined ? { wiringRevision: Number(response.wiringRevision) } : {}),
    ...(response.wiringDigest ? { wiringDigest: String(response.wiringDigest).toLowerCase() } : {}),
    ...(response.ledType || response.led?.type ? { ledType: String(response.ledType || response.led?.type).toUpperCase() } : {}),
    ...(response.maxMilliamps !== undefined || response.led?.maxMilliamps !== undefined ? { maxMilliamps: Number(response.maxMilliamps ?? response.led.maxMilliamps) } : {}),
    raw: response,
  };
}

function selectedTransport(options = {}) {
  if (options.transport === 'bridge' || options.transport === 'direct') return options.transport;
  const protocol = typeof window !== 'undefined' ? window.location?.protocol : 'http:';
  return canPushDirectlyToCard(protocol) ? 'direct' : 'bridge';
}

function normalizeTransportError(error, transport) {
  if (error instanceof CardWiringSafetyError) return error;
  if (['identity-missing', 'wrong-card', 'firmware-too-old', 'stale-host'].includes(error?.reason)) {
    return wiringError(error.reason, error.message, { cause: error });
  }
  if (error?.name === 'AbortError') {
    return wiringError('timeout', 'Timed out waiting for the card wiring API.', { cause: error });
  }
  if (transport === 'bridge') {
    return wiringError(error?.reason || 'bridge', error?.message || 'Card bridge request failed.', { cause: error });
  }
  return wiringError('network', error?.message || 'Could not reach the card wiring API.', { cause: error });
}

async function directRequest(endpoint, payload, {
  host,
  timeoutMs,
  fetchImpl,
  requestOptions,
}) {
  const binding = endpoint.method === 'GET' ? null : captureCardMutation(host);
  if (binding) {
    await guardDirectCardMutation(host, { fetchImpl, timeoutMs });
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const request = { ...requestOptions, method: endpoint.method, signal: ctrl.signal, ...(endpoint.method === 'GET' ? { cache: 'no-store' } : {}) };
    if (endpoint.method !== 'GET') {
      request.headers = { 'Content-Type': 'application/json' };
      request.body = JSON.stringify(payload || {});
    }
    const url = `${cardHostToUrl(host)}${endpoint.path}`;
    const response = binding
      ? await fetchCardMutation(url, request, fetchImpl, binding)
      : await fetchImpl(url, request);
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.ok === false) {
      throw wiringError(
        'http',
        body?.error || body?.message || `Card returned HTTP ${response.status || 'error'}.`,
        { status: response.status, response: body },
      );
    }
    if (!body || typeof body !== 'object') {
      throw wiringError('invalid-response', 'Card returned an empty wiring safety response.');
    }
    return body;
  } finally {
    clearTimeout(timer);
  }
}

async function requestCardWiring(type, payload = {}, options = {}) {
  const endpoint = ENDPOINTS[type];
  if (!endpoint) throw wiringError('invalid-request', `Unknown wiring request type: ${type}.`);
  const statusTransport = type === 'wiring-status' ? readTransportOptions(options.transport) : undefined;
  const transport = statusTransport?.route ?? selectedTransport(options);
  const host = normalizeCardHost(options.host || readStoredCardHost());
  if (statusTransport?.route === 'direct' && !isLocalCardHost(host)) {
    throw wiringError('invalid-host', 'A local Lightweaver card host is required.');
  }
  const timeoutMs = Math.max(1, Number(options.timeoutMs) || 6000);
  try {
    if (transport === 'bridge') {
      const bridgeRequestImpl = options.bridgeRequestImpl || sendCardBridgeRequest;
      const response = await bridgeRequestImpl(type, payload, {
        host,
        timeoutMs,
        retryOnTimeout: endpoint.retryOnTimeout,
      });
      if (response?.ok === false) {
        throw wiringError(
          'card-rejected',
          response.error || response.message || 'Card rejected the wiring safety request.',
          { response },
        );
      }
      return response;
    }
    return await directRequest(endpoint, payload, {
      host,
      timeoutMs,
      fetchImpl: options.fetchImpl || globalThis.fetch,
      requestOptions: statusTransport?.request,
    });
  } catch (error) {
    throw normalizeTransportError(error, transport);
  }
}

function requireActivationId(activationId) {
  const normalized = String(activationId || '').trim();
  if (!normalized) {
    throw wiringError(
      'activation-required',
      'This wiring transaction is missing the activation identifier issued by the card.',
    );
  }
  return normalized;
}

function requireReturnedActivation(status) {
  if (!status.activationId) {
    throw wiringError('invalid-response', 'Card staged wiring without returning an activation identifier.');
  }
  return status;
}

export async function getCardWiringStatus(options = {}) {
  const status = normalizeCardWiringStatus(await requestCardWiring('wiring-status', {}, options));
  CANDIDATE_STATUS_READBACKS.add(status);
  return status;
}

export async function readCardWiringCandidateEvidence(activationId, options = {}) {
  const id = requireActivationId(activationId);
  const status = await getCardWiringStatus(options);
  if (status.app !== 'Lightweaver') {
    throw wiringError('wrong-product', 'Candidate evidence did not come from a Lightweaver card.', { response: status.raw });
  }
  if (status.state !== 'staged' || status.activationId !== id) throw wiringError('activation-mismatch', 'Card candidate status belongs to a different wiring transaction.', { response: status.raw });
  if (!status.cardId || !status.firmwareVersion || !status.buildId || !Number.isSafeInteger(status.projectRevision) || !status.projectFingerprint) {
    throw wiringError('invalid-response', 'Card candidate status is waiting for exact candidate identity evidence.', { response: status.raw });
  }
  if (!Number.isSafeInteger(status.wiringRevision) || status.wiringRevision < 1 || !/^[a-f0-9]{64}$/.test(status.wiringDigest || '')
    || !Number.isSafeInteger(status.maxMilliamps) || status.maxMilliamps < 100 || status.maxMilliamps > 20000) {
    throw wiringError('invalid-response', 'Card candidate status is missing exact wiring and current-limit evidence.', { response: status.raw });
  }
  if (!isCardLedType(status.ledType)) {
    throw wiringError('invalid-response', 'Card candidate status is missing its exact supported LED protocol.', { response: status.raw });
  }
  if (status.projectRevision < 0 || status.projectRevision > 0xffffffff ||
      !/^[a-f0-9]{16,64}$/.test(status.projectFingerprint) ||
      (status.productionJobId && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/.test(status.productionJobId)) ||
      (status.productionJobDigest && !/^[a-f0-9]{64}$/.test(status.productionJobDigest))) {
    throw wiringError('invalid-response', 'Card candidate status returned malformed project identity.', { response: status.raw });
  }
  if (Boolean(status.productionJobId) !== Boolean(status.productionJobDigest)) {
    throw wiringError('invalid-response', 'Card candidate status returned a partial production job identity.', { response: status.raw });
  }
  return status;
}

export function isCardWiringCandidateReadback(value) { return CANDIDATE_STATUS_READBACKS.has(value); }

export async function stageCardWiringCandidate(candidate, options = {}) {
  const response = await requestCardWiring('wiring-candidate', { candidate }, options);
  return requireReturnedActivation(normalizeCardWiringStatus(response));
}

async function activationOperation(type, activationId, options) {
  const id = requireActivationId(activationId);
  const status = normalizeCardWiringStatus(await requestCardWiring(type, { activationId: id }, options));
  if (status.activationId !== id) {
    throw wiringError(
      'activation-mismatch',
      'Card answered for a different wiring transaction.',
      { response: status.raw },
    );
  }
  return status;
}

export function activateCardWiringCandidate(activationId, options = {}) {
  return activationOperation('wiring-activate', activationId, options);
}

export function confirmCardWiringCandidate(activationId, options = {}) {
  return activationOperation('wiring-confirm', activationId, options);
}

export function rollbackCardWiringCandidate(activationId, options = {}) {
  return activationOperation('wiring-rollback', activationId, options);
}

export async function discoverCardWiring({ pins, batch, stop } = {}, options = {}) {
  const payload = {};
  if (pins !== undefined) payload.pins = pins;
  if (batch !== undefined) payload.batch = batch;
  if (stop === true) payload.stop = true;
  const response = await requestCardWiring('wiring-discover', payload, options);
  const assignments = response?.assignments;
  if (!Array.isArray(assignments) || assignments.length > 4) {
    throw wiringError(
      'invalid-response',
      'Card discovery must return between zero and four pin assignments.',
      { response },
    );
  }
  return {
    ok: response.ok !== false,
    batch: response.batch,
    assignments: assignments.map(assignment => ({
      pin: Number(assignment.pin),
      color: String(assignment.color || ''),
      label: String(assignment.label || ''),
    })),
    raw: response,
  };
}

function wait(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

// A busy card can take 5 s to answer, with a further 9.7 s measured while
// settling after restart (Practice card Real-timing). Give each transaction
// status read time to hear it, without resending the activation.
export const WIRING_STATUS_POLL_TIMEOUT_MS = 15_000;

export async function waitForCardWiringReconnect(options = {}) {
  const activationId = requireActivationId(options.activationId);
  const timeoutMs = Math.max(1, Number(options.timeoutMs) || 15000);
  const pollIntervalMs = Math.max(0, Number(options.pollIntervalMs) || 500);
  const nowImpl = options.nowImpl || Date.now;
  const waitImpl = options.waitImpl || wait;
  const statusImpl = options.statusImpl || getCardWiringStatus;
  const deadline = nowImpl() + timeoutMs;
  const pollTimeoutMs = Number(options.requestTimeoutMs) || WIRING_STATUS_POLL_TIMEOUT_MS;
  let lastError = null;
  // The card's own answer decides; the deadline only decides when to stop
  // asking. So when the deadline passes, ask once more with a full poll
  // timeout: a slow card that is testing this wiring is reported as testing.
  let finalRead = false;

  while (nowImpl() < deadline || !finalRead) {
    if (nowImpl() >= deadline) finalRead = true;
    try {
      const status = await statusImpl({
        ...options,
        timeoutMs: finalRead ? pollTimeoutMs : Math.min(pollTimeoutMs, Math.max(1, deadline - nowImpl())),
      });
      if (status?.activationId === activationId) {
        if (status.state === 'testing') return status;
        if (status.state === 'staged' && options.activationRefused) {
          throw wiringError('activation-staged', 'The card kept the wiring staged. Start the light test when ready.', { response: status });
        }
        if (status.state === 'rolled-back') {
          throw wiringError('activation-rolled-back', 'The card rolled back the test wiring before activation completed.', { response: status.raw });
        }
        if (status.state === 'known-good') {
          throw wiringError('activation-not-testing', 'The card returned to its known-good wiring instead of testing the candidate wiring.', { response: status.raw });
        }
        if (status.state !== 'staged') {
          throw wiringError('activation-wrong-state', `The card reconnected in ${status.state || 'an unknown state'} instead of testing the candidate wiring.`, { response: status.raw });
        }
      }
      if (status?.activationId && status.activationId !== activationId) {
        lastError = wiringError(
          'activation-mismatch',
          'Card reconnected with a different wiring transaction.',
          { response: status.raw },
        );
      }
    } catch (error) {
      if (error instanceof CardWiringSafetyError &&
          ['activation-staged', 'activation-rolled-back', 'activation-not-testing', 'activation-wrong-state'].includes(error.reason)) throw error;
      lastError = error;
    }
    if (finalRead) break;
    await waitImpl(Math.min(pollIntervalMs, Math.max(0, deadline - nowImpl())));
  }

  throw wiringError(
    'reconnect-timeout',
    'The card has not come back from its restart yet, so Studio cannot tell whether it is testing this wiring. Keep it powered; nothing is permanent until you confirm the lights.',
    { cause: lastError },
  );
}

// Activation deliberately restarts the card. A dropped HTTP/bridge response is
// therefore ambiguous: the safe answer comes from the card-owned transaction
// status after reconnect, not from whether the activation response survived.
export async function activateAndWaitForCardWiring(activationId, options = {}) {
  const id = requireActivationId(activationId);
  const activateImpl = options.activateImpl || activateCardWiringCandidate;
  const waitForReconnectImpl = options.waitForReconnectImpl || waitForCardWiringReconnect;
  let activationError = null;
  try {
    await activateImpl(id, options);
  } catch (error) {
    activationError = error;
  }
  try {
    const activationRefused = ['http', 'card-rejected'].includes(activationError?.reason);
    return await waitForReconnectImpl({ ...options, activationId: id, activationRefused });
  } catch (error) {
    if (activationError instanceof Error && error instanceof Error && !error.cause) {
      error.cause = activationError;
    }
    throw error;
  }
}
