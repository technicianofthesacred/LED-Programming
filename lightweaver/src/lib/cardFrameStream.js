// Card frame streamer — throttled latest-frame-wins pump that carries computed
// RGB frames (["RRGGBB", ...]) to the Lightweaver card.
//
// Two transports:
//  - bridge: the card page's postMessage relay ('frame' type, bridge protocol
//    v1) — the only path from the HTTPS Studio (CSP + mixed content block all
//    direct HTTP/WS). The card page forwards each frame into its own
//    same-origin WebSocket ws://<card>:81/ws as {seg:[{i: pixels}]}.
//  - direct: Studio itself opens ws://<host>:81/ws — only possible when the
//    page is http/file (local dev). Binary frames are IGNORED by the firmware
//    (see led-art-mapper/app/src/main.js C2 note), so this is JSON text too.
//
// Timing contract (production plan C1): default 18 fps, hard cap 24 (card
// renders ~30), latest-frame-wins when the producer outruns the wire, and
// never a >2s silent gap while active — the card's frame-source watchdog
// reverts the canvas after 2s, so an idle stream re-sends its last frame.
// Stopping releases the canvas through the EXISTING control path
// ({cancelStream:true}), not a new message type.
//
// Chunking contract: the card drops any WS payload over 4096 bytes in silence,
// which capped a frame at ~450 pixels (see frameChunking.js). A frame is now
// split into FRAME_CHUNK_MAX_PIXELS-sized chunks carrying the per-segment
// 'start' write offset the firmware already parses. Frames at or under one
// chunk serialize exactly as before, so nothing changes for small strips.
//
// Latest-frame-wins is defined at FRAME granularity, not chunk granularity.
// The pump holds one latest frame; once a frame's chunk sequence starts it
// runs to completion or failure, and a newer frame produced mid-send waits for
// the next tick. A failed chunk makes the WHOLE frame undelivered, so the next
// tick (≤1/18s) resends the NEWEST frame from chunk 0, and the keepalive
// always resends the last frame IN FULL — a half-written frame therefore
// persists at most ~FRAME_KEEPALIVE_MS, with the card's 2s watchdog as the
// last resort behind that.

import { sendCardBridgeRequest, getCardBridgeVersion } from './cardBridge.js';
import { FRAME_CHUNK_MAX_PIXELS, chunkFramePixels, frameChunkPayload } from './frameChunking.js';
import { activeCardRequiresExactWrites, guardDirectCardMutation, readPersistedCardIdentity } from './cardIdentity.js';
import {
  canPushDirectlyToCard,
  cardHostToUrl,
  normalizeCardHost,
  readStoredCardHost,
} from './cardConnection.js';
import { captureCardMutation, fetchCardMutation, getActiveCardTransportAuthority } from './cardTransport.js';
import { applyPatternLabPreviewCalibrationToHex } from './patternLabPreviewCalibration.js';

export const DEFAULT_FRAME_FPS = 18;
export const MAX_FRAME_FPS = 24;
export const MIN_FRAME_FPS = 1;
// Re-send the latest frame if the wire has been quiet this long, so the card's
// 2s frame-source watchdog never fires mid-show. Must sit UNDER 1000ms:
// background tabs clamp setInterval to 1000ms, and a keepalive threshold above
// that would skip every other clamped tick — a 2000ms wire cadence that ties
// the watchdog exactly and flickers. At ≤900ms every clamped 1000ms tick
// re-sends, keeping the cadence at 1000ms, safely under the 2s watchdog.
export const FRAME_KEEPALIVE_MS = 850;
// Direct-WS congestion guard: past this many unsent bytes we skip the tick and
// let the next one carry the (newer) frame instead of queueing stale ones.
const WS_CONGESTION_BYTES = 8192;
export const FRAME_OWNERSHIP_CHANNEL = 'lightweaver-card-frame-owner-v1';
// Bridge protocol version whose relay forwards the per-segment 'start' offset.
// v≤2 relays build {i, id} only and keep ONE pending frame slot, so a second
// chunk would both land at pixel 0 and clobber the first — those cards get the
// first chunk plus an honest truncation signal instead.
const FRAME_CHUNK_BRIDGE_VERSION = 3;
const PHYSICAL_FRAME_BRIDGE_VERSION = 8;
// A truncated frame is a persistent condition (every frame stays truncated
// until the card is reflashed), and health fires once per pump. Re-arm the
// one-shot notice flag at most this often so a UI can toast/log on it without
// firing 18 times a second; the boolean itself stays true in every report.
export const FRAME_TRUNCATION_NOTICE_MS = 5000;
// Re-exported so consumers can name the cap in copy ("more than 416 pixels
// live") without reaching into the chunking module themselves.
export { FRAME_CHUNK_MAX_PIXELS } from './frameChunking.js';

export function clampFrameFps(fps) {
  const value = Number(fps);
  if (!Number.isFinite(value)) return DEFAULT_FRAME_FPS;
  return Math.min(MAX_FRAME_FPS, Math.max(MIN_FRAME_FPS, value));
}

