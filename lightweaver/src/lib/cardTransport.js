import { cardHostToUrl, isLocalCardHost, normalizeCardHost, rememberCardHost, rememberVerifiedPairedCardHost, writeStoredCardHost } from './cardConnection.js';
import {
  cardRequiresExactWrites,
  normalizeCardIdentity,
  persistCardIdentity,
  readPersistedCardIdentity,
  refreshExpectedCardFirmware,
} from './cardIdentity.js';
import { cardWriteError, exactCardWriteRequest, isCardMutation, supportsExactCardWrites } from './cardExactWrites.js';
import { classifyCardReadiness, isDifferentCardMismatch } from './cardReadiness.js';
import { getSharedCardLink, isCardLinkUserDisconnected } from './cardLink.js';
import { allowLanProbes } from './usbInspection.js';

// Re-exported so callers that need to know WHETHER a persisted identity
// exists (not just pass one through as `expectedCardId`, which
// `connectCardTransport` already defaults on its own) don't have to import
// cardIdentity.js directly. lw-pattern.jsx's F20/F21 first-tap probe is the
// first caller: it needs to tell "no identity to probe with" apart from
// "haven't asked yet" before deciding whether to force the bridge.
export { readPersistedCardIdentity, supportsExactCardWrites };

export const CARD_TRANSPORTS = Object.freeze({
  DIRECT: 'direct-lna',
  LOCAL: 'local-origin',
  BRIDGE: 'legacy-bridge',
});

let activeTransportAuthority = null;
const transportAcquisitionFlights = new Map();

export function getActiveCardTransportAuthority(host = '') {
  const authority = activeTransportAuthority;
  if (!authority || authority.revoked) return null;
  const expectedHost = normalizeCardHost(host || authority.host);
  return normalizeCardHost(authority.host) === expectedHost ? authority : null;
}

export function revokeActiveCardTransportAuthority() {
  activeTransportAuthority?.revoke?.();
  activeTransportAuthority = null;
}

// Capture the target before any asynchronous verification or command preparation.
export function captureCardMutation(host, expectedCardId = '') {
  const paired = readPersistedCardIdentity();
  const exactWritesRequired = paired?.exactWritesRequired === true || cardRequiresExactWrites(paired?.id);
  const state = exactWritesRequired ? getSharedCardLink().getState() : {};
  return {
    host: normalizeCardHost(host),
    cardId: expectedCardId || paired?.id || '',
    pairedCardId: paired?.id || '',
    pickerSelectionId: paired?.pickerSelectionId || '',
    bootId: state.validatedBootId || '',
    operationGeneration: state.operationGeneration,
    exactWritesRequired,
  };
}

// Raw HTTP clients still handle their own response and timeout semantics.
export function fetchCardMutation(url, init, fetchImpl = globalThis.fetch, binding) {
  const host = normalizeCardHost(new URL(url).host);
  const captured = binding || captureCardMutation(host);
  const paired = readPersistedCardIdentity();
  const exactRequiredNow = paired?.exactWritesRequired === true || cardRequiresExactWrites(captured.cardId);
  if ((paired?.id || '') !== captured.pairedCardId || (paired?.pickerSelectionId || '') !== captured.pickerSelectionId
    || (exactRequiredNow && paired?.id !== captured.cardId)) {
    throw cardWriteError('wrong-card', 'The selected Lightweaver card changed before this write.');
  }
  if (!captured.exactWritesRequired && !exactRequiredNow) {
    return fetchImpl(url, init);
  }
  const state = getSharedCardLink().getState();
  if (!captured.exactWritesRequired || !captured.bootId || state.state !== 'connected-direct'
    || normalizeCardHost(state.host) !== host || captured.host !== host
    || state.card?.id !== captured.cardId || state.validatedBootId !== captured.bootId
    || state.operationGeneration !== captured.operationGeneration || !supportsExactCardWrites(state.readiness)) {
    throw cardWriteError('transport-revoked', 'Reconnect the selected Lightweaver card before writing.');
  }
  const request = exactCardWriteRequest(url, init, captured);
  return fetchImpl(request.url, { ...request.init, targetAddressSpace: 'local' });
}