// A relay reply that means the frame did NOT reach the LEDs. Mirrors the
// pump's own classification so a chunk failure ends the frame at the transport
// instead of letting later chunks write over a card that never got chunk 0.
function bridgeReplyFailed(reply) {
  if (!reply) return false;
  return reply.ok === false
    || reply.relayed === false
    || reply.delivered === false
    || reply.wsOpen === false;
}

// Bridge transport — every send is a postMessage to the card page, which owns
// the persistent socket. Requires bridge protocol v1 on the card (the relay
// rejects unknown types on v0 firmware, which surfaces as a normal error).
export function createBridgeFrameTransport(host = '') {
  return {
    kind: 'bridge',
    async sendFrame(pixels, seg, { isCurrent = () => true, physicalOrder = false } = {}) {
      const chunks = chunkFramePixels(pixels);
      if (!chunks.length) return { ok: true };
      if (physicalOrder && getCardBridgeVersion() === 0) {
        await sendCardBridgeRequest('status', {}, { host, timeoutMs: 1500, retryOnTimeout: false });
      }
      if (physicalOrder && getCardBridgeVersion() < PHYSICAL_FRAME_BRIDGE_VERSION) {
        const error = new Error('This card page needs a firmware update to preview exact physical LED order.');
        error.reason = 'physical-frame-unsupported';
        throw error;
      }
      const segField = Number.isInteger(seg) ? { seg } : {};
      const physicalField = physicalOrder ? { lwPhysical: 1 } : {};

      if (chunks.length > 1 && getCardBridgeVersion() < FRAME_CHUNK_BRIDGE_VERSION) {
        if (!isCurrent()) return { ok: true, fenced: true };
        // Shipped firmware (relay v≤2) drops 'start', so only the head of the
        // strip can be driven. Send that head — the owner still sees living
        // light — and report the truncation. Never silently drop the tail,
        // never claim a delivery that did not happen.
        const reply = await sendCardBridgeRequest('frame', {
          pixels: chunks[0].pixels,
          ...segField,
          ...physicalField,
        }, { host, timeoutMs: 1500, retryOnTimeout: false });
        if (bridgeReplyFailed(reply)) return reply;
        return {
          ...(reply || {}),
          ok: true,
          truncated: true,
          reason: 'bridge-frame-cap',
          sentPixels: chunks[0].pixels.length,
          framePixels: pixels.length,
        };
      }

      let lastReply = null;
      for (const chunk of chunks) {
        if (!isCurrent()) return { ok: true, fenced: true };
        // Sequential and AWAITED. The relay holds a single pending-frame slot
        // and only replies relayed:true after WebSocket.send returns, so
        // waiting for each ack is what guarantees the slot is empty before the
        // next chunk is posted — no relay queue change needed.
        // Accepted residual: if the bridge disconnects mid-frame, a chunk left
        // pending in the relay may flush late and transiently overwrite part
        // of a newer frame for ≤1 frame period. That is the same kind of
        // staleness the whole-frame path has always had; the keepalive's full
        // resend corrects it within ~850ms. Do not engineer around it.
        const reply = await sendCardBridgeRequest('frame', {
          pixels: chunk.pixels,
          ...(chunk.start > 0 ? { start: chunk.start } : {}),
          ...segField,
          ...physicalField,
        }, { host, timeoutMs: 1500, retryOnTimeout: false });
        if (bridgeReplyFailed(reply)) {
          // Frame-atomic: stop here and report the WHOLE frame undelivered.
          return {
            ...reply,
            ok: false,
            reason: reply.reason || (reply.wsOpen === false ? 'relay-socket-closed' : 'relay-send-failed'),
          };
        }
        lastReply = reply;
      }
      return lastReply || { ok: true };
    },
    sendCancel() {
      return sendCardBridgeRequest('control', { cancelStream: true }, { host, timeoutMs: 2500 });
    },
    close() { /* the card page owns the socket */ },
  };
}

// How long an unreachable card backs off between direct-WS open attempts:
// 250ms doubling to a 4s cap, so a dead card costs a few opens per minute
// instead of a fresh socket every ~55ms tick.
export const DIRECT_BACKOFF_MIN_MS = 250;
export const DIRECT_BACKOFF_MAX_MS = 4000;