function ownerSessionId() {
  try { return globalThis.crypto?.randomUUID?.() || `owner-${Date.now()}-${Math.random()}`; }
  catch { return `owner-${Date.now()}-${Math.random()}`; }
}

export function cardLocalStudioUrl(host = '') {
  const normalized = normalizeCardHost(host);
  if (!isLocalCardHost(normalized)) throw new TypeError('A local Lightweaver card host is required.');
  return `${cardHostToUrl(normalized)}/studio/`;
}

function failure(reason, host, details = {}) {
  return Object.freeze({
    connected: false,
    reason,
    host,
    ...details,
    recovery: Object.freeze({ localStudioUrl: cardLocalStudioUrl(host) }),
  });
}

/**
 * The one reason that means "the card is fine, its boot identity moved".
 *
 * A reboot — Recover lights' `restartCard`, a firmware update, a power cycle —
 * gives the card a new bootId, which is exactly the fact an authority pins. An
 * anonymous refusal here reached the owner as "the card did not answer in
 * time" about a card that was healthy and back on the network.
 */
export const CARD_RESTARTED_REASON = 'card-restarted';

const AUTHORITY_ERROR_MESSAGES = Object.freeze({
  [CARD_RESTARTED_REASON]: 'The card restarted, so this transport authority no longer matches it.',
});

const DEFAULT_AUTHORITY_ERROR_MESSAGE = 'Card transport authority was revoked and must be revalidated.';

function authorityError(reason = 'transport-revoked', details = {}) {
  const error = new Error(AUTHORITY_ERROR_MESSAGES[reason] || DEFAULT_AUTHORITY_ERROR_MESSAGE);
  error.reason = reason;
  // Whether the card was actually spoken to. A refusal raised BEFORE the fetch
  // means nothing was sent, so re-acquiring and sending once is not a duplicate
  // write; a refusal raised after the reply arrived means the command landed.
  error.requestSent = Boolean(details.requestSent);
  return error;
}

async function parseJsonResponse(response) {
  if (!response?.ok) {
    const error = new Error(`Card returned HTTP ${response?.status || 0}.`);
    error.reason = 'http';
    error.status = Number(response?.status || 0);
    try {
      const details = await response.json();
      error.details = details;
      error.code = details?.reason || details?.code || details?.error || '';
      const cardMessage = [details?.message, details?.detail, details?.error]
        .find(value => typeof value === 'string' && value.trim());
      if (cardMessage) error.message = cardMessage.trim().slice(0, 240);
      if (details?.currentHead) error.currentHead = details.currentHead;
    } catch { /* an HTTP status remains sufficient evidence */ }
    throw error;
  }
  return response.json();
}

function exactStatus(status, { expectedCardId = '', host = '' } = {}) {
  const observed = normalizeCardIdentity(status || {}, host);
  const observedCardId = String(observed?.id || status?.cardId || '').trim();
  const observedCard = observedCardId ? {
    id: observedCardId,
    firmwareVersion: observed.firmwareVersion,
    buildNumber: observed.buildNumber,
    buildId: observed.buildId,
  } : null;
  if (!observedCardId) return { ok: false, reason: 'identity-missing', observedCardId: '', observedCard };
  if (expectedCardId && observedCardId !== expectedCardId) return { ok: false, reason: 'wrong-card', observedCardId, observedCard };
  const classified = classifyCardReadiness(status || {}, {
    expectedCard: expectedCardId ? { id: expectedCardId } : null,
  });
  // Only a DIFFERENT card id is a wrong card. The expectation above carries the
  // id alone on purpose — this transport pins identity, never firmware — so a
  // card that came back on a newer build is the same card and connects (F13).
  if (isDifferentCardMismatch(classified)) return { ok: false, reason: 'wrong-card', observedCardId, observedCard };
  if (!classified.contractSupported || !classified.identityValid || !classified.bootId) {
    return {
      ok: false,
      reason: classified.identityValid && observed.firmwareVersion && observed.buildId
        ? 'firmware-incompatible'
        : 'identity-missing',
      observedCardId,
      observedCard,
    };
  }
  return { ok: true, card: observed, bootId: classified.bootId, readiness: status };
}

/**
 * Which fact stopped matching, named.
 *
 * Boot is checked before the operation generation deliberately: a reboot bumps
 * both (cardLink mints a new generation the moment it sees a changed bootId),
 * and the reboot is the cause. Reporting the generation would hide the one
 * condition a caller can actually recover from.
 */
function snapshotDivergence(expected, observed) {
  if (expected.host !== observed.host) return 'transport-revoked';
  if (expected.cardId !== observed.cardId) return 'transport-revoked';
  if (expected.ownerSessionId !== observed.ownerSessionId) return 'transport-revoked';
  if (expected.bootId !== observed.bootId) return CARD_RESTARTED_REASON;
  if (expected.operationGeneration !== observed.operationGeneration) return 'transport-revoked';
  return '';
}

function sameSnapshot(left, right) {
  return snapshotDivergence(left, right) === '';
}

export function createTransportAuthority({
  transport,
  host,
  status,
  card,
  link,
  fetchImpl,
  ownerCapability = '',
}) {
  const normalizedHost = normalizeCardHost(host);
  const session = ownerSessionId();
  const initialState = link?.getState?.() || {};
  const immutableSnapshot = Object.freeze({
    host: normalizedHost,
    cardId: String(card?.id || status?.cardId || ''),
    bootId: String(status?.bootId || initialState.validatedBootId || ''),
    ownerSessionId: session,
    operationGeneration: Number(initialState.operationGeneration || 0),
    projectHead: String(status?.projectHead || ''),
  });
  const selectedAtCreation = readPersistedCardIdentity();
  const exactWritesRequired = selectedAtCreation?.exactWritesRequired === true || cardRequiresExactWrites(immutableSnapshot.cardId);
  let revoked = false;
  let revocationReason = '';
  let capability = String(ownerCapability || '');
  let capabilityExpectedHead = null;
  let capabilityExpiresAt = 0;
  const currentSnapshot = () => {
    const state = link?.getState?.() || initialState;
    return {
      host: normalizeCardHost(state.host || normalizedHost),
      cardId: String(state.card?.id || immutableSnapshot.cardId),
      bootId: String(state.validatedBootId || state.readiness?.bootId || immutableSnapshot.bootId),
      ownerSessionId: session,
      operationGeneration: Number(state.operationGeneration || 0),
    };
  };
  const assertCurrent = ({ requestSent = false } = {}) => {
    const divergence = revoked
      ? (revocationReason || 'transport-revoked')
      : snapshotDivergence(immutableSnapshot, currentSnapshot());
    if (!divergence) return;
    revoked = true;
    revocationReason = divergence;
    throw authorityError(divergence, { requestSent });
  };
  const baseUrl = transport === CARD_TRANSPORTS.LOCAL ? '' : cardHostToUrl(normalizedHost);
  const doFetch = fetchImpl || globalThis.fetch;
  const request = async (path, init = {}) => {
    assertCurrent();
    if (typeof doFetch !== 'function') throw new TypeError('fetch is unavailable');
    const headers = { Accept: 'application/json', ...(init.headers || {}) };
    let body = init.body;
    if (body && typeof body === 'object' && !(body instanceof ArrayBuffer) && !ArrayBuffer.isView(body) && typeof body !== 'string') {
      headers['Content-Type'] ||= 'application/json';
      body = JSON.stringify(body);
    }
    const url = `${baseUrl}${path}`;
    const fetchInit = {
      cache: 'no-store', credentials: 'omit', targetAddressSpace: transport === CARD_TRANSPORTS.DIRECT ? 'local' : undefined,
      ...init, headers, body,
    };
    const paired = readPersistedCardIdentity();
    const exactWrite = isCardMutation(path, init.method)
      && (exactWritesRequired || paired?.exactWritesRequired === true || cardRequiresExactWrites(immutableSnapshot.cardId));
    if (exactWrite && (!exactWritesRequired || !supportsExactCardWrites(status) || paired?.id !== immutableSnapshot.cardId
      || (paired?.pickerSelectionId || '') !== (selectedAtCreation?.pickerSelectionId || ''))) {
      throw authorityError('transport-revoked');
    }
    const request = exactWrite ? exactCardWriteRequest(url, fetchInit, immutableSnapshot) : { url, init: fetchInit };
    const response = await doFetch(request.url, request.init);
    try {
      const result = await parseJsonResponse(response);
      assertCurrent({ requestSent: true });
      return result;
    } catch (error) {
      if (exactWrite && ['wrong-card', 'card-restarted'].includes(error.code)) {
        revoked = true;
        revocationReason = error.code;
        error.reason = error.code;
        error.requestSent = true;
      }
      throw error;
    }
  };
  const authority = {
    connected: true,
    transport,
    card,
    readiness: status,
    ...immutableSnapshot,
    exactWritesRequired,
    get ownerCapability() { return capability && Date.now() < capabilityExpiresAt ? capability : ''; },
    get ownerCapabilityExpectedHead() { return capabilityExpectedHead; },
    get revoked() { return revoked; },
    snapshot: () => immutableSnapshot,
    request,
    async stop() {
      if (revoked) return false;
      await request('/api/control', { method: 'POST', body: { cancelStream: true, blackout: true } });
      revoked = true;
      return true;
    },
    async revalidate({ signal } = {}) {
      signal?.throwIfAborted();
      assertCurrent();
      const response = await doFetch(`${baseUrl}/api/status`, {
        method: 'GET', cache: 'no-store', credentials: 'omit', signal,
        targetAddressSpace: transport === CARD_TRANSPORTS.DIRECT ? 'local' : undefined,
      });
      const nextStatus = await parseJsonResponse(response);
      signal?.throwIfAborted();
      const exact = exactStatus(nextStatus, { expectedCardId: immutableSnapshot.cardId, host: normalizedHost });
      // A live probe answering as the wrong card, or not answering as a valid
      // card at all, is a genuine identity problem: keep the vocabulary
      // `exactStatus` already produces for a first connect (`wrong-card`,
      // `identity-missing`, `firmware-incompatible`) rather than inventing a
      // new word for it.
      if (!exact.ok) {
        revoked = true;
        revocationReason = exact.reason;
        throw authorityError(exact.reason);
      }
      // Otherwise the only fact this live probe can still disagree with the
      // pinned authority on is the boot id — run it through the same
      // divergence classifier `request()` uses so a reboot is named
      // `card-restarted` here too, the one vocabulary this ticket exists to
      // consolidate. Every other field is pinned to the authority's own
      // values, so this can only ever resolve to '' or CARD_RESTARTED_REASON.
      const divergence = snapshotDivergence(immutableSnapshot, {
        host: normalizedHost,
        cardId: String(exact.card?.id || ''),
        ownerSessionId: immutableSnapshot.ownerSessionId,
        bootId: exact.bootId,
        operationGeneration: immutableSnapshot.operationGeneration,
      });
      if (divergence) {
        revoked = true;
        revocationReason = divergence;
        throw authorityError(divergence);
      }
      return nextStatus;
    },
    async issueOwnerCapability({ commissioningProof = '', expectedProjectHead = immutableSnapshot.projectHead } = {}) {
      assertCurrent();
      if (!String(commissioningProof).trim()) throw new Error('Existing commissioning proof or deliberate physical-pairing confirmation is required.');
      const result = await request('/api/owner/capability', {
        method: 'POST',
        body: {
          ...immutableSnapshot,
          expectedProjectHead: expectedProjectHead || '',
          commissioningProof: String(commissioningProof).slice(0, 160),
        },
      });
      if (!result?.capability || result.cardId !== immutableSnapshot.cardId || result.bootId !== immutableSnapshot.bootId) {
        throw new Error('The card did not issue an exact owner capability.');
      }
      capability = String(result.capability);
      capabilityExpectedHead = expectedProjectHead || null;
      capabilityExpiresAt = Date.now() + Math.max(1, Math.min(60000, Number(result.expiresInMs) || 60000));
      return capability;
    },
    advanceOwnerCapabilityHead(nextHead) {
      assertCurrent();
      if (!capability || Date.now() >= capabilityExpiresAt) throw authorityError('owner-capability-expired');
      capabilityExpectedHead = String(nextHead || '') || null;
      return capabilityExpectedHead;
    },
    revoke() { revoked = true; revocationReason ||= 'transport-revoked'; capability = ''; capabilityExpiresAt = 0; return true; },
    watch(listener) {
      if (!link?.subscribe) return () => {};
      return link.subscribe(() => {
        if (revoked) return;
        const divergence = snapshotDivergence(immutableSnapshot, currentSnapshot());
        if (divergence) {
          revoked = true;
          revocationReason = divergence;
          listener?.({ type: 'revoked', reason: 'authority-changed' });
        }
      });
    },
  };
  return Object.freeze(authority);
}