// Direct transport — local dev (http/file pages) talks to the card itself.
export function createDirectFrameTransport(host = '', { WebSocketImpl, fetchImpl, nowImpl } = {}) {
  const resolvedHost = normalizeCardHost(host || readStoredCardHost());
  const WS = WebSocketImpl || (typeof WebSocket !== 'undefined' ? WebSocket : null);
  const doFetch = fetchImpl || ((...args) => fetch(...args));
  const binding = captureCardMutation(resolvedHost);
  const requireLegacyFrameTarget = () => {
    const paired = readPersistedCardIdentity();
    if (binding.exactWritesRequired || activeCardRequiresExactWrites()
      || (paired?.id || '') !== binding.pairedCardId) {
      throw revokedStreamError('exact-http-frames-required');
    }
  };
  const nowFn = nowImpl || (() => Date.now());
  let ws = null;
  let opening = null;
  let backoffMs = 0;
  let retryAt = 0;
  let physicalSupportVerified = false;

  async function verifyPhysicalSupport(identity = null) {
    if (physicalSupportVerified) return;
    const observed = identity || await guardDirectCardMutation(resolvedHost, { fetchImpl: doFetch });
    const response = await doFetch(`${cardHostToUrl(resolvedHost)}/api/status`, {
      method: 'GET', cache: 'no-store', credentials: 'omit',
    });
    const status = response?.ok ? await response.json().catch(() => null) : null;
    // The firmware reports this capability on /api/firmware-info only
    // (LightweaverWeb.cpp handleFirmwareInfo; /api/status never carries it:
    // LightweaverStorage.cpp runtimeStatusJson). Ask there when status is
    // silent, for the same card.
    let physical = status?.capabilities?.physicalFrameOrder?.version === 1;
    if (!physical && observed?.id && status?.cardId === observed.id) {
      const infoResponse = await doFetch(`${cardHostToUrl(resolvedHost)}/api/firmware-info`, {
        method: 'GET', cache: 'no-store', credentials: 'omit',
      }).catch(() => null);
      const info = infoResponse?.ok ? await infoResponse.json().catch(() => null) : null;
      physical = info?.cardId === observed.id && info?.capabilities?.physicalFrameOrder?.version === 1;
    }
    if (!observed?.id || status?.cardId !== observed.id || !physical) {
      const error = new Error('This card firmware cannot preview exact physical LED order. Update the card before streaming.');
      error.reason = 'physical-frame-unsupported';
      throw error;
    }
    physicalSupportVerified = true;
  }

  function noteOpenFailure() {
    backoffMs = backoffMs ? Math.min(DIRECT_BACKOFF_MAX_MS, backoffMs * 2) : DIRECT_BACKOFF_MIN_MS;
    retryAt = nowFn() + backoffMs;
  }

  async function openSocket(physicalOrder = false) {
    if (ws && ws.readyState === 1) {
      if (physicalOrder) await verifyPhysicalSupport();
      return ws;
    }
    if (opening) {
      const socket = await opening;
      if (physicalOrder) await verifyPhysicalSupport();
      return socket;
    }
    if (!WS) return Promise.reject(new Error('WebSocket is not available here.'));
    if (nowFn() < retryAt) {
      const error = new Error(`Waiting to retry ws://${resolvedHost}:81/ws`);
      error.reason = 'ws-backoff';
      return Promise.reject(error);
    }
    const identity = await guardDirectCardMutation(resolvedHost, { fetchImpl: doFetch });
    if (physicalOrder) await verifyPhysicalSupport(identity);
    // Another caller may have completed an open while identity was checked.
    if (ws && ws.readyState === 1) return ws;
    if (opening) {
      const socket = await opening;
      if (physicalOrder) await verifyPhysicalSupport();
      return socket;
    }
    if (nowFn() < retryAt) {
      // Still inside the backoff window: fail fast without opening a socket.
      // The pump counts this as an undelivered tick, which feeds the same
      // health path as a bridge failure.
      const error = new Error(`Waiting to retry ws://${resolvedHost}:81/ws`);
      error.reason = 'ws-backoff';
      return Promise.reject(error);
    }
    opening = new Promise((resolve, reject) => {
      let socket;
      try {
        socket = new WS(`ws://${resolvedHost}:81/ws`);
      } catch (error) {
        opening = null;
        noteOpenFailure();
        reject(error);
        return;
      }
      socket.onopen = () => { ws = socket; opening = null; backoffMs = 0; retryAt = 0; resolve(socket); };
      socket.onerror = () => {
        // Never keep using a socket after an error. Its replacement must pass
        // the exact-host identity check again before construction.
        if (ws === socket) ws = null;
        physicalSupportVerified = false;
      };
      socket.onclose = () => {
        if (ws === socket) ws = null;
        physicalSupportVerified = false;
        if (opening) {
          opening = null;
          noteOpenFailure();
          const error = new Error(`Could not open ws://${resolvedHost}:81/ws`);
          error.reason = 'ws-open-failed';
          reject(error);
        }
      };
    });
    return opening;
  }

  return {
    kind: 'direct',
    async sendFrame(pixels, seg, { isCurrent = () => true, physicalOrder = false } = {}) {
      requireLegacyFrameTarget();
      const socket = await openSocket(physicalOrder);
      requireLegacyFrameTarget();
      if (!isCurrent()) return { ok: true, fenced: true };
      // Congestion is judged ONCE per frame, before chunk 0 — never between
      // chunks. A frame that has begun must finish, or the card would render
      // the head of one frame spliced onto the tail of another.
      if (socket.bufferedAmount > WS_CONGESTION_BYTES) {
        // Congested: drop this frame; the throttle sends a newer one next tick.
        return { ok: true, dropped: true };
      }
      // Every card in the field already parses the per-segment 'start' write
      // offset (LightweaverWledWebSocket.cpp:76), so direct chunking needs no
      // firmware update.
      for (const chunk of chunkFramePixels(pixels)) {
        if (!isCurrent()) return { ok: true, fenced: true };
        socket.send(JSON.stringify(frameChunkPayload(chunk, seg, { physicalOrder })));
      }
      return { ok: true };
    },
    async sendCancel() {
      await guardDirectCardMutation(resolvedHost, { fetchImpl: doFetch });
      requireLegacyFrameTarget();
      const response = await fetchCardMutation(`${cardHostToUrl(resolvedHost)}/api/control`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cancelStream: true }),
      }, doFetch, binding);
      const body = response?.json ? await response.json().catch(() => ({ ok: true })) : { ok: true };
      // A refusal (the card answered, but not with yes) is not a release.
      return response?.ok === false ? { ...body, ok: false, status: response.status } : body;
    },
    close() {
      try { ws?.close(); } catch { /* noop */ }
      ws = null;
      opening = null;
      backoffMs = 0;
      retryAt = 0;
      physicalSupportVerified = false;
    },
  };
}