export async function probeCardTransport({
  host,
  expectedCardId = readPersistedCardIdentity()?.id || '',
  fetchImpl = globalThis.fetch,
  transport = CARD_TRANSPORTS.DIRECT,
  signal,
  timeoutMs = 4000,
} = {}) {
  const normalizedHost = normalizeCardHost(host);
  if (!isLocalCardHost(normalizedHost)) throw new TypeError('A valid local Lightweaver card host is required.');
  const baseUrl = transport === CARD_TRANSPORTS.LOCAL ? '' : cardHostToUrl(normalizedHost);
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, timeoutMs);
  try {
    controller.signal.throwIfAborted();
    const response = await fetchImpl(`${baseUrl}/api/status`, {
      method: 'GET', cache: 'no-store', credentials: 'omit',
      signal: controller.signal,
      ...(transport === CARD_TRANSPORTS.DIRECT ? { targetAddressSpace: 'local' } : {}),
      // Keep this plain JSON GET CORS-safelisted for released cards.
      headers: { Accept: 'application/json' },
    });
    const status = await parseJsonResponse(response);
    controller.signal.throwIfAborted();
    const exact = exactStatus(status, { expectedCardId, host: normalizedHost });
    if (!exact.ok) return failure(exact.reason, normalizedHost, {
      expectedCardId: String(expectedCardId || ''), observedCardId: exact.observedCardId,
      ...(exact.observedCard ? { observedCard: exact.observedCard, readiness: status } : {}),
    });
    return { connected: true, host: normalizedHost, card: exact.card, readiness: status };
  } catch (cause) {
    if (cause?.reason === 'wrong-card') throw cause;
    return failure('direct-unavailable', normalizedHost, { cause });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

export function activateCardTransport(probe, {
  expectedCardId = readPersistedCardIdentity()?.id || '',
  expectedPersistedCardId = readPersistedCardIdentity()?.id || '',
  expectedPickerSelectionId = readPersistedCardIdentity()?.pickerSelectionId || '',
  fetchImpl = globalThis.fetch,
  link = getSharedCardLink(),
  transport = CARD_TRANSPORTS.DIRECT,
  ownerCapability = '',
  signal,
  acknowledge = true,
} = {}) {
  if (!probe.connected) return probe;
  const { host, card, readiness: status } = probe;
  const selection = readPersistedCardIdentity();
  if (signal?.aborted || isCardLinkUserDisconnected(link?.getState?.() || {})
    || (selection?.id || '') !== expectedPersistedCardId
    || (selection?.pickerSelectionId || '') !== expectedPickerSelectionId) {
    return failure('connection-superseded', host);
  }
  if (!card?.id || (expectedCardId && card.id !== expectedCardId)
    || (expectedPersistedCardId && card.id !== expectedPersistedCardId)) {
    return failure('wrong-card', host, { expectedCardId, observedCardId: card?.id });
  }
  const evidence = exactStatus(status, { host, expectedCardId: card.id });
  if (!evidence.ok) return failure(evidence.reason, host);
  if (cardRequiresExactWrites(card.id) && !supportsExactCardWrites(status)) {
    return failure('firmware-incompatible', host);
  }
  if (!acknowledge) {
    const checked = link?.getState?.();
    if (checked?.state !== 'connected-direct' || checked.host !== host || checked.card?.id !== card.id
      || checked.validatedBootId !== evidence.bootId) return failure('connection-superseded', host);
  }
  if (acknowledge) {
    const acknowledgedAt = new Date().toISOString();
    if (!expectedCardId) {
      persistCardIdentity(card, { acknowledgedAt });
      rememberCardHost(host);
      writeStoredCardHost(host);
    } else {
      refreshExpectedCardFirmware(card, { acknowledgedAt });
      rememberVerifiedPairedCardHost(host, card.id);
    }
    const paired = readPersistedCardIdentity();
    link?.dispatch?.({
      type: 'direct-status', connected: true, host, card,
      expectedCard: paired?.id === card.id ? paired : expectedCardId ? { id: expectedCardId } : card,
      allowAdopt: !expectedCardId,
      readiness: status, acknowledgedAt,
    });
  }
  revokeActiveCardTransportAuthority();
  activeTransportAuthority = createTransportAuthority({ transport, host, status, card, link, fetchImpl, ownerCapability });
  return activeTransportAuthority;
}

async function connectCardTransportOnce(options) {
  const paired = readPersistedCardIdentity();
  const { link, disconnectGeneration } = options;
  const probe = await probeCardTransport(options);
  if (link?.getState?.().disconnectGeneration !== disconnectGeneration) {
    return failure('connection-superseded', options.host);
  }
  return activateCardTransport(probe, {
    ...options,
    expectedPersistedCardId: paired?.id || '',
    expectedPickerSelectionId: paired?.pickerSelectionId || '',
  });
}

/**
 * Re-acquire an authority for the SAME card after its boot identity changed.
 *
 * Identity is not relaxed to recover from a restart: `expectedCardId` is
 * REQUIRED, and the fresh status probe still has to name that exact card, so a
 * different card answering at the same address is refused here exactly as it is
 * on a first connect. Without an expected id this refuses rather than probing —
 * an unattended re-acquire must never adopt whatever answers.
 */
export function reacquireCardTransportAuthority({ host, expectedCardId, ...rest } = {}) {
  const normalizedHost = normalizeCardHost(host);
  if (!isLocalCardHost(normalizedHost)) {
    return Promise.reject(new TypeError('A valid local Lightweaver card host is required.'));
  }
  const expected = String(expectedCardId || '').trim();
  if (!expected) {
    return Promise.resolve(failure('identity-missing', normalizedHost, { expectedCardId: '' }));
  }
  return connectCardTransport({ ...rest, host: normalizedHost, expectedCardId: expected });
}

function transportAcquisitionKey(host, expectedCardId, transport) {
  return `${normalizeCardHost(host)}\n${String(expectedCardId || '').trim()}\n${transport}`;
}

export function connectCardTransport(options = {}) {
  const host = normalizeCardHost(options.host);
  const link = options.link || getSharedCardLink();
  const current = link.getState();
  if (isCardLinkUserDisconnected(current)) return Promise.resolve(failure('connection-superseded', host));
  allowLanProbes();
  const expectedCardId = options.expectedCardId ?? readPersistedCardIdentity()?.id ?? '';
  const transport = options.transport || CARD_TRANSPORTS.DIRECT;
  const key = `${transportAcquisitionKey(host, expectedCardId, transport)}\n${current.disconnectGeneration || 0}`;
  const existing = transportAcquisitionFlights.get(key);
  if (existing) return existing;
  const flight = connectCardTransportOnce({
    ...options,
    host,
    expectedCardId,
    transport,
    link,
    disconnectGeneration: current.disconnectGeneration,
  }).finally(() => {
    if (transportAcquisitionFlights.get(key) === flight) {
      transportAcquisitionFlights.delete(key);
    }
  });
  transportAcquisitionFlights.set(key, flight);
  return flight;
}