function authoritySnapshot(authority = {}) {
  const value = authority.snapshot?.() || authority;
  return {
    host: normalizeCardHost(value.host || authority.host || ''),
    cardId: String(value.cardId || authority.cardId || ''),
    bootId: String(value.bootId || authority.bootId || ''),
    ownerSessionId: String(value.ownerSessionId || authority.ownerSessionId || ''),
    operationGeneration: Number(value.operationGeneration ?? authority.operationGeneration ?? 0),
  };
}

function sameAuthoritySnapshot(left, right) {
  return left.host === right.host
    && left.cardId === right.cardId
    && left.bootId === right.bootId
    && left.ownerSessionId === right.ownerSessionId
    && left.operationGeneration === right.operationGeneration;
}

function revokedStreamError(reason = 'authority-revoked') {
  const error = new Error('HTTP frame authority was revoked. Reconnect before streaming again.');
  error.reason = reason;
  return error;
}

export const HTTP_FRAME_RETRIES = 3;

export function createHttpFrameTransport(host = '', {
  authority,
  fetchImpl = globalThis.fetch,
  nowImpl = () => Date.now(),
  maxChunkPixels = FRAME_CHUNK_MAX_PIXELS,
  leaseRefreshMarginMs = 500,
} = {}) {
  if (!authority || !['direct-lna', 'local-origin'].includes(authority.transport)) {
    throw new TypeError('A direct-lna or local-origin card authority is required.');
  }
  const resolvedHost = normalizeCardHost(host || authority.host || readStoredCardHost());
  const initial = authoritySnapshot(authority);
  const baseUrl = authority.transport === 'local-origin' ? '' : cardHostToUrl(resolvedHost);
  let lease = null;
  let revoked = false;
  let nextSequence = 0;
  let physicalSupportVerified = false;

  const assertAuthority = () => {
    if (revoked || authority.revoked === true || !sameAuthoritySnapshot(initial, authoritySnapshot(authority))) {
      revoked = true;
      throw revokedStreamError();
    }
  };
  const post = async (path, body) => {
    assertAuthority();
    if (authority.exactWritesRequired || activeCardRequiresExactWrites()) {
      if (!authority.exactWritesRequired || typeof authority.request !== 'function') throw revokedStreamError();
      const result = await authority.request(path, { method: 'POST', body });
      assertAuthority();
      return result;
    }
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method: 'POST',
      cache: 'no-store',
      credentials: 'omit',
      ...(authority.transport === 'direct-lna' ? { targetAddressSpace: 'local' } : {}),
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response?.ok) {
      // The card says why in its reply; carry its words so the owner sees them.
      const said = await response?.json?.().then(body => String(body?.error || '').slice(0, 120)).catch(() => '');
      const error = new Error(said ? `The card refused the live frame: ${said}.` : `Card frame endpoint returned HTTP ${response?.status || 0}.`);
      error.reason = 'http-frame-failed';
      error.cardSaid = said;
      throw error;
    }
    const result = await response.json().catch(() => ({ ok: true }));
    assertAuthority();
    return result;
  };
  const bindings = () => {
    const capability = String(authority.ownerCapability || '');
    if (!capability) throw revokedStreamError('owner-capability-required');
    return {
      ...initial,
      capability,
      expectedHead: authority.ownerCapabilityExpectedHead || '',
    };
  };
  const ensurePhysicalSupport = async () => {
    if (physicalSupportVerified) return;
    assertAuthority();
    let status;
    if (typeof authority.request === 'function') status = await authority.request('/api/status');
    else {
      const response = await fetchImpl(`${baseUrl}/api/status`, {
        method: 'GET', cache: 'no-store', credentials: 'omit',
        ...(authority.transport === 'direct-lna' ? { targetAddressSpace: 'local' } : {}),
      });
      status = response?.ok ? await response.json().catch(() => null) : null;
    }
    assertAuthority();
    // Same as the WebSocket path: /api/status never carries this capability,
    // /api/firmware-info does. It must answer for the same card and boot.
    let physical = status?.capabilities?.physicalFrameOrder?.version === 1;
    if (!physical && status?.cardId === initial.cardId && status?.bootId === initial.bootId) {
      let info;
      if (typeof authority.request === 'function') info = await authority.request('/api/firmware-info').catch(() => null);
      else {
        const infoResponse = await fetchImpl(`${baseUrl}/api/firmware-info`, {
          method: 'GET', cache: 'no-store', credentials: 'omit',
          ...(authority.transport === 'direct-lna' ? { targetAddressSpace: 'local' } : {}),
        }).catch(() => null);
        info = infoResponse?.ok ? await infoResponse.json().catch(() => null) : null;
      }
      assertAuthority();
      physical = info?.cardId === initial.cardId && (!info?.bootId || info.bootId === initial.bootId)
        && info?.capabilities?.physicalFrameOrder?.version === 1;
    }
    if (status?.cardId !== initial.cardId || status?.bootId !== initial.bootId || !physical) {
      const error = new Error('This card firmware cannot preview exact physical LED order. Update the card before streaming.');
      error.reason = 'physical-frame-unsupported';
      throw error;
    }
    physicalSupportVerified = true;
  };
  const acquireLease = async sequence => {
    const result = await post('/api/stream/lease', bindings());
    if (!result?.leaseId) throw new Error('The card did not grant an HTTP frame lease.');
    lease = {
      leaseId: String(result.leaseId),
      expiresAt: nowImpl() + Math.max(1, Number(result.expiresInMs) || 1000),
    };
    nextSequence = Number.isSafeInteger(Number(result.nextSequence)) ? Number(result.nextSequence) : sequence;
  };
  const ensureLease = async sequence => {
    if (!lease || nowImpl() >= lease.expiresAt - leaseRefreshMarginMs) await acquireLease(sequence);
  };

  const sendFrameOnce = async (pixels, seg, { isCurrent = () => true, sequence, physicalOrder = false } = {}) => {
      assertAuthority();
      if (!Array.isArray(pixels) || !pixels.length) return { ok: true };
      if (physicalOrder) await ensurePhysicalSupport();
      const named = Number.isSafeInteger(Number(sequence));
      await ensureLease(named ? Number(sequence) : nextSequence);
      // A caller that names no sequence takes the card's: a fresh lease starts
      // the count again, so it is read after the lease, never before.
      const requestedSequence = named ? Number(sequence) : nextSequence;
      if (requestedSequence < nextSequence) {
        const error = new Error('HTTP frame sequence must increase monotonically.');
        error.reason = 'non-monotonic-sequence';
        throw error;
      }
      let wireSequence = requestedSequence;
      const chunkSize = Math.max(1, Math.min(FRAME_CHUNK_MAX_PIXELS, Number(maxChunkPixels) || FRAME_CHUNK_MAX_PIXELS));
      let last = { ok: true };
      for (let start = 0; start < pixels.length; start += chunkSize) {
        if (!isCurrent()) return { ok: true, fenced: true };
        const chunkPixels = pixels.slice(start, start + chunkSize);
        last = await post('/api/stream/frame', {
          ...bindings(),
          leaseId: lease.leaseId,
          sequence: wireSequence,
          start,
          pixels: chunkPixels,
          ...(Number.isInteger(seg) ? { seg } : {}),
          ...(physicalOrder ? { lwPhysical: 1 } : {}),
        });
        // Every accepted frame extends the card's lease; follow it, so a
        // running stream is not stopped and re-leased every second.
        if (lease && Number(last?.expiresInMs) > 0) lease.expiresAt = nowImpl() + Number(last.expiresInMs);
        const reportedNext = Number(last?.nextSequence);
        wireSequence = Number.isSafeInteger(reportedNext) && reportedNext > wireSequence
          ? reportedNext
          : wireSequence + 1;
      }
      nextSequence = wireSequence;
      return last;
  };

  return Object.freeze({
    kind: 'http',
    async sendFrame(pixels, seg, options = {}) {
      // One lost reply leaves this side and the card disagreeing about the next
      // sequence, and a busy card can let its 1.5 second lease lapse before the
      // frame arrives; either way the card answers 409. A caller that names no
      // sequence takes a fresh lease and sends the frame again, a few times,
      // before the failure is reported.
      for (let attempt = 0; ; attempt += 1) {
        try {
          return await sendFrameOnce(pixels, seg, options);
        } catch (error) {
          if (attempt >= HTTP_FRAME_RETRIES || error?.reason !== 'http-frame-failed'
            || Number.isSafeInteger(Number(options.sequence)) || revoked) throw error;
          lease = null;
        }
      }
    },
    async sendCancel() {
      if (revoked) return { ok: true, revoked: true };
      assertAuthority();
      if (lease) await post('/api/stream/stop', { ...bindings(), leaseId: lease.leaseId });
      revoked = true;
      lease = null;
      return { ok: true };
    },
    close() { revoked = true; lease = null; },
  });
}

export function defaultFrameTransport(host = '', { authority } = {}) {
  if (authority?.ownerCapability && ['direct-lna', 'local-origin'].includes(authority.transport)) {
    return createHttpFrameTransport(host, { authority });
  }
  return canPushDirectlyToCard()
    ? createDirectFrameTransport(host)
    : createBridgeFrameTransport(host);
}

function defaultOwnershipInstanceId() {
  try { return globalThis.crypto?.randomUUID?.() || `frame-${Date.now()}-${Math.random()}`; }
  catch { return `frame-${Date.now()}-${Math.random()}`; }
}

function newerOwnershipClaim(candidate, current) {
  if (!current) return true;
  const candidateTime = Number(candidate?.startedAt) || 0;
  const currentTime = Number(current?.startedAt) || 0;
  if (candidateTime !== currentTime) return candidateTime > currentTime;
  return String(candidate?.ownerId || '') > String(current?.ownerId || '');
}

// Coordinates streams within this JS realm through the local registry and
// across same-origin tabs through BroadcastChannel. The coordinator is
// injectable so ownership and tab handoff stay deterministic in tests.
export function createFrameOwnershipCoordinator({
  BroadcastChannelImpl = typeof window !== 'undefined' ? globalThis.BroadcastChannel : null,
  channelName = FRAME_OWNERSHIP_CHANNEL,
  instanceId = defaultOwnershipInstanceId(),
} = {}) {
  const owners = new Map();
  let sequence = 0;
  let lastStartedAt = 0;

  function supersede(entry, nextClaim) {
    if (!entry || entry.released) return;
    entry.released = true;
    if (owners.get(entry.host) === entry) owners.delete(entry.host);
    try { entry.channel?.close?.(); } catch { /* noop */ }
    try { entry.onSuperseded?.(nextClaim); } catch { /* ownership must still transfer */ }
  }

  return {
    // True when a claim came from another coordinator (another tab or window).
    isForeign(candidate) {
      const ownerId = String(candidate?.ownerId || '');
      return Boolean(ownerId) && !ownerId.startsWith(`${instanceId}:`);
    },
    claim({ host = '', startedAt = Date.now(), onSuperseded } = {}) {
      const normalizedHost = normalizeCardHost(host);
      const existing = owners.get(normalizedHost);
      const claimStartedAt = Math.max(Number(startedAt) || 0, lastStartedAt + 1);
      lastStartedAt = claimStartedAt;
      const claim = {
        type: 'claim',
        host: normalizedHost,
        ownerId: `${instanceId}:${++sequence}`,
        startedAt: claimStartedAt,
      };
      if (existing) supersede(existing, claim);

      let channel = null;
      if (typeof BroadcastChannelImpl === 'function') {
        try { channel = new BroadcastChannelImpl(channelName); } catch { channel = null; }
      }
      const entry = { ...claim, channel, onSuperseded, released: false };
      owners.set(normalizedHost, entry);
      if (channel) {
        channel.onmessage = event => {
          const candidate = event?.data;
          if (!['claim', 'reclaim'].includes(candidate?.type) || normalizeCardHost(candidate.host) !== normalizedHost) return;
          if (candidate.type === 'reclaim') { supersede(entry, candidate); return; }
          if (candidate.ownerId === entry.ownerId || !newerOwnershipClaim(candidate, entry)) return;
          supersede(entry, candidate);
        };
        try { channel.postMessage(claim); } catch { /* local ownership still applies */ }
      }

      return {
        ownerId: entry.ownerId,
        host: normalizedHost,
        isOwner: () => !entry.released && owners.get(normalizedHost) === entry,
        release() {
          if (entry.released) return;
          entry.released = true;
          if (owners.get(normalizedHost) === entry) owners.delete(normalizedHost);
          try { channel?.close?.(); } catch { /* noop */ }
        },
      };
    },
    reclaim({ host = '' } = {}) {
      const normalizedHost = normalizeCardHost(host);
      const message = {
        type: 'reclaim',
        host: normalizedHost,
        ownerId: `${instanceId}:reclaim:${++sequence}`,
        startedAt: Date.now(),
      };
      const existing = owners.get(normalizedHost);
      if (existing) supersede(existing, message);
      if (typeof BroadcastChannelImpl === 'function') {
        let channel = null;
        try {
          channel = new BroadcastChannelImpl(channelName);
          channel.postMessage(message);
        } catch { /* local reclaim still applies */ }
        Promise.resolve().then(() => {
          try { channel?.close?.(); } catch { /* noop */ }
        });
      }
      return { host: normalizedHost, reclaimed: Boolean(existing) };
    },
  };
}

const defaultFrameOwnershipCoordinator = createFrameOwnershipCoordinator();

export async function reclaimCardFrameStreams(host = '', {
  ownershipCoordinator = defaultFrameOwnershipCoordinator,
  handoffMs = 50,
  setTimeoutImpl = (...args) => setTimeout(...args),
} = {}) {
  const result = ownershipCoordinator?.reclaim?.({ host }) || { host: normalizeCardHost(host), reclaimed: false };
  const delay = Math.max(0, Number(handoffMs) || 0);
  if (delay) await new Promise(resolve => setTimeoutImpl(resolve, delay));
  return result;
}

// The streamer. push() as fast as you like (every RAF); frames go out on the
// throttle clock, one in flight at a time, newest frame always winning.
//
// Delivery health: every pump outcome is classified. A send rejection OR a
// bridge reply carrying wsOpen:false (F1 contract: the card page's socket to
// the card was not open, the frame was NOT delivered) counts as a failure;
// a reply without a wsOpen field (older firmware) is unknown → assumed
// delivered. Failures feed getStats() and the optional onHealth callback so
// the UI can warn and auto-stop instead of streaming into the void. A frame
// the transport could only partially deliver (a pre-v3 relay that cannot carry
// chunk offsets) is reported separately as truncated: delivered stays true for
// the part that IS lit, and the truncation reason rides the same health path
// so the UI can ask for a firmware update.
export function createCardFrameStream({
  host = '',
  fps = DEFAULT_FRAME_FPS,
  seg = undefined,
  transport = null,
  authority = null,
  keepaliveMs = FRAME_KEEPALIVE_MS,
  canSendFrame = () => true,
  onHealth = null,
  ownershipCoordinator = defaultFrameOwnershipCoordinator,
  setIntervalImpl = (...args) => setInterval(...args),
  clearIntervalImpl = (...args) => clearInterval(...args),
  now = () => Date.now(),
  colorProfile = null,
  getColorProfile = null,
  physicalOrder = true,
} = {}) {
  const verifiedAuthority = authority || getActiveCardTransportAuthority(host);
  const wire = activeCardRequiresExactWrites() && verifiedAuthority?.ownerCapability
    ? createHttpFrameTransport(host, { authority: verifiedAuthority })
    : transport === 'bridge' || transport === 'legacy-bridge'
    ? createBridgeFrameTransport(host)
    : transport === 'direct' && verifiedAuthority?.ownerCapability
      ? createHttpFrameTransport(host, { authority: verifiedAuthority })
      : transport === 'direct'
      ? createDirectFrameTransport(host)
    : ['direct-lna', 'local-origin'].includes(transport) && verifiedAuthority?.ownerCapability
        ? createHttpFrameTransport(host, { authority: verifiedAuthority })
        : ['direct-lna', 'local-origin'].includes(transport)
          ? createDirectFrameTransport(host)
        : transport || defaultFrameTransport(host, { authority: verifiedAuthority });
  const ownershipHost = normalizeCardHost(host || readStoredCardHost());
  let frameFps = clampFrameFps(fps);
  let timer = null;
  let active = false;
  let yielded = false;
  let ownership = null;
  let transportClosed = false;
  let latest = null;
  let latestDirty = false;
  let inflightPromise = null;
  let sendGeneration = 0;
  let stoppingPromise = null;
  let lastSentAt = 0;
  let lastDeliveredAt = 0;
  let sentFrames = 0;
  let droppedFrames = 0;
  let undeliveredFrames = 0;
  let consecutiveFailures = 0;
  let failingSince = 0;
  let lastError = null;
  let truncatedFrames = 0;
  let truncatedReason = null;
  let truncatedSince = 0;
  let truncationNotice = false;
  let truncationNoticeAt = 0;

  function closeTransport() {
    if (transportClosed) return;
    transportClosed = true;
    wire.close?.();
  }

  function noteFailure(error) {
    lastError = error;
    consecutiveFailures += 1;
    undeliveredFrames += 1;
    if (!failingSince) failingSince = now();
    // The frame never reached the card — keep it dirty so the very next tick
    // retries instead of waiting out the keepalive window.
    latestDirty = true;
  }

  // A partially delivered frame is NOT a failure — what was sent is genuinely
  // lit — but it must never read as full delivery either. The condition is
  // sticky while it lasts and clears the moment a whole frame lands.
  function noteTruncation(result) {
    if (result?.truncated !== true) {
      truncatedReason = null;
      truncatedSince = 0;
      truncationNotice = false;
      truncationNoticeAt = 0;
      return;
    }
    truncatedFrames += 1;
    truncatedReason = result.reason || 'frame-truncated';
    if (!truncatedSince) truncatedSince = now();
    truncationNotice = truncationNoticeAt === 0 || (now() - truncationNoticeAt) >= FRAME_TRUNCATION_NOTICE_MS;
    if (truncationNotice) truncationNoticeAt = now();
  }

  function emitHealth() {
    if (typeof onHealth !== 'function') return;
    try {
      onHealth({
        active,
        delivered: consecutiveFailures === 0,
        consecutiveFailures,
        failingForMs: failingSince ? now() - failingSince : 0,
        lastDeliveredAt,
        lastError,
        otherWindow: lastError?.otherWindow === true,
        // Existing consumers all gate on delivered/consecutiveFailures before
        // reading reason, so surfacing the truncation cause here reaches the
        // UI without changing any failure path.
        reason: lastError?.reason || truncatedReason || null,
        truncated: Boolean(truncatedReason),
        truncatedReason,
        truncationNotice,
        truncatedForMs: truncatedSince ? now() - truncatedSince : 0,
      });
    } catch { /* a health listener must never break the pump */ }
  }

  function yieldOwnership(nextClaim) {
    if (yielded) return;
    yielded = true;
    active = false;
    sendGeneration += 1;
    if (timer !== null) { clearIntervalImpl(timer); timer = null; }
    latest = null;
    latestDirty = false;
    const reclaimed = nextClaim?.type === 'reclaim';
    const error = new Error(reclaimed
      ? 'Recover lights reclaimed this card from active browser frame streams.'
      : 'Another tab or Lightweaver screen took control of this card stream.');
    error.reason = reclaimed ? 'stream-reclaimed' : 'stream-superseded';
    // A claim made by this very window (another screen, a test tool) is told
    // apart from one made in another browser tab, which the owner can take back.
    error.otherWindow = ownershipCoordinator?.isForeign?.(nextClaim) === true;
    lastError = error;
    consecutiveFailures = Math.max(1, consecutiveFailures);
    undeliveredFrames += 1;
    if (!failingSince) failingSince = now();
    closeTransport();
    emitHealth();
  }

  async function pump() {
    if (!active || inflightPromise || !canSendFrame()) return;
    const idleTooLong = latest && (now() - lastSentAt) >= keepaliveMs;
    if (!latestDirty && !idleTooLong) return;
    const frame = latest;
    latestDirty = false;
    const generation = sendGeneration;
    const isCurrent = () => active
      && !yielded
      && generation === sendGeneration
      && canSendFrame()
      && (!ownership || ownership.isOwner());
    const send = (async () => {
      try {
        const result = await wire.sendFrame(frame, seg, { isCurrent, physicalOrder });
        // A newer same-host stream may claim ownership while this send is in
        // flight. Its acknowledgement must not revive or mark this stream
        // healthy after it has yielded.
        if (!isCurrent() || result?.fenced === true) return;
        if (result?.dropped === true) {
          droppedFrames += 1;
          const error = new Error('The newest frame was dropped because the card connection is congested.');
          error.reason = result.reason || 'transport-congested';
          noteFailure(error);
        } else if (result && (result.ok === false || result.relayed === false || result.delivered === false)) {
          const error = new Error(result.error || 'The card page did not relay the frame to the LEDs.');
          error.reason = result.reason || (result.wsOpen === false ? 'relay-socket-closed' : 'relay-send-failed');
          noteFailure(error);
        } else if (result && result.wsOpen === false) {
          // F1 contract: the relay accepted the postMessage but its socket to
          // the card was closed — the frame did NOT reach the LEDs.
          const error = new Error('The card page could not reach the card (its socket to the card is closed).');
          error.reason = 'relay-socket-closed';
          noteFailure(error);
        } else {
          lastSentAt = now();
          lastDeliveredAt = lastSentAt;
          sentFrames += 1;
          lastError = null;
          consecutiveFailures = 0;
          failingSince = 0;
          noteTruncation(result);
        }
      } catch (error) {
        if (isCurrent()) noteFailure(error);
      }
      if (isCurrent()) emitHealth();
    })();
    inflightPromise = send;
    try {
      await send;
    } finally {
      if (inflightPromise === send) inflightPromise = null;
    }
  }

  function start() {
    if (active || yielded) return false;
    ownership = ownershipCoordinator?.claim?.({
      host: ownershipHost,
      startedAt: now(),
      onSuperseded: yieldOwnership,
    }) || null;
    active = true;
    lastSentAt = now();
    timer = setIntervalImpl(pump, Math.round(1000 / frameFps));
    return true;
  }

  function push(pixels) {
    if (yielded || !Array.isArray(pixels) || !pixels.length) return false;
    // Frame producers intentionally reuse their pixel buffers. Keep our own
    // immutable snapshot so a later render cannot alter a queued/in-flight
    // frame.
    if (latestDirty) droppedFrames += 1; // previous frame never made the wire
    const profile = typeof getColorProfile === 'function' ? getColorProfile() : colorProfile;
    latest = profile
      ? pixels.map(pixel => applyPatternLabPreviewCalibrationToHex(pixel, profile))
      : pixels.slice();
    latestDirty = true;
    return true;
  }

  function stop({ cancel } = {}) {
    if (stoppingPromise) return stoppingPromise;
    if (!active) {
      ownership?.release?.();
      ownership = null;
      closeTransport();
      return Promise.resolve();
    }
    const claim = ownership;
    const ownsCard = () => !yielded && (claim?.isOwner?.() ?? true);
    const pendingSend = inflightPromise;
    active = false;
    sendGeneration += 1;
    if (timer !== null) { clearIntervalImpl(timer); timer = null; }
    latest = null;
    latestDirty = false;
    // Release the card's frame-source claim so its own pattern resumes —
    // the existing control path, never a bespoke stop message.
    stoppingPromise = (async () => {
      try {
        // Anything already posted to the wire must settle before cancel. The
        // generation/authority fence prevents later chunks from following it,
        // and this ordering guarantees cancel is the last command to land.
        if (pendingSend) await pendingSend;
        if (ownsCard()) {
          if (cancel) await cancel(ownsCard, wire.kind === 'http' ? () => wire.sendCancel() : null);
          else {
            const reply = await wire.sendCancel();
            // The card refusing the release must not read as the look being back.
            if (bridgeReplyFailed(reply)) throw Object.assign(new Error('The card did not accept the release of the lights'), { reason: 'release-refused', status: reply.status });
          }
        }
      } catch (error) {
        lastError = error;
        if (cancel) throw error;
      } finally {
        claim?.release?.();
        ownership = null;
        closeTransport();
      }
    })();
    return stoppingPromise;
  }

  return {
    start,
    push,
    stop,
    setFps(next) {
      frameFps = clampFrameFps(next);
      if (active && timer !== null) {
        clearIntervalImpl(timer);
        timer = setIntervalImpl(pump, Math.round(1000 / frameFps));
      }
    },
    isActive() { return active; },
    getStats() {
      return {
        active,
        fps: frameFps,
        transport: wire.kind || 'custom',
        sentFrames,
        droppedFrames,
        undeliveredFrames,
        truncatedFrames,
        truncated: Boolean(truncatedReason),
        truncatedReason,
        consecutiveFailures,
        failingForMs: failingSince ? now() - failingSince : 0,
        lastSentAt,
        lastDeliveredAt,
        lastError,
      };
    },
  };
}
