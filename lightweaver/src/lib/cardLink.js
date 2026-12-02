// Card link — one honest connection state machine for the Studio <-> card path.
//
// The Studio has two live transports to the card:
//   - direct HTTP polling (useCardStatus) when the page itself is on http/file
//   - the card-page postMessage bridge (cardBridge.js) when the page is on
//     HTTPS, where the browser blocks direct HTTP/WS to the card entirely
// Historically the footer indicator mixed several signals and never read the
// bridge at all, so on led.mandalacodes.com it simply lied. Everything that
// wants to know "are we actually talking to the card, and if not, why?" now
// reads THIS module instead.
//
// Shape: a pure reducer (reduceCardLink) that Node contract tests can drive
// directly, a small runtime factory (createCardLink) that adds the bridge
// keepalive ping loop and connect timeout, and a shared browser instance
// wired to cardBridge's change events for the app to subscribe to.
import {
  CARD_BRIDGE_CHANGED_EVENT,
  bootstrapCardBridgeFromOpener,
  existingCardBridgeWindow,
  getCardBridgeState,
  isCardBridgeLaunch,
  openCardBridge,
  restoreCardBridgeHandoff,
  sendCardBridgeRequest,
  verifyCardBridgeIdentity,
} from './cardBridge.js';
import { cardHostToUrl, normalizeCardHost, readStoredCardHost, rememberCardHost, rememberVerifiedPairedCardHost, writeStoredCardHost } from './cardConnection.js';
import {
  classifyPairedCardReadiness,
  compareCardIdentity,
  cardIdentityForgotAfter,
  cardRequiresExactWrites,
  normalizeCardIdentity,
  persistCardIdentity,
  readPersistedCardIdentity,
  verifyExpectedCardAtHost,
} from './cardIdentity.js';
import { supportsExactCardWrites } from './cardExactWrites.js';
import { readCardCommissioning } from './cardCommissioningFlow.js';
import { isCardLinkConnected as isFreshCardLinkConnected, isCardTransportConnected } from './cardConnectionFlow.js';
import { classifyCardReadiness, isDifferentCardMismatch } from './cardReadiness.js';
import { recordCardLinkTransition } from './cardLinkJournal.js';
import {
  acceptWifiHandoff,
  clearWifiHandoffRecovery,
  inspectFinalStationHandoff,
  markWifiHandoffAckAttempted,
  normalizeWifiHandoffCorrelation,
} from './cardWifiHandoff.js';

export const CARD_LINK_PING_INTERVAL_MS = 5000;
export const CARD_LINK_DIRECT_PING_INTERVAL_MS = 20000;
// A busy real card answers status in ~3.4 s (2026-11-21). At 2.5 s every
// keepalive to it failed and the footer said "Card stopped responding" about a
// card that was answering (F-C1).
export const CARD_LINK_PING_TIMEOUT_MS = 6000;
export const CARD_LINK_PING_MISS_LIMIT = 2;
export const CARD_LINK_CONNECT_TIMEOUT_MS = 15000;
/**
 * Revalidation gets three times the first-connection budget: 45s in
 * production. A card being revalidated has already answered once and is
 * usually rebooting because Studio asked it to, so it deserves more patience
 * than one that has never replied — while still being bounded, which it was
 * not at all before.
 */
export const REVALIDATE_TIMEOUT_MULTIPLIER = 3;
// Set once a bridge session succeeds; on the next app load we try one re-ping
// before showing the one-click "Connect to card" affordance.
export const CARD_LINK_BRIDGE_ACTIVE_KEY = 'lw_card_bridge_was_active';
const CARD_LINK_USER_DISCONNECTED_KEY = 'lw_card_link_user_disconnected';

export const CARD_LINK_STATES = ['disconnected', 'connecting', 'reconnecting', 'reconnecting-bridge', 'revalidating', 'connected-bridge', 'connected-direct'];

function browserWindow() {
  return typeof window !== 'undefined' ? window : null;
}

export function initialCardLinkState(host = '') {
  return {
    state: 'disconnected',
    reason: 'never-connected',
    transport: '',
    host: host || '',
    missedPings: 0,
    card: null,
    acknowledgedAt: '',
    activity: 'idle',
    directDiscoveryRevision: 0,
    directDiscoveryBootId: '',
    readiness: null,
    cardBlank: null,
    expectedCard: null,
    validatedBootId: '',
    retiredBootId: '',
    candidateBootId: '',
    rivalBootId: '',
    requiresStableRevalidation: false,
    revalidationGeneration: 0,
    operationGeneration: 1,
    disconnectGeneration: 0,
    handoffCorrelation: null,
    handoffFlowId: '',
    handoffEnvelopeCount: 0,
    handoffAckReady: false,
    handoffAckAttempted: false,
    handoffAckInFlight: false,
    handoffAckSent: false,
    handoffBridgeLifecycle: null,
    handoffStationVerified: false,
    handoffReloadRecovery: false,
  };
}

function clearedLiveEvidence(prev, additions = {}, {
  requireStable = true,
  clearValidatedBoot = false,
} = {}) {
  return {
    ...prev,
    readiness: null,
    cardBlank: null,
    validatedBootId: clearValidatedBoot ? '' : prev.validatedBootId,
    retiredBootId: clearValidatedBoot ? '' : prev.retiredBootId,
    candidateBootId: '',
    rivalBootId: '',
    requiresStableRevalidation: requireStable,
    revalidationGeneration: requireStable
      ? (prev.revalidationGeneration || 0) + 1
      : (prev.revalidationGeneration || 0),
    acknowledgedAt: '',
    activity: 'idle',
    operationGeneration: (prev.operationGeneration || 0) + 1,
    handoffCorrelation: null,
    handoffFlowId: '',
    handoffEnvelopeCount: 0,
    handoffAckReady: false,
    handoffAckAttempted: false,
    handoffAckInFlight: false,
    handoffAckSent: false,
    handoffBridgeLifecycle: null,
    handoffStationVerified: false,
    handoffReloadRecovery: false,
    // Only the one transition that earns it sets this (see 'direct-status').
    directCardMayReturn: false,
    ...additions,
  };
}

// A card Studio already knew, on a direct link, that simply stopped answering.
// The link keeps asking that exact card at that exact address; see the
// 'disconnected' branch of the runtime dispatch.
function directCardWorthAsking(candidate) {
  return candidate.state === 'disconnected'
    && candidate.transport === 'direct'
    && candidate.reason === 'no-answer'
    && candidate.directCardMayReturn === true
    && Boolean(candidate.host)
    && Boolean(candidate.expectedCard?.id);
}

function sameWifiHandoffCorrelation(left, right) {
  const a = normalizeWifiHandoffCorrelation(left);
  const b = normalizeWifiHandoffCorrelation(right);
  return Boolean(a && b)
    && a.host === b.host
    && a.expectedCardId === b.expectedCardId
    && a.expectedFirmwareVersion === b.expectedFirmwareVersion
    && a.expectedBuildId === b.expectedBuildId
    && a.expectedBootId === b.expectedBootId
    && a.handoffGeneration === b.handoffGeneration;
}

function normalizeHandoffFlowId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{16,96}$/.test(value) ? value : '';
}

function matchingHandoffReadyStatus(status, correlation) {
  const accepted = acceptWifiHandoff({
    status,
    expectedCard: {
      id: correlation.expectedCardId,
      firmwareVersion: correlation.expectedFirmwareVersion,
      buildId: correlation.expectedBuildId,
    },
    expectedBootId: correlation.expectedBootId,
    lastGeneration: correlation.handoffGeneration - 1,
  });
  return sameWifiHandoffCorrelation(accepted, correlation);
}

function readinessReason(classified = {}) {
  if (classified.reason === 'unexpected-card') return 'wrong-card';
  if (classified.reason === 'unexpected-firmware-version') return 'wrong-firmware-version';
  if (classified.reason === 'unexpected-firmware-build') return 'wrong-firmware-build';
  return classified.reason || '';
}

// The paired card answered with firmware Studio had not written down yet.
// `classifyPairedCardReadiness` has already re-learned the PERSISTED note; this
// carries the same re-learning into the link's own in-memory expectation, or
// every later reader of `link.expectedCard` — the Patterns live-preview
// authority in lw-pattern.jsx among them — keeps comparing the card against a
// note that has already been replaced, and refuses it.
//
// Only ever for the same card id, and only from an identity the card itself
// proved valid. A different id is untouched here and still fails the gate below.
function relearnedExpectedCard(expectedCard, classified) {
  if (!expectedCard || classified?.identityValid !== true) return expectedCard;
  const expectedId = String(expectedCard.id || expectedCard.cardId || '').trim();
  if (!expectedId || expectedId !== classified.cardId) return expectedCard;
  if (expectedCard.firmwareVersion === classified.firmwareVersion
    && expectedCard.buildId === classified.buildId) {
    return expectedCard;
  }
  return {
    ...expectedCard,
    firmwareVersion: classified.firmwareVersion,
    buildId: classified.buildId,
    buildNumber: classified.buildNumber,
  };
}

function applyStatusEnvelope(prev, event, transport, host) {
  let rememberedCard = event.expectedCard || prev.expectedCard || null;
  if (prev.expectedCard?.exactWritesRequired && rememberedCard?.id === prev.expectedCard.id) {
    rememberedCard = { ...rememberedCard, exactWritesRequired: true };
  }
  const card = event.card || normalizeCardIdentity(event.readiness || {}, host);
  const readiness = event.readiness ?? null;
  if (rememberedCard?.exactWritesRequired && !supportsExactCardWrites(readiness)) {
    return clearedLiveEvidence(prev, {
      state: 'disconnected', reason: 'firmware-incompatible', transport, host,
      expectedCard: rememberedCard, card: null, discoveredCard: null, missedPings: 0,
    });
  }
  // F13: a same-id firmware difference is an updated card, not a stranger. This
  // accepts the live firmware, rewrites the remembered identity whole, and
  // re-classifies against it, so blank/safe-mode/boot/runtime verdicts below
  // are reached exactly as they would have been with a current note. A
  // different card id still classifies as `unexpected-card` and still stops.
  const classified = classifyPairedCardReadiness(readiness || {}, { expectedCard: rememberedCard });
  const expectedCard = relearnedExpectedCard(rememberedCard, classified);
  const exactFailure = readinessReason(classified);
  if (classified.state === 'identity-mismatch') {
    return clearedLiveEvidence(prev, {
      state: 'disconnected', reason: exactFailure, transport, host, card: null,
      expectedCard, discoveredCard: card?.id ? card : null, missedPings: 0,
    });
  }

  const incomingBootId = classified.bootId || '';
  const sameCard = classified.identityValid && classified.cardId === (prev.card?.id || prev.expectedCard?.id);
  // A discovery poll can finish after a replacement has already verified a
  // newer boot, including when both of the card’s addresses answer.
  if (sameCard && incomingBootId && incomingBootId === prev.retiredBootId) return prev;
  const completeEnvelope = classified.state !== 'checking' && Boolean(incomingBootId);
  if (!completeEnvelope) {
    return clearedLiveEvidence(prev, {
      state: 'revalidating', reason: 'checking-card', transport, host,
      card, expectedCard, missedPings: 0,
    });
  }

  // The card has not gone down yet for the restart Studio asked for (firmware
  // restarts within 5 s of a save). An answer from the boot that is about to
  // end proves nothing about the restart; keep waiting for the new one.
  if (prev.state === 'revalidating' && plannedRestartActive(prev, event)
    && prev.validatedBootId && incomingBootId === prev.validatedBootId) {
    return prev;
  }

  const bootChanged = Boolean(prev.validatedBootId && incomingBootId !== prev.validatedBootId);
  const needsStablePair = prev.requiresStableRevalidation
    || prev.state === 'reconnecting'
    || prev.state === 'reconnecting-bridge'
    || prev.state === 'revalidating'
    || bootChanged;
  if (needsStablePair) {
    if (!prev.candidateBootId) {
      return {
        ...clearedLiveEvidence(prev, {
          state: 'revalidating', reason: bootChanged ? 'card-restarted' : 'checking-card',
          transport, host, card, expectedCard, candidateBootId: incomingBootId, rivalBootId: '', missedPings: 0,
        }),
        // Starting a candidate inside an existing recovery generation must not
        // mint another generation or invalidate the operation twice.
        revalidationGeneration: prev.requiresStableRevalidation
          ? prev.revalidationGeneration
          : (prev.revalidationGeneration || 0) + 1,
        operationGeneration: prev.requiresStableRevalidation
          ? prev.operationGeneration
          : (prev.operationGeneration || 0) + 1,
      };
    }
    if (incomingBootId !== prev.candidateBootId) {
      // Responses can arrive out of order across a reboot. Neither the prior
      // boot nor an unrelated newer boot is evidence for the candidate already
      // under validation; ignore it without clearing/replacing that candidate.
      // One exception: a card that restarts twice in quick succession (a Bench
      // config write, then another) leaves the candidate naming a boot that
      // will never answer again. Two envelopes in a row from the same newer
      // boot are not a stray reply but the card's current life, so that boot
      // becomes the candidate and still has to pass its own matching pair.
      // Without this the link sat on "Card restarted — verifying" until the
      // revalidation deadline disconnected it.
      if (incomingBootId === prev.validatedBootId) return prev;
      if (prev.rivalBootId !== incomingBootId) return { ...prev, rivalBootId: incomingBootId };
      return { ...prev, candidateBootId: incomingBootId, rivalBootId: '' };
    }
  }

  const nextState = transport === 'bridge' ? 'connected-bridge' : 'connected-direct';
  const blank = typeof classified.blank === 'boolean' ? classified.blank : null;
  const acknowledgedAt = classified.connected || classified.state === 'blank'
    ? (event.acknowledgedAt || new Date().toISOString())
    : '';
  // A failed operation is a fact about the PAST. Once the card itself reports a
  // fully healthy runtime, that fact is no longer the current truth — and
  // leaving it set is a one-way door: `operation-confirmed` is the only event
  // that clears `activity`, and nothing in the app dispatches it. Setup's very
  // first blocker is `cardLink.activity === 'failed'`, so an owner whose card
  // is answering perfectly was held on "recover the last operation" with two
  // buttons, neither of which could clear it.
  //
  // Deliberately narrow: only `failed` is stale-able. `pending` and
  // `recovering` describe work that may still be in flight, and an incoming
  // status envelope says nothing about whether it finished.
  // Narrower than "the card is healthy now". Clearing on every routine
  // keepalive made a failed operation almost invisible — the card answers
  // every 5-20s, so the "needs attention" state the owner is meant to act on
  // would disappear before they looked. What the one-way door actually needed
  // was an escape, not amnesia: the failure clears when the link RE-ESTABLISHES
  // — a fresh verification after a drop, a restart, or a revalidation — which
  // is the moment the previous operation stops describing the present.
  const reconnecting = prev.state !== 'connected-direct' && prev.state !== 'connected-bridge';
  const staleFailure = prev.activity === 'failed' && classified.connected === true && reconnecting;
  const next = {
    ...prev,
    state: nextState,
    reason: nextState === 'revalidating' ? 'checking-card' : '',
    transport,
    host,
    missedPings: 0,
    card,
    expectedCard,
    discoveredCard: null,
    ...(staleFailure ? { activity: 'idle' } : {}),
    // Reaching a card clears the "keep knocking" flag. Left set, it would
    // outlive the bridge session and make a later DIRECT disconnect schedule a
    // bridge ping, which self-corrects but reports the wrong reason on the way.
    bridgeWindowMayRemain: false,
    directCardMayReturn: false,
    readiness,
    cardBlank: blank,
    validatedBootId: incomingBootId,
    retiredBootId: sameCard ? (bootChanged ? prev.validatedBootId : prev.retiredBootId) : '',
    candidateBootId: '',
    rivalBootId: '',
    requiresStableRevalidation: false,
    plannedRestartUntil: 0,
    acknowledgedAt,
    bridgeLifecycle: transport === 'bridge' ? (event.bridgeLifecycle ?? prev.bridgeLifecycle ?? null) : null,
  };
  if (
    prev.state === next.state
    && prev.reason === next.reason
    && prev.host === next.host
    && prev.card?.id === next.card?.id
    && prev.readiness === next.readiness
    && prev.cardBlank === next.cardBlank
    && prev.activity === next.activity
    && prev.missedPings === 0
  ) return prev;
  return next;
}

// Pure reducer. Returns the previous state object unchanged (same reference)
// when an event does not alter anything, so subscribers can bail out cheaply.
/** The longest a save's planned restart may keep the card quiet before Studio says so. */
export const CARD_PLANNED_RESTART_MAX_MS = 45000;

// Studio asked the card to restart (every accepted project save does). Until
// the deadline, silence is the restart Studio is waiting for, not a card that
// "stopped responding" (todo/plans/false-failures.md).
function checkHoldActive(prev, event) {
  return (Number(prev.checkHoldUntil) || 0) > (Number(event.at) || Date.now());
}

function plannedRestartActive(prev, event) {
  const until = Number(prev.plannedRestartUntil) || 0;
  const now = Number(event.at) || Date.now();
  return until > now;
}

export function reduceCardLink(prev = initialCardLinkState(), event = {}, {
  missLimit = CARD_LINK_PING_MISS_LIMIT,
} = {}) {
  if (isCardLinkUserDisconnected(prev)) {
    return event.type === 'user-reconnect' ? { ...prev, reason: 'never-connected' } : prev;
  }
  const host = event.host || prev.host;
  switch (event.type) {
    case 'user-disconnect':
      return clearedLiveEvidence(prev, {
        state: 'disconnected', reason: 'disconnected-by-user', transport: '',
        card: null, discoveredCard: null, bridgeLifecycle: null, bridgeWindowMayRemain: false,
        expectedCard: event.expectedCard || prev.expectedCard,
        missedPings: 0, disconnectGeneration: (prev.disconnectGeneration || 0) + 1,
      }, { clearValidatedBoot: true, requireStable: false });
    case 'card-restart-planned': {
      if (!prev.card?.id && !prev.expectedCard?.id) return prev;
      if (!['connected-direct', 'connected-bridge', 'revalidating', 'reconnecting', 'reconnecting-bridge'].includes(prev.state)) return prev;
      const now = Number(event.at) || Date.now();
      const waitMs = Math.min(CARD_PLANNED_RESTART_MAX_MS, Math.max(1000, Number(event.waitMs) || CARD_PLANNED_RESTART_MAX_MS));
      return {
        ...clearedLiveEvidence(prev, {
          state: 'revalidating', reason: 'card-restarting',
          transport: prev.transport, host: prev.host, missedPings: 0,
          card: prev.card || prev.expectedCard, expectedCard: prev.expectedCard || prev.card,
        }),
        plannedRestartUntil: now + waitMs,
      };
    }
    // A save is checking the card (up to ~20 s, F-C1). Missed keepalives in
    // that window are the same slowness the save is already waiting out; the
    // save itself says what happened if the card never answers.
    case 'card-check-hold': {
      const now = Number(event.at) || Date.now();
      return { ...prev, checkHoldUntil: now + Math.max(0, Number(event.holdMs) || 0) };
    }
    case 'card-check-release': {
      if (!prev.checkHoldUntil) return prev;
      return { ...prev, checkHoldUntil: 0 };
    }
    case 'card-restart-settled': {
      if (!prev.plannedRestartUntil) return prev;
      return { ...prev, plannedRestartUntil: 0 };
    }
    case 'connecting': {
      const via = event.via === 'direct' ? 'direct' : 'bridge';
      // A direct probe starting up never demotes an established link (either
      // transport) and never displaces an in-flight bridge connect — if it
      // did, the runtime dispatch's else branch would cancel the bridge's
      // no-answer timer and the state could sit in 'connecting' forever.
      if (via === 'direct' && (
        prev.state === 'connected-bridge' ||
        prev.state === 'reconnecting-bridge' ||
        prev.state === 'connected-direct' ||
        (prev.state === 'connecting' && prev.transport === 'bridge')
      )) return prev;
      if (prev.state === 'connecting' && prev.transport === via && prev.host === host) return prev;
      return {
        ...(host !== prev.host
          ? clearedLiveEvidence(prev, {}, {
            clearValidatedBoot: true,
            requireStable: Boolean(prev.validatedBootId || prev.requiresStableRevalidation),
          })
          : prev),
        state: 'connecting', reason: '', transport: via, host, missedPings: 0,
        ...(host !== prev.host ? {
          card: null,
          readiness: null,
          cardBlank: null,
          bridgeLifecycle: null,
          acknowledgedAt: '',
        } : {}),
      };
    }
    case 'bridge-ready': {
      const sameLifecycle = event.bridgeLifecycle === prev.bridgeLifecycle;
      if (
        sameLifecycle
        && (prev.state === 'connected-bridge' || prev.state === 'reconnecting-bridge')
        && prev.card?.id
        && prev.host === host
      ) return prev;
      if (prev.state === 'connecting' && prev.transport === 'bridge' && prev.host === host) return prev;
      return clearedLiveEvidence(prev, {
        state: 'connecting', reason: '', transport: 'bridge', host, missedPings: 0,
        card: null,
        bridgeLifecycle: event.bridgeLifecycle ?? null,
        ...(prev.handoffCorrelation ? {
          handoffCorrelation: prev.handoffCorrelation,
          handoffFlowId: prev.handoffFlowId,
          handoffEnvelopeCount: prev.handoffReloadRecovery
            ? prev.handoffEnvelopeCount
            : prev.handoffAckAttempted ? 2 : 0,
          handoffAckReady: false,
          handoffAckAttempted: prev.handoffAckAttempted,
          handoffAckInFlight: false,
          handoffAckSent: prev.handoffAckSent,
          handoffStationVerified: false,
          handoffReloadRecovery: prev.handoffReloadRecovery,
          handoffBridgeLifecycle: event.bridgeLifecycle ?? null,
        } : {}),
      }, { requireStable: Boolean(prev.validatedBootId || prev.requiresStableRevalidation) });
    }
    case 'wifi-handoff-retargeted': {
      const correlation = normalizeWifiHandoffCorrelation(event.correlation);
      const flowId = normalizeHandoffFlowId(event.flowId);
      if (!correlation || correlation.host !== host || !flowId) return prev;
      const sameAuthority = sameWifiHandoffCorrelation(correlation, prev.handoffCorrelation)
        && flowId === prev.handoffFlowId;
      return clearedLiveEvidence(prev, {
        state: 'revalidating', reason: 'wifi-network-switch', transport: 'bridge',
        host, card: null, expectedCard: {
          id: correlation.expectedCardId,
          firmwareVersion: correlation.expectedFirmwareVersion,
          buildId: correlation.expectedBuildId,
        },
        missedPings: 0,
        bridgeLifecycle: event.bridgeLifecycle ?? null,
        handoffCorrelation: correlation,
        handoffFlowId: flowId,
        handoffBridgeLifecycle: event.bridgeLifecycle ?? null,
        ...(sameAuthority ? {
          handoffEnvelopeCount: prev.handoffAckAttempted ? 2 : 0,
          handoffAckReady: false,
          handoffAckAttempted: prev.handoffAckAttempted,
          handoffAckInFlight: false,
          handoffAckSent: prev.handoffAckSent,
          handoffStationVerified: false,
        } : {}),
      }, { clearValidatedBoot: true });
    }
    case 'wifi-handoff-restored': {
      const correlation = normalizeWifiHandoffCorrelation(event.correlation);
      const flowId = normalizeHandoffFlowId(event.flowId);
      if (!correlation || correlation.host !== host || !flowId || typeof event.ackAttempted !== 'boolean') return prev;
      return clearedLiveEvidence(prev, {
        state: 'revalidating', reason: 'checking-card', transport: 'bridge',
        host, card: null, expectedCard: {
          id: correlation.expectedCardId,
          firmwareVersion: correlation.expectedFirmwareVersion,
          buildId: correlation.expectedBuildId,
        },
        missedPings: 0, bridgeLifecycle: event.bridgeLifecycle ?? null,
        handoffCorrelation: correlation, handoffFlowId: flowId,
        handoffBridgeLifecycle: event.bridgeLifecycle ?? null,
        handoffEnvelopeCount: 0, handoffAckReady: false,
        handoffAckAttempted: event.ackAttempted, handoffAckInFlight: false,
        handoffAckSent: false, handoffStationVerified: false,
        handoffReloadRecovery: event.ackAttempted,
      }, { clearValidatedBoot: true });
    }
    case 'wifi-handoff-status': {
      const correlation = normalizeWifiHandoffCorrelation(event.correlation);
      const flowId = normalizeHandoffFlowId(event.flowId);
      if (!correlation || !flowId || flowId !== prev.handoffFlowId
        || !sameWifiHandoffCorrelation(correlation, prev.handoffCorrelation)
        || host !== correlation.host) return prev;
      const lifecycle = event.bridgeLifecycle ?? null;
      if (prev.handoffBridgeLifecycle !== lifecycle) {
        if (prev.handoffEnvelopeCount > 0 || prev.handoffAckAttempted || prev.handoffAckSent) {
          return clearedLiveEvidence(prev, {
            state: 'revalidating', reason: 'checking-card', transport: 'bridge', host,
            expectedCard: prev.expectedCard, bridgeLifecycle: lifecycle,
            handoffCorrelation: correlation, handoffFlowId: flowId,
            handoffBridgeLifecycle: lifecycle,
            handoffEnvelopeCount: prev.handoffAckAttempted ? 2 : 0,
            handoffAckAttempted: prev.handoffAckAttempted,
            handoffAckInFlight: false,
            handoffAckSent: prev.handoffAckSent,
            handoffStationVerified: false,
          }, { clearValidatedBoot: true });
        }
      }
      const status = event.readiness;
      const finalAuthority = inspectFinalStationHandoff({ status, correlation });
      if ((prev.handoffAckAttempted || prev.handoffStationVerified) && finalAuthority) {
        const reloadEnvelopeCount = prev.handoffReloadRecovery
          ? Math.min(2, (prev.handoffEnvelopeCount || 0) + 1)
          : prev.handoffEnvelopeCount;
        if (prev.handoffReloadRecovery && reloadEnvelopeCount < 2) {
          return {
            ...prev,
            state: 'revalidating', reason: 'checking-card', transport: 'bridge', host,
            readiness: null, cardBlank: null, acknowledgedAt: '', activity: 'idle',
            bridgeLifecycle: lifecycle, handoffBridgeLifecycle: lifecycle,
            handoffEnvelopeCount: reloadEnvelopeCount,
            handoffAckReady: false, handoffAckInFlight: false,
            handoffStationVerified: false,
          };
        }
        const expectedCard = {
          id: correlation.expectedCardId,
          firmwareVersion: correlation.expectedFirmwareVersion,
          buildId: correlation.expectedBuildId,
        };
        const classified = classifyCardReadiness(status, { expectedCard });
        return {
          ...prev,
          state: 'connected-bridge', reason: '', transport: 'bridge', host,
          missedPings: 0,
          card: normalizeCardIdentity(status, host), expectedCard,
          discoveredCard: null, readiness: status,
          cardBlank: typeof classified.blank === 'boolean' ? classified.blank : null,
          validatedBootId: classified.bootId, candidateBootId: '', rivalBootId: '',
          requiresStableRevalidation: false,
          acknowledgedAt: event.acknowledgedAt || new Date().toISOString(),
          activity: 'idle', bridgeLifecycle: lifecycle,
          handoffEnvelopeCount: reloadEnvelopeCount,
          handoffAckReady: false, handoffAckAttempted: prev.handoffAckAttempted,
          handoffAckInFlight: false, handoffAckSent: true,
          handoffStationVerified: true,
          handoffReloadRecovery: false,
          handoffBridgeLifecycle: lifecycle,
        };
      }
      if (!matchingHandoffReadyStatus(status, correlation)) {
        return {
          ...prev, state: 'revalidating', reason: 'checking-card', readiness: null,
          cardBlank: null, acknowledgedAt: '', activity: 'idle',
          handoffEnvelopeCount: 0, handoffAckReady: false,
          handoffBridgeLifecycle: lifecycle, bridgeLifecycle: lifecycle,
        };
      }
      const handoffEnvelopeCount = Math.min(2, (prev.handoffEnvelopeCount || 0) + 1);
      return {
        ...prev, state: 'revalidating',
        reason: prev.handoffAckAttempted ? 'checking-card' : 'wifi-network-switch',
        transport: 'bridge', host, readiness: null, cardBlank: null,
        acknowledgedAt: '', activity: 'idle', bridgeLifecycle: lifecycle,
        handoffBridgeLifecycle: lifecycle, handoffEnvelopeCount,
        handoffAckReady: handoffEnvelopeCount >= 2
          && !prev.handoffAckAttempted
          && !prev.handoffAckSent,
      };
    }
    case 'wifi-handoff-ack-attempted': {
      if (!prev.handoffAckReady
        || prev.handoffAckAttempted
        || normalizeHandoffFlowId(event.flowId) !== prev.handoffFlowId
        || !sameWifiHandoffCorrelation(event.correlation, prev.handoffCorrelation)
        || host !== prev.host
        || (event.bridgeLifecycle ?? null) !== prev.handoffBridgeLifecycle) return prev;
      return {
        ...prev, state: 'revalidating', reason: 'checking-card',
        readiness: null, cardBlank: null, acknowledgedAt: '', activity: 'idle',
        handoffAckReady: false, handoffAckAttempted: true, handoffAckInFlight: true,
      };
    }
    case 'wifi-handoff-ack-sent': {
      if (!prev.handoffAckAttempted
        || !prev.handoffAckInFlight
        || normalizeHandoffFlowId(event.flowId) !== prev.handoffFlowId
        || !sameWifiHandoffCorrelation(event.correlation, prev.handoffCorrelation)
        || host !== prev.host
        || (event.bridgeLifecycle ?? null) !== prev.handoffBridgeLifecycle) return prev;
      return {
        ...prev, state: 'revalidating', reason: 'checking-card',
        readiness: null, cardBlank: null, acknowledgedAt: '', activity: 'idle',
        handoffAckReady: false, handoffAckInFlight: false, handoffAckSent: true,
      };
    }
    case 'wifi-handoff-ack-uncertain': {
      if (!prev.handoffAckAttempted
        || !prev.handoffAckInFlight
        || normalizeHandoffFlowId(event.flowId) !== prev.handoffFlowId
        || !sameWifiHandoffCorrelation(event.correlation, prev.handoffCorrelation)
        || host !== prev.host
        || (event.bridgeLifecycle ?? null) !== prev.handoffBridgeLifecycle) return prev;
      return {
        ...prev, state: 'revalidating', reason: 'checking-card',
        readiness: null, cardBlank: null, acknowledgedAt: '', activity: 'idle',
        handoffAckReady: false, handoffAckInFlight: false, handoffAckSent: false,
      };
    }
    case 'card-verified': {
      if (!event.card?.id) return clearedLiveEvidence(prev, { state: 'disconnected', reason: 'identity-missing', transport: '', missedPings: 0, card: null });
      // A verification for a DIFFERENT host than the one this link is bound to
      // is correctly ignored — it belongs to another card. Dropping it in
      // silence is what is not correct: nothing anywhere records that an event
      // arrived and vanished, and two separate investigations this week lost
      // real time to a fixture whose dispatch simply disappeared. Ignore it as
      // before, but say so once.
      if (prev.host && event.host && prev.host !== event.host) {
        if (typeof console !== 'undefined' && typeof console.debug === 'function') {
          console.debug(
            `[cardLink] ignored card-verified for ${event.host}: this link is bound to ${prev.host}`,
          );
        }
        return prev;
      }
      if (event.expectedCard?.id) {
        const comparison = compareCardIdentity(event.expectedCard, event.card);
        if (!comparison.ok) return clearedLiveEvidence(prev, { state: 'disconnected', reason: comparison.reason, transport: '', missedPings: 0, card: null });
      }
      const transport = event.via === 'direct' ? 'direct' : 'bridge';
      const repeatedBridgeVerification = transport === 'bridge'
        && event.bridgeLifecycle === prev.bridgeLifecycle
        && (prev.state === 'connected-bridge' || prev.state === 'reconnecting-bridge')
        && prev.host === host
        && prev.card?.id === event.card.id;
      const readiness = Object.hasOwn(event, 'readiness')
        ? (event.readiness ?? null)
        : (repeatedBridgeVerification ? (prev.readiness ?? null) : null);
      const cardBlank = Object.hasOwn(event, 'blank')
        ? (typeof event.blank === 'boolean' ? event.blank : null)
        : (repeatedBridgeVerification && typeof prev.cardBlank === 'boolean' ? prev.cardBlank : null);
      if (Object.hasOwn(event, 'readiness')) {
        return applyStatusEnvelope(prev, { ...event, readiness, blank: cardBlank }, transport, host);
      }
      return {
        ...prev,
        state: transport === 'direct' ? 'connected-direct' : 'connected-bridge',
        reason: '', transport, host, missedPings: 0,
        card: event.card,
        readiness,
        cardBlank,
        bridgeLifecycle: transport === 'bridge'
          ? (event.bridgeLifecycle ?? (repeatedBridgeVerification ? prev.bridgeLifecycle : null))
          : null,
        acknowledgedAt: event.acknowledgedAt || new Date().toISOString(),
      };
    }
    case 'bridge-blank': {
      // Late blank-state refinement for the bridge path: the card answered
      // /api/status after the green transition. Only touch an established bridge
      // link for the same card/host, and return the same reference when nothing
      // changes so subscribers do not re-render.
      if (prev.state !== 'connected-bridge' && prev.state !== 'reconnecting-bridge') return prev;
      if (prev.host !== host || prev.card?.id !== event.cardId) return prev;
      const readiness = event.readiness ?? null;
      if (!readiness) return prev;
      return applyStatusEnvelope(prev, {
        ...event, readiness, card: normalizeCardIdentity(readiness, host),
        expectedCard: prev.expectedCard || prev.card,
      }, 'bridge', host);
    }
    case 'bridge-ping-ok': {
      if (!prev.card?.id) return prev;
      if (event.readiness) return applyStatusEnvelope(prev, event, 'bridge', host);
      if (prev.state !== 'connected-bridge') return prev;
      if (prev.host === host && prev.missedPings === 0) return prev;
      // F26: a bare keepalive reply after a tolerated miss resets the count, so
      // only CONSECUTIVE misses ever reach the limit.
      if (prev.missedPings > 0) return { ...prev, missedPings: 0 };
      return prev;
    }
    case 'bridge-ping-missed': {
      // A missed keepalive only matters for an established bridge link.
      if (prev.state !== 'connected-bridge' && prev.state !== 'reconnecting-bridge' && !(prev.state === 'revalidating' && prev.transport === 'bridge')) return prev;
      const missedPings = prev.missedPings + 1;
      // F26: honour CARD_LINK_PING_MISS_LIMIT before leaving connected-bridge.
      // The bridge pop-up is a separate browsing context; when it is
      // backgrounded, Chrome throttles its timers well past
      // CARD_LINK_PING_TIMEOUT_MS even though the card itself answers fine.
      // A single missed ping records the miss without demoting or clearing
      // live evidence (readiness/card), so Card Home does not flash back to
      // "not installed". Only a second CONSECUTIVE miss (missLimit reached)
      // means the card actually stopped answering.
      // An explicit identity error carried by the bridge itself (for example a
      // correlated 'bridge-timeout' during a Wi-Fi handoff) is a verdict, not
      // a slow keepalive: it is never tolerated.
      const explicitIdentityError = Boolean(event.reason) && event.reason !== 'card-stopped-answering';
      if (prev.state === 'connected-bridge' && missedPings < missLimit && !explicitIdentityError) {
        return { ...prev, missedPings };
      }
      if (prev.state === 'connected-bridge' && checkHoldActive(prev, event) && !explicitIdentityError) {
        return { ...prev, missedPings };
      }
      if (prev.state === 'revalidating' && plannedRestartActive(prev, event) && !explicitIdentityError) {
        return prev.missedPings === missedPings ? prev : { ...prev, missedPings };
      }
      return clearedLiveEvidence(prev, {
        state: 'reconnecting-bridge', reason: 'card-stopped-answering',
        transport: 'bridge', host, missedPings,
        ...(prev.handoffCorrelation ? {
          handoffCorrelation: prev.handoffCorrelation,
          handoffFlowId: prev.handoffFlowId,
          handoffEnvelopeCount: prev.handoffEnvelopeCount,
          handoffAckReady: false,
          handoffAckAttempted: prev.handoffAckAttempted,
          handoffAckInFlight: false,
          handoffAckSent: prev.handoffAckSent,
          handoffBridgeLifecycle: prev.handoffBridgeLifecycle,
          handoffStationVerified: false,
        } : {}),
      });
    }
    case 'direct-ping-ok': {
      // A successful keepalive on direct connection.
      if (event.readiness) return applyStatusEnvelope(prev, event, 'direct', host);
      if (prev.state !== 'connected-direct') return prev;
      if (prev.host !== host || prev.missedPings === 0) return prev;
      return { ...prev, missedPings: 0 };
    }
    case 'direct-ping-missed': {
      // A missed keepalive on direct connection demotes to reconnecting.
      if (prev.state !== 'connected-direct' && prev.state !== 'reconnecting' && !(prev.state === 'revalidating' && prev.transport === 'direct')) return prev;
      const missedPings = prev.missedPings + 1;
      // Same rule as the bridge (F26): one miss is a slow card, not a gone
      // one. A real card goes quiet for 4–12 s while its Wi-Fi re-associates;
      // demoting on the first miss told the owner a healthy card had
      // "stopped responding". Only consecutive misses up to the limit count.
      if (prev.state === 'connected-direct' && (missedPings < missLimit || checkHoldActive(prev, event))) {
        return { ...prev, missedPings };
      }
      if (prev.state === 'revalidating' && plannedRestartActive(prev, event)) {
        return prev.missedPings === missedPings ? prev : { ...prev, missedPings };
      }
      return clearedLiveEvidence(prev, {
        state: 'reconnecting', reason: 'card-stopped-answering',
        transport: 'direct', host, missedPings,
      });
    }
    case 'operation-boundary-lost': {
      if (prev.state !== 'connected-bridge' && prev.state !== 'connected-direct') return prev;
      return clearedLiveEvidence(prev, {
        state: 'revalidating',
        reason: event.reason || 'card-stopped-answering',
        transport: prev.transport,
        host: prev.host,
        missedPings: 0,
      });
    }
    case 'bridge-lost': {
      // The card page window closed or never answered. Direct links are a
      // separate transport and are unaffected.
      if (prev.state === 'connected-direct') return prev;
      const reason = event.reason || 'card-page-closed';
      if (prev.state === 'disconnected' && prev.reason === reason && prev.host === host) return prev;
      return clearedLiveEvidence(prev, {
        state: 'disconnected', reason, transport: '', host, missedPings: 0, card: null,
        // 'no-answer' means the CARD went quiet; the page window may well still
        // be open, so it is worth knocking again. 'card-page-closed' and
        // 'popup-blocked' mean the window itself is gone, and reopening one
        // needs a user gesture — nothing to retry.
        bridgeWindowMayRemain: reason === 'no-answer',
        ...(prev.handoffCorrelation ? {
          handoffCorrelation: prev.handoffCorrelation,
          handoffFlowId: prev.handoffFlowId,
          handoffEnvelopeCount: prev.handoffAckAttempted ? 2 : 0,
          handoffAckReady: false,
          handoffAckAttempted: prev.handoffAckAttempted,
          handoffAckInFlight: false,
          handoffAckSent: prev.handoffAckSent,
          handoffBridgeLifecycle: prev.handoffBridgeLifecycle,
          handoffStationVerified: false,
        } : {}),
      });
    }
    case 'wifi-handoff-cancelled': {
      const flowId = normalizeHandoffFlowId(event.flowId);
      if (!flowId || flowId !== prev.handoffFlowId) return prev;
      return clearedLiveEvidence(prev, {
        state: 'disconnected', reason: 'never-connected', transport: '', card: null,
      });
    }
    case 'picker-identity-selected': {
      if (prev.handoffCorrelation || !event.expectedCard?.exactWritesRequired) return prev;
      return clearedLiveEvidence(prev, {
        state: 'connecting', reason: '', transport: 'direct', host,
        expectedCard: event.expectedCard, card: null, discoveredCard: null,
        directDiscoveryBootId: '', bridgeLifecycle: null, bridgeWindowMayRemain: false,
        missedPings: 0, plannedRestartUntil: 0, checkHoldUntil: 0,
      }, { requireStable: false, clearValidatedBoot: true });
    }
    case 'direct-status': {
      if (event.connected) {
        // The bridge keepalive is authoritative while a bridge is up.
        if (prev.state === 'connected-bridge' || prev.state === 'reconnecting-bridge') return prev;
        if (!event.card?.id) {
          return clearedLiveEvidence(prev, { state: 'disconnected', reason: 'identity-missing', transport: 'direct', host, missedPings: 0, card: null });
        }
        if (event.expectedCard?.id) {
          const comparison = compareCardIdentity(event.expectedCard, event.card);
          if (!comparison.ok) return clearedLiveEvidence(prev, {
            state: 'disconnected', reason: comparison.reason, transport: 'direct', host, missedPings: 0,
            discoveredCard: event.card,
            expectedCard: event.expectedCard,
            card: null,
            directDiscoveryRevision: (prev.directDiscoveryRevision || 0) + 1,
            directDiscoveryBootId: event.readiness?.bootId || '',
          });
        } else if (!event.allowAdopt) {
          // A card answered but this origin has no persisted pairing. NOT green —
          // the footer offers a one-tap pair instead of quietly adopting the
          // first card it sees (a wrong-card hazard on a shared network).
          return {
            ...prev,
            state: 'disconnected', reason: 'found-unpaired', transport: 'direct', host, missedPings: 0,
            discoveredCard: event.card,
            card: null,
            directDiscoveryRevision: (prev.directDiscoveryRevision || 0) + 1,
            directDiscoveryBootId: event.readiness?.bootId || '',
          };
        }
        return applyStatusEnvelope(prev, {
          ...event,
          expectedCard: event.expectedCard || event.card,
        }, 'direct', host);
      }
      // A failed direct probe never tears down a live (or connecting) bridge.
      if (prev.state === 'connected-bridge' || prev.state === 'reconnecting-bridge') return prev;
      if (prev.state === 'connecting' && prev.transport === 'bridge') return prev;
      const reason = event.reason || 'card-unreachable';
      // A probe that found no card while the card is restarting for a save
      // is the restart itself (sweep item S3, todo/plans/false-failures.md).
      if (prev.state === 'revalidating' && plannedRestartActive(prev, event)
        && ['card-unreachable', 'no-answer'].includes(reason)) return prev;
      if (prev.state === 'disconnected' && prev.reason === reason && prev.host === host) return prev;
      // 'no-answer' after an established direct link means the CARD went
      // quiet — a router hiccup, a reboot, a power blip. That is worth asking
      // again without a click. A probe that never reached a card, or any other
      // reason (wrong card, unreachable host from discovery), is not.
      const wasLiveDirect = prev.transport === 'direct'
        && (prev.state === 'reconnecting' || prev.state === 'revalidating');
      const knownCard = prev.expectedCard?.id ? prev.expectedCard : (prev.card?.id ? prev.card : null);
      const directCardMayReturn = reason === 'no-answer' && wasLiveDirect && Boolean(knownCard) && Boolean(host);
      return clearedLiveEvidence(prev, {
        state: 'disconnected', reason, transport: event.transport || 'direct', host, missedPings: 0, card: null,
        ...(directCardMayReturn ? { directCardMayReturn: true, expectedCard: knownCard } : {}),
        ...(event.discoveredCard ? { discoveredCard: event.discoveredCard } : {}),
      });
    }
    case 'bridge-discovered': {
      if (!event.card?.id) return prev;
      return clearedLiveEvidence(prev, {
        state: 'disconnected', reason: 'found-unpaired', transport: 'bridge', host,
        missedPings: 0, card: null, discoveredCard: event.card,
        bridgeLifecycle: event.bridgeLifecycle ?? prev.bridgeLifecycle ?? null,
      }, { requireStable: Boolean(prev.validatedBootId || prev.requiresStableRevalidation) });
    }
    case 'operation-started':
      return prev.activity === 'pending' ? prev : { ...prev, activity: 'pending' };
    case 'operation-recovering':
      return prev.activity === 'recovering' ? prev : { ...prev, activity: 'recovering' };
    case 'operation-failed':
      return prev.activity === 'failed' ? prev : { ...prev, activity: 'failed' };
    case 'operation-confirmed': {
      const acknowledgedAt = event.acknowledgedAt || new Date().toISOString();
      return { ...prev, activity: 'idle', acknowledgedAt };
    }
    default:
      return prev;
  }
}

export function isCardLinkConnected(state = {}) {
  return isFreshCardLinkConnected(state);
}

export { isCardTransportConnected };

// Plain, friendly copy for the footer — the audience is a visual artist.
export function cardLinkReasonText(reason = '') {
  switch (reason) {
    case 'disconnected-by-user': return 'Disconnected in Studio. Connect to use this card again.';
    case 'card-page-closed': return 'The card page was closed.';
    case 'card-stopped-answering': return 'The card stopped answering.';
    case 'bridge-missing': return 'The card page is not open.';
    case 'popup-blocked': return 'The browser blocked the card page window — allow popups and try again.';
    case 'no-answer': return 'Could not reach the card.';
    case 'card-unreachable': return 'No card found on this network.';
    case 'found-unpaired': return 'Lightweaver found — tap Connect to pair.';
    case 'identity-missing': return 'This card needs a firmware update before Studio can verify it.';
    case 'wrong-card': return 'This is a different Lightweaver card.';
    case 'wrong-firmware-version': return 'This card has a different firmware version.';
    case 'wrong-firmware-build': return 'This card has a different firmware build.';
    case 'firmware-too-old': return 'This card firmware needs an update.';
    case 'never-connected':
    default:
      return 'Not connected to a card.';
  }
}

export function cardLinkStatusText(state = {}) {
  switch (state.state) {
    case 'connected-bridge':
      if (state.cardBlank === true) return 'Blank — load a project';
      return isCardLinkConnected(state) ? 'Live via card page' : 'Checking card';
    case 'connected-direct':
      if (state.cardBlank === true) return 'Blank — load a project';
      return isCardLinkConnected(state) ? 'Live direct' : 'Checking card';
    case 'reconnecting': return 'Card stopped responding — reconnecting…';
    case 'reconnecting-bridge': return 'Card stopped responding — reconnecting…';
    case 'revalidating': return state.reason === 'card-restarted' ? 'Card restarted — verifying' : 'Checking card';
    case 'connecting': return 'Looking for the card…';
    default: return cardLinkReasonText(state.reason);
  }
}

export function readBridgeWasActive() {
  try {
    return browserWindow()?.localStorage?.getItem(CARD_LINK_BRIDGE_ACTIVE_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeBridgeWasActive(active) {
  try {
    if (active) browserWindow()?.localStorage?.setItem(CARD_LINK_BRIDGE_ACTIVE_KEY, '1');
    else browserWindow()?.localStorage?.removeItem(CARD_LINK_BRIDGE_ACTIVE_KEY);
  } catch {
    /* noop */
  }
}

// Runtime around the reducer: keepalive ping loop once a bridge is up, a
// connect timeout while a bridge is being established, and a subscription API.
// Everything time- or transport-shaped is injectable so Node tests can drive it.
export function createCardLink({
  sendRequest = (type, payload = {}, options = {}) => sendCardBridgeRequest(type, payload, options),
  fetchImpl = typeof globalThis !== 'undefined' ? globalThis.fetch : null,
  pingIntervalMs = CARD_LINK_PING_INTERVAL_MS,
  directPingIntervalMs = CARD_LINK_DIRECT_PING_INTERVAL_MS,
  pingTimeoutMs = CARD_LINK_PING_TIMEOUT_MS,
  connectTimeoutMs = CARD_LINK_CONNECT_TIMEOUT_MS,
  missLimit = CARD_LINK_PING_MISS_LIMIT,
  host = '',
  visibilityTarget = typeof globalThis !== 'undefined' ? globalThis.document : null,
} = {}) {
  let state = initialCardLinkState(host);
  const listeners = new Set();
  let pingTimer = null;
  let directPingTimer = null;
  let connectTimer = null;
  let pinging = false;
  let directPinging = false;
  let destroyed = false;

  // Keepalive is suspended while the page is hidden. Browsers clamp timers in
  // background tabs, so a backgrounded Studio would fire its ping and its
  // timeout in the same wake-up burst and score a miss against a card that
  // never stopped answering. That mattered most in the one place it must not:
  // card setup asks the user to leave the browser to switch WiFi networks, so
  // the act of following the instructions dropped the connection.
  const isHidden = () => visibilityTarget?.hidden === true;
  // Bumped on every visibility change. A ping that spans one is discarded
  // rather than counted: its timing proves nothing about the card.
  let visibilityEpoch = 0;

  function emit() {
    for (const listener of [...listeners]) {
      try {
        listener(state);
      } catch {
        /* one bad listener never breaks the link */
      }
    }
  }

  function stopKeepalive() {
    if (pingTimer) clearTimeout(pingTimer);
    pingTimer = null;
  }

  function stopDirectKeepalive() {
    if (directPingTimer) clearTimeout(directPingTimer);
    directPingTimer = null;
  }

  function clearConnectTimer() {
    if (connectTimer) clearTimeout(connectTimer);
    connectTimer = null;
  }

  // Revalidation polls faster than the keepalive so its two envelopes both land
  // inside the deadline that now bounds it. Hardcoding 500 here meant that with
  // any shorter connect timeout the deadline fired BEFORE the second envelope,
  // which turned revalidation into an endless disconnect/retry cycle.
  const revalidatePingMs = Math.min(500, pingIntervalMs);

  function schedulePing(delayMs = pingIntervalMs) {
    stopKeepalive();
    if (destroyed) return;
    pingTimer = setTimeout(() => {
      pingTimer = null;
      void runPing();
    }, delayMs);
  }

  function scheduleDirectPing(delayMs = directPingIntervalMs) {
    stopDirectKeepalive();
    if (destroyed) return;
    directPingTimer = setTimeout(() => {
      directPingTimer = null;
      void runDirectPing();
    }, delayMs);
  }

  // Every state in which knocking on the bridge window is worthwhile —
  // including the one after we have given up on the card but not on the window.
  const bridgePingable = (candidate = state) => (
    candidate.state === 'connected-bridge'
    || candidate.state === 'reconnecting-bridge'
    || (candidate.state === 'revalidating' && candidate.transport === 'bridge')
    || (candidate.state === 'disconnected' && Boolean(candidate.bridgeWindowMayRemain))
  );

  async function runPing() {
    if (destroyed || pinging || state.handoffCorrelation || !bridgePingable()) return;
    if (isHidden()) {
      schedulePing();
      return;
    }
    const pingHost = state.host;
    const epoch = visibilityEpoch;
    pinging = true;
    const askOnce = () => sendRequest('status', { cache: 'no-store', nonce: Date.now() }, {
      host: pingHost,
      timeoutMs: pingTimeoutMs,
      retryOnTimeout: false,
    });
    try {
      let readiness;
      try {
        readiness = await askOnce();
      } catch (firstError) {
        // A keepalive asks 720 times an hour over WiFi, and one lost packet or
        // one reply slower than the timeout is not evidence that the card went
        // away — but it used to end the connection and discard the readiness
        // envelope with it, which is what made Studio disconnect and reconnect
        // while sitting still.
        //
        // So a MISS now means "asked twice, answered neither time". The state
        // machine is untouched: a miss is still acted on the instant it is
        // reported, so "connected" never claims more than was actually proven.
        // The cost of the second ask is bounded by the same timeout, so a card
        // that has genuinely gone is reported one timeout later than before.
        //
        // Two failures are NOT retried: a closed card page (bridge-missing /
        // bridge-post-failed) is a fact, not a slow answer, and a probe that
        // spanned a visibility change is already discarded below because the
        // browser may simply have frozen our timers.
        if (firstError?.reason === 'bridge-missing' || firstError?.reason === 'bridge-post-failed') throw firstError;
        if (epoch !== visibilityEpoch || state.host !== pingHost || !bridgePingable()) throw firstError;
        readiness = await askOnce();
      }
      if (epoch === visibilityEpoch && state.host === pingHost && bridgePingable()) {
        dispatch({
          // Answering again after we had given up is a fresh verification, not
          // a keepalive tick — 'bridge-ping-ok' is a no-op from disconnected.
          type: state.state === 'disconnected' ? 'card-verified' : 'bridge-ping-ok',
          ...(state.state === 'disconnected' ? { via: 'bridge' } : {}),
          host: pingHost, readiness,
          card: normalizeCardIdentity(readiness || {}, pingHost),
          expectedCard: state.expectedCard || state.card,
          bridgeLifecycle: state.bridgeLifecycle,
        });
      }
    } catch (error) {
      // A ping that spanned a visibility change carries no information about
      // the card — the browser may simply have frozen our timers while the
      // page was hidden. Reschedule instead of demoting the link.
      const spannedVisibilityChange = epoch !== visibilityEpoch;
      if (!spannedVisibilityChange && state.host === pingHost && bridgePingable()) {
        if (error?.reason === 'bridge-missing' || error?.reason === 'bridge-post-failed') {
          dispatch({ type: 'bridge-lost', reason: 'card-page-closed', host: pingHost });
        } else {
          dispatch({ type: 'bridge-ping-missed', reason: 'card-stopped-answering', host: pingHost });
        }
      }
    } finally {
      pinging = false;
    }
    if (!state.handoffCorrelation && bridgePingable()) {
      schedulePing(state.state === 'revalidating' ? revalidatePingMs : pingIntervalMs);
    }
  }

  // Every state in which asking the card directly is worthwhile — including
  // the one after the reconnect window closed on a card Studio still knows.
  const directPingable = (candidate = state) => candidate.state === 'connected-direct'
    || candidate.state === 'reconnecting'
    || (candidate.state === 'revalidating' && candidate.transport === 'direct')
    || directCardWorthAsking(candidate);
  // A card that is being looked for is asked at the bridge keepalive cadence,
  // not the slow one a healthy direct link idles at. At the idle cadence the
  // next ask landed AFTER the reconnect window had already closed, so
  // "reconnecting…" never actually asked again.
  const directPingDelay = (candidate = state) => {
    if (candidate.state === 'revalidating') return 0;
    // After a tolerated miss, ask again soon: the second answer decides.
    if (candidate.state === 'connected-direct' && candidate.missedPings > 0) return Math.min(1000, directPingIntervalMs);
    if (candidate.state === 'reconnecting' || directCardWorthAsking(candidate)) return Math.min(pingIntervalMs, directPingIntervalMs);
    return directPingIntervalMs;
  };

  async function runDirectPing() {
    if (destroyed || directPinging || !directPingable()) return;
    if (isHidden()) {
      scheduleDirectPing();
      return;
    }
    const pingHost = state.host;
    const epoch = visibilityEpoch;
    const generation = state.operationGeneration;
    const isCurrent = () => epoch === visibilityEpoch && state.host === pingHost
      && state.operationGeneration === generation && directPingable();
    directPinging = true;
    const askDirectOnce = async () => {
      const fetcher = fetchImpl || (typeof globalThis !== 'undefined' ? globalThis.fetch : null);
      if (typeof fetcher !== 'function') throw new Error('fetch unavailable');
      const response = await Promise.race([
        fetcher(`${cardHostToUrl(pingHost)}/api/status`, { cache: 'no-store' }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), pingTimeoutMs)),
      ]);
      if (!response?.ok) throw new Error('not ok');
      const body = await response.json().catch(() => null);
      if (!body) throw new Error('invalid status');
      return body;
    };
    try {
      let readiness;
      try {
        readiness = await askDirectOnce();
      } catch (firstError) {
        // Same rule as the bridge: a miss means asked twice, answered neither
        // time. See the comment there.
        if (!isCurrent()) throw firstError;
        readiness = await askDirectOnce();
      }
      if (isCurrent()) {
        dispatch({
          type: 'direct-ping-ok', host: pingHost, readiness,
          card: normalizeCardIdentity(readiness, pingHost),
          expectedCard: state.expectedCard || state.card,
        });
      }
    } catch {
      // As with the bridge ping: a probe that spanned a visibility change is
      // not evidence the card went away.
      if (isCurrent()) {
        dispatch({ type: 'direct-ping-missed', host: pingHost });
      }
    } finally {
      directPinging = false;
    }
    if (directPingable()) scheduleDirectPing(directPingDelay());
  }

  function dispatch(event) {
    const next = reduceCardLink(state, event, { missLimit });
    if (next === state) return state;
    const prev = state;
    state = next;
    if (event.type === 'user-disconnect') visibilityEpoch += 1;
    // Every state change in the link passes through here, so this is the one
    // place a record of them can be complete. Best-effort by construction and
    // it never throws — see cardLinkJournal.js.
    recordCardLinkTransition(prev, next);
    if (state.state === 'connected-bridge') {
      clearConnectTimer();
      if (prev.state !== 'connected-bridge') writeBridgeWasActive(true);
      if (!pinging && (prev.state === 'revalidating' || !pingTimer)) schedulePing();
      stopDirectKeepalive();
    } else if (state.state === 'reconnecting-bridge') {
      if (prev.state !== 'reconnecting-bridge') {
        clearConnectTimer();
        if (connectTimeoutMs > 0) {
          connectTimer = setTimeout(() => {
            connectTimer = null;
            dispatch({ type: 'bridge-lost', reason: 'no-answer' });
          }, connectTimeoutMs);
        }
      }
      if (!pingTimer && !pinging) schedulePing();
      stopDirectKeepalive();
    } else if (state.state === 'revalidating') {
      clearConnectTimer();
      // Revalidation used to be the one state with no way out. A card that
      // answers /api/status while still booting — no bootId, or commandReady
      // still null — classifies as 'checking' forever, and this branch cleared
      // the connect timer without ever re-arming it. The owner sat on
      // "Checking card" while Studio polled twice a second, with no failure
      // state and nothing to press.
      //
      // A Wi-Fi handoff is the one legitimate long revalidation (the card is
      // deliberately moving networks and has its own minutes-long deadline),
      // so it keeps its exemption.
      //
      // Everything else is bounded — but NOT by the first-connection budget.
      // A card being revalidated has already answered once; usually it is
      // restarting because Studio just told it to (a config write, a wiring
      // activation), and a reboot plus two clean envelopes is comfortably
      // longer than the time allowed to find a card that has never replied.
      // Using the same 15s here disconnected Studio in the middle of the
      // deliberate reboot that a wiring activation performs.
      if (!state.handoffCorrelation && connectTimeoutMs > 0) {
        connectTimer = setTimeout(() => {
          connectTimer = null;
          dispatch(state.transport === 'bridge'
            ? { type: 'bridge-lost', reason: 'no-answer' }
            : { type: 'direct-status', connected: false, host: state.host, reason: 'no-answer' });
        }, connectTimeoutMs * REVALIDATE_TIMEOUT_MULTIPLIER);
      }
      if (state.transport === 'bridge') {
        stopDirectKeepalive();
        if (state.handoffCorrelation) stopKeepalive();
        else if (!pinging && (prev.state !== 'revalidating' || !pingTimer)) schedulePing(revalidatePingMs);
      } else {
        stopKeepalive();
        // A floor, not zero. scheduleDirectPing(0) is a hot loop bounded only
        // by network round-trip — on a phone that is a battery drain and a
        // request storm aimed at an ESP32 that is already struggling.
        if (!directPinging && (prev.state !== 'revalidating' || !directPingTimer)) {
          scheduleDirectPing(Math.min(500, directPingIntervalMs));
        }
      }
    } else if (state.state === 'connected-direct') {
      clearConnectTimer();
      stopKeepalive();
      if (!directPinging && (prev.state === 'revalidating' || !directPingTimer)) scheduleDirectPing();
    } else if (state.state === 'reconnecting' && state.transport === 'direct') {
      stopKeepalive();
      // Armed once, on entry, as the bridge does. Re-arming on every miss let
      // each unanswered ask push the deadline back, so the window never closed.
      if (prev.state !== 'reconnecting') {
        clearConnectTimer();
        if (connectTimeoutMs > 0) {
          connectTimer = setTimeout(() => {
            connectTimer = null;
            dispatch({ type: 'direct-status', connected: false, host: state.host, reason: 'no-answer' });
          }, connectTimeoutMs);
        }
        // The pending ask was scheduled at the idle cadence; bring it forward.
        if (!directPinging) scheduleDirectPing(directPingDelay());
      } else if (!directPingTimer && !directPinging) scheduleDirectPing(directPingDelay());
    } else if (state.state === 'connecting' && state.transport === 'bridge') {
      stopKeepalive();
      stopDirectKeepalive();
      clearConnectTimer();
      if (connectTimeoutMs > 0) {
        connectTimer = setTimeout(() => {
          connectTimer = null;
          dispatch({ type: 'bridge-lost', reason: 'no-answer' });
        }, connectTimeoutMs);
      }
    } else if (directCardWorthAsking(state)) {
      // NOT terminal, for the same reason the bridge case below is not. The
      // local Studio has useCardStatus polling to find the card again; the
      // public https Studio does not run it, so giving up here left a card
      // that was back and answering on "Not connected" until someone clicked.
      // Only the exact card Studio already knew is asked, at the address it
      // had: a different card answering there is refused by the reducer, which
      // also ends this loop.
      stopKeepalive();
      clearConnectTimer();
      if (!directPingTimer && !directPinging) scheduleDirectPing(directPingDelay());
    } else if (state.state === 'disconnected' && state.bridgeWindowMayRemain) {
      // NOT terminal any more. The card page window may still be open — the
      // card simply went quiet (a router hiccup, a reboot, a moment of
      // congestion). Giving up on an open window meant a 30-second outage
      // killed Studio until the owner noticed and tapped Connect, which is
      // exactly what a phone in a room does all evening.
      //
      // Reopening a closed window genuinely is impossible without a gesture,
      // and that case is already reported as 'card-page-closed'. So keep
      // knocking on a window that still exists: a reply reconnects on its own,
      // and a window that has really gone answers 'bridge-missing', which
      // demotes to card-page-closed and stops this loop for good.
      stopDirectKeepalive();
      clearConnectTimer();
      // At the ordinary keepalive cadence — deliberately not a new constant.
      // The retry IS a keepalive on a window that is still there, and tying it
      // to the same interval keeps the two in proportion however they are
      // configured.
      if (!pingTimer && !pinging) schedulePing();
    } else {
      stopKeepalive();
      stopDirectKeepalive();
      clearConnectTimer();
    }
    emit();
    return state;
  }

  // Coming back to the tab is the moment to re-establish the truth, rather
  // than acting on misses accumulated while nothing was allowed to run.
  function handleVisibilityChange() {
    visibilityEpoch += 1;
    if (destroyed || isHidden()) return;
    if (!pinging) schedulePing(0);
    if (!directPinging) scheduleDirectPing(0);
  }
  visibilityTarget?.addEventListener?.('visibilitychange', handleVisibilityChange);

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispatch,
    destroy() {
      destroyed = true;
      stopKeepalive();
      stopDirectKeepalive();
      clearConnectTimer();
      visibilityTarget?.removeEventListener?.('visibilitychange', handleVisibilityChange);
      listeners.clear();
    },
  };
}

// ── shared browser instance ────────────────────────────────────────────────
let sharedLink = null;
const sharedHandoffAdvances = new Map();
const sharedHandoffRetryTimers = new Map();

function handoffWorkKey(correlation, lifecycle, flowId) {
  return [
    flowId,
    correlation.host,
    correlation.expectedCardId,
    correlation.expectedBootId,
    correlation.handoffGeneration,
    lifecycle,
  ].join('|');
}

function currentBridgeStillOwnsHandoff(correlation, lifecycle, flowId) {
  const bridge = getCardBridgeState();
  return bridge.open
    && bridge.verified
    && bridge.lifecycle === lifecycle
    && bridge.handoffFlowId === flowId
    && sameWifiHandoffCorrelation(bridge.handoffCorrelation, correlation);
}

function clearSharedHandoffRetry(key) {
  const timer = sharedHandoffRetryTimers.get(key);
  if (timer != null) clearTimeout(timer);
  sharedHandoffRetryTimers.delete(key);
}

function scheduleSharedHandoffRetry(correlation, lifecycle, flowId) {
  const key = handoffWorkKey(correlation, lifecycle, flowId);
  clearSharedHandoffRetry(key);
  const timer = setTimeout(() => {
    sharedHandoffRetryTimers.delete(key);
    if (currentBridgeStillOwnsHandoff(correlation, lifecycle, flowId)) {
      void advanceSharedWifiHandoff(correlation, lifecycle, flowId);
    }
  }, 1000);
  sharedHandoffRetryTimers.set(key, timer);
}

export async function resumeCardWifiHandoff({
  link,
  correlation: rawCorrelation,
  flowId: rawFlowId,
  bridgeLifecycle,
  sendRequest,
  isCurrent = () => true,
  wait = delayMs => new Promise(resolve => setTimeout(resolve, delayMs)),
  pollIntervalMs = 500,
} = {}) {
  const correlation = normalizeWifiHandoffCorrelation(rawCorrelation);
  const flowId = normalizeHandoffFlowId(rawFlowId);
  if (!link?.getState || !link?.dispatch || !correlation || !flowId
    || typeof sendRequest !== 'function' || typeof wait !== 'function') {
    throw new Error('A correlated card link and bridge request transport are required.');
  }
  if (isCardLinkConnected(link.getState())
    && sameWifiHandoffCorrelation(link.getState().handoffCorrelation, correlation)
    && link.getState().handoffFlowId === flowId) return link.getState();
  const host = correlation.host;
  const assertCurrent = () => {
    if (!isCurrent()) {
      const error = new Error('The card bridge changed during WiFi handoff.');
      error.reason = 'stale-host';
      throw error;
    }
  };
  let readCount = 0;
  const readStatus = async () => {
    if (readCount > 0) await wait(Math.max(250, pollIntervalMs));
    readCount += 1;
    assertCurrent();
    const readiness = await sendRequest('status', { cache: 'no-store', nonce: Date.now() }, {
      host, timeoutMs: CARD_LINK_PING_TIMEOUT_MS, retryOnTimeout: false,
    });
    assertCurrent();
    link.dispatch({
      type: 'wifi-handoff-status', host, correlation,
      flowId, bridgeLifecycle, readiness,
    });
    return readiness;
  };

  while ((link.getState().handoffEnvelopeCount || 0) < 2) {
    await readStatus();
    const current = link.getState();
    if (!sameWifiHandoffCorrelation(current.handoffCorrelation, correlation)
      || current.handoffFlowId !== flowId
      || current.handoffBridgeLifecycle !== bridgeLifecycle) return current;
    if (!current.handoffAckReady && (current.handoffEnvelopeCount || 0) === 0) return current;
  }

  const beforeAck = link.getState();
  if (beforeAck.handoffStationVerified) return beforeAck;
  if (!beforeAck.handoffAckAttempted) {
    if (!beforeAck.handoffAckReady) return beforeAck;
    // Latch before the privileged write. A timeout is ambiguous: the card may
    // have applied the acknowledgement even though its response was lost, so
    // automatic recovery may only poll final status, never send it again.
    link.dispatch({
      type: 'wifi-handoff-ack-attempted', host, correlation,
      flowId, bridgeLifecycle,
    });
    const attempted = link.getState();
    if (!attempted.handoffAckInFlight) return attempted;
    markWifiHandoffAckAttempted({ flowId, correlation });
    try {
      await sendRequest('wifi-handoff-ack', {}, {
        host, timeoutMs: CARD_LINK_PING_TIMEOUT_MS, retryOnTimeout: false,
      });
      assertCurrent();
      link.dispatch({
        type: 'wifi-handoff-ack-sent', host, correlation,
        flowId, bridgeLifecycle,
      });
    } catch {
      assertCurrent();
      link.dispatch({
        type: 'wifi-handoff-ack-uncertain', host, correlation,
        flowId, bridgeLifecycle,
      });
    }
  }

  await wait(Math.max(250, pollIntervalMs));
  readCount = 0;
  await readStatus();
  return link.getState();
}

async function advanceSharedWifiHandoff(correlation, lifecycle, flowId) {
  const key = handoffWorkKey(correlation, lifecycle, flowId);
  if (sharedHandoffAdvances.has(key)) return sharedHandoffAdvances.get(key);
  const run = resumeCardWifiHandoff({
    link: getSharedCardLink(), correlation, flowId, bridgeLifecycle: lifecycle,
    sendRequest: sendCardBridgeRequest,
    isCurrent: () => currentBridgeStillOwnsHandoff(correlation, lifecycle, flowId),
  }).then(async state => {
    if (!state.handoffStationVerified) {
      scheduleSharedHandoffRetry(correlation, lifecycle, flowId);
      return;
    }
    clearSharedHandoffRetry(key);
    rememberCardHost(correlation.host);
    writeStoredCardHost(correlation.host);
  }).catch((error) => {
    const link = getSharedCardLink();
    if (currentBridgeStillOwnsHandoff(correlation, lifecycle, flowId)) {
      link.dispatch({
        type: 'bridge-ping-missed', host: correlation.host,
        reason: error?.reason || 'card-stopped-answering',
      });
      scheduleSharedHandoffRetry(correlation, lifecycle, flowId);
    } else {
      const current = getCardBridgeState();
      if (current.handoffCorrelation && current.handoffFlowId) {
        void advanceSharedWifiHandoff(
          current.handoffCorrelation,
          current.lifecycle,
          current.handoffFlowId,
        );
      }
    }
  }).finally(() => {
    if (sharedHandoffAdvances.get(key) === run) sharedHandoffAdvances.delete(key);
  });
  sharedHandoffAdvances.set(key, run);
  return run;
}

// Deterministic post-config boundary for Production. The first fresh status is
// consumed by cardBridge before this call; this awaits cardLink's own follow-up
// status instead of depending on an event-handler race or background keepalive.
// Every authority component is rechecked before and after the awaited read.
export async function revalidateSharedCommissionedCard({
  expectedCardId = '', host = '', flowId = '', bridgeLifecycle = null,
} = {}) {
  const link = getSharedCardLink();
  const before = link.getState();
  const correlation = normalizeWifiHandoffCorrelation(before.handoffCorrelation);
  const normalizedFlowId = normalizeHandoffFlowId(flowId);
  const normalizedHost = normalizeCardHost(host);
  const expectedId = String(expectedCardId || '').trim().toLowerCase();
  const bridge = getCardBridgeState();
  const exactBoundary = correlation
    && expectedId
    && correlation.expectedCardId === expectedId
    && correlation.host === normalizedHost
    && before.host === normalizedHost
    && before.handoffFlowId === normalizedFlowId
    && before.handoffBridgeLifecycle === bridgeLifecycle
    && before.bridgeLifecycle === bridgeLifecycle
    && bridge.lifecycle === bridgeLifecycle
    && bridge.handoffFlowId === normalizedFlowId
    && sameWifiHandoffCorrelation(bridge.handoffCorrelation, correlation);
  if (!exactBoundary || !currentBridgeStillOwnsHandoff(correlation, bridgeLifecycle, normalizedFlowId)) {
    throw new Error('The exact commissioned card page changed before runtime revalidation.');
  }

  const readiness = await sendCardBridgeRequest('status', { cache: 'no-store', nonce: Date.now() }, {
    host: normalizedHost,
    timeoutMs: CARD_LINK_PING_TIMEOUT_MS,
    retryOnTimeout: false,
  });
  if (!currentBridgeStillOwnsHandoff(correlation, bridgeLifecycle, normalizedFlowId)) {
    throw new Error('The exact commissioned card page changed during runtime revalidation.');
  }
  link.dispatch({
    type: 'wifi-handoff-status', host: normalizedHost, correlation,
    flowId: normalizedFlowId, bridgeLifecycle, readiness,
  });
  const final = link.getState();
  const finalReadiness = final.readiness || {};
  const finalCardId = String(final.card?.id || final.card?.cardId || '').trim().toLowerCase();
  const exactRuntime = final.state === 'connected-bridge'
    && final.transport === 'bridge'
    && finalCardId === expectedId
    && final.host === normalizedHost
    && final.bridgeLifecycle === bridgeLifecycle
    && final.handoffFlowId === normalizedFlowId
    && sameWifiHandoffCorrelation(final.handoffCorrelation, correlation)
    && final.cardBlank === false
    && finalReadiness.app === 'Lightweaver'
    && String(finalReadiness.cardId || finalReadiness.id || '').trim().toLowerCase() === expectedId
    && finalReadiness.commandReady === true
    && finalReadiness.outputReady === true
    && finalReadiness.knownGoodProject === true
    && finalReadiness.runtimePhase === 'ready';
  if (!exactRuntime) throw new Error('The commissioned card did not establish fresh runtime command authority.');
  return final;
}

export function cancelCardWifiHandoff(rawFlowId = '') {
  const flowId = normalizeHandoffFlowId(rawFlowId);
  if (!flowId) return false;
  suspendCardWifiHandoff(flowId);
  clearWifiHandoffRecovery(flowId);
  getSharedCardLink().dispatch({ type: 'wifi-handoff-cancelled', flowId });
  return true;
}

export function suspendCardWifiHandoff(rawFlowId = '') {
  const flowId = normalizeHandoffFlowId(rawFlowId);
  if (!flowId) return false;
  for (const [key, timer] of sharedHandoffRetryTimers) {
    if (!key.startsWith(`${flowId}|`)) continue;
    clearTimeout(timer);
    sharedHandoffRetryTimers.delete(key);
  }
  return true;
}

export function restoreCardWifiHandoff(rawFlowId = '') {
  const flowId = normalizeHandoffFlowId(rawFlowId);
  if (!flowId) return { ok: false, reason: 'invalid-flow' };
  const restored = restoreCardBridgeHandoff(flowId);
  if (!restored.ok) return restored;
  if (restored.state === 'already-restored') return restored;
  getSharedCardLink().dispatch({
    type: 'wifi-handoff-restored', host: restored.correlation.host,
    correlation: restored.correlation, flowId,
    bridgeLifecycle: restored.lifecycle,
    ackAttempted: restored.ackAttempted,
  });
  return restored;
}

// The bridge is the ONLY live transport on HTTPS (led.mandalacodes.com), where
// the browser blocks direct HTTP to the card. Its verify/keepalive carries card
// identity but not the /api/status fields that reveal a factory-default card, so
// a paired card sitting on defaults would read plain green. Read status over the
// bridge (firmware maps bridge type 'status' -> GET /api/status) to recover the
// complete readiness envelope. A status read failure must never tear down a
// verified bridge or invent configured/ready evidence.
async function fetchBridgeCardReadiness(host) {
  try {
    return await sendCardBridgeRequest('status', {}, { host, timeoutMs: CARD_LINK_PING_TIMEOUT_MS });
  } catch {
    return null;
  }
}

function classifiedCardBlank(readiness, expectedCardId = '') {
  if (!readiness) return null;
  return classifyCardReadiness(readiness, { expectedCardId }).blank;
}

function refreshBridgeCardBlank(host, cardId) {
  return fetchBridgeCardReadiness(host).then(readiness => {
    getSharedCardLink().dispatch({
      type: 'bridge-blank',
      host,
      cardId,
      blank: classifiedCardBlank(readiness, cardId),
      readiness,
    });
  }).catch(() => {
    /* a status probe failure leaves the verified bridge and its cardBlank as-is */
  });
}

// Direct-transport blank read used only at explicit adopt/pair time. The passive
// poll already computes blank from the status it fetched; adopt re-reads it so
// the just-paired card lands with the correct cardBlank on its first render
// instead of flashing green for one poll interval before demoting.
async function probeDirectCardReadiness(host, fetchImpl) {
  try {
    const fetcher = fetchImpl || globalThis.fetch;
    if (typeof fetcher !== 'function') return null;
    const response = await fetcher(`${cardHostToUrl(host)}/api/status`);
    if (!response?.ok) return null;
    return response.json().catch(() => null);
  } catch {
    return null;
  }
}

export function getSharedCardLink() {
  if (sharedLink) return sharedLink;
  sharedLink = createCardLink({ host: browserWindow() ? readStoredCardHost() : '' });
  const win = browserWindow();
  try {
    if (win?.sessionStorage?.getItem(CARD_LINK_USER_DISCONNECTED_KEY) === '1') {
      sharedLink.dispatch({ type: 'user-disconnect', expectedCard: readPersistedCardIdentity() });
    }
  } catch { /* A browser can block storage. The in-memory hold still applies. */ }
  win?.addEventListener?.(CARD_BRIDGE_CHANGED_EVENT, (event) => {
    if (isCardLinkUserDisconnected(sharedLink.getState())) return;
    const detail = event?.detail || {};
    const paired = readPersistedCardIdentity();
    if (paired?.id && cardRequiresExactWrites(paired.id)) return;
    if (detail.handoffCorrelation) {
      const current = sharedLink.getState();
      if (!sameWifiHandoffCorrelation(current.handoffCorrelation, detail.handoffCorrelation)) {
        sharedLink.dispatch({
          type: 'wifi-handoff-retargeted', host: detail.handoffCorrelation.host,
          correlation: detail.handoffCorrelation, flowId: detail.handoffFlowId,
          bridgeLifecycle: detail.lifecycle,
        });
      } else if (current.handoffFlowId !== detail.handoffFlowId) {
        sharedLink.dispatch({
          type: 'wifi-handoff-retargeted', host: detail.handoffCorrelation.host,
          correlation: detail.handoffCorrelation, flowId: detail.handoffFlowId,
          bridgeLifecycle: detail.lifecycle,
        });
      } else if (current.handoffBridgeLifecycle !== detail.lifecycle) {
        sharedLink.dispatch({
          type: 'bridge-ready', host: detail.handoffCorrelation.host,
          bridgeLifecycle: detail.lifecycle,
        });
      }
      if (!detail.connected || !detail.verified) {
        sharedLink.dispatch({
          type: detail.open === false ? 'bridge-lost' : 'bridge-ping-missed',
          reason: detail.identityError || 'card-stopped-answering',
          host: detail.handoffCorrelation.host,
        });
        return;
      }
      const latestHandoff = sharedLink.getState();
      if (detail.connected && detail.verified && (
        detail.handoffAckReady || latestHandoff.handoffReloadRecovery
      )) {
        void advanceSharedWifiHandoff(
          detail.handoffCorrelation,
          detail.lifecycle,
          detail.handoffFlowId,
        );
      }
      // During a correlated handoff, ordinary ready/identity events are only
      // transport evidence. The orchestrator above owns the exact two-envelope,
      // one-ack, final-status transition back to command authority.
      return;
    }
    if (detail.connected && detail.verified) {
      if (detail.discoveredCard?.id && !readPersistedCardIdentity()) {
        sharedLink.dispatch({
          type: 'bridge-discovered', host: detail.host,
          card: detail.discoveredCard, bridgeLifecycle: detail.lifecycle,
        });
        return;
      }
      if (detail.card?.id) {
        const acknowledgedAt = new Date().toISOString();
        const expectedCard = readPersistedCardIdentity() || null;
        const comparison = expectedCard?.id ? compareCardIdentity(expectedCard, detail.card) : { ok: true };
        const prevLink = sharedLink.getState();
        sharedLink.dispatch({
          type: 'card-verified', via: 'bridge', host: detail.host,
          card: detail.card, expectedCard, acknowledgedAt,
          bridgeLifecycle: detail.lifecycle,
        });
        // The change event carries identity/lifecycle but not status, so read
        // /api/status over the bridge to resolve blank state. Only kick this on
        // the TRANSITION into a green bridge link for this card: a status read
        // itself dispatches a bridge-change (which re-enters this handler), so
        // refreshing on every bridge-change would recurse forever. A wrong-card
        // dispatch above stays disconnected and is skipped by the connected-bridge check.
        const nowLink = sharedLink.getState();
        const wasLinked = prevLink.state === 'connected-bridge' && prevLink.card?.id === detail.card.id;
        if (comparison.ok && nowLink.state === 'connected-bridge' && !wasLinked) {
          void refreshBridgeCardBlank(detail.host, detail.card.id);
        }
      } else if (detail.identityError) {
        sharedLink.dispatch({ type: 'bridge-lost', reason: detail.identityError, host: detail.host });
      } else {
        sharedLink.dispatch({
          type: 'bridge-ready', host: detail.host, bridgeLifecycle: detail.lifecycle,
        });
      }
      return;
    }
    if (!detail.open) {
      // Only a live or in-progress bridge can be "lost" — a stray teardown
      // event while disconnected must not rewrite the honest reason.
      const current = sharedLink.getState();
      if (current.state === 'connected-bridge' ||
          current.state === 'reconnecting-bridge' ||
          (current.state === 'revalidating' && current.transport === 'bridge') ||
          (current.state === 'connecting' && current.transport === 'bridge')) {
        sharedLink.dispatch({ type: 'bridge-lost', reason: 'card-page-closed' });
      }
    }
  });
  return sharedLink;
}

// Stable function references for React's useSyncExternalStore.
export function subscribeCardLink(listener) {
  return getSharedCardLink().subscribe(listener);
}

export function getCardLinkState() {
  return getSharedCardLink().getState();
}

export function isCardLinkUserDisconnected(state = getCardLinkState()) {
  return state?.reason === 'disconnected-by-user';
}

export function disconnectCardLink() {
  const link = getSharedCardLink();
  try { browserWindow()?.sessionStorage?.setItem(CARD_LINK_USER_DISCONNECTED_KEY, '1'); } catch { /* In-memory hold still applies. */ }
  return link.dispatch({ type: 'user-disconnect' });
}

export function resumeCardLink() {
  const link = getSharedCardLink();
  if (!isCardLinkUserDisconnected(link.getState())) return link.getState();
  try { browserWindow()?.sessionStorage?.removeItem(CARD_LINK_USER_DISCONNECTED_KEY); } catch { /* In-memory reconnect still applies. */ }
  return link.dispatch({ type: 'user-reconnect' });
}

/**
 * A save was accepted and the card is restarting on purpose. Until it answers
 * under a new boot id (or `waitMs` passes) Studio reads its silence as the
 * restart, and says "Restarting card", never "stopped responding".
 */
export function noteCardRestartPlanned({ waitMs = CARD_PLANNED_RESTART_MAX_MS, link = getSharedCardLink() } = {}) {
  link.dispatch({ type: 'card-restart-planned', waitMs, at: Date.now() });
}

/** A save is checking the card; hold "stopped responding" for up to `holdMs`. */
export function noteCardCheckHold({ holdMs = 22000, link = getSharedCardLink() } = {}) {
  link.dispatch({ type: 'card-check-hold', holdMs, at: Date.now() });
}

export function noteCardCheckRelease({ link = getSharedCardLink() } = {}) {
  link.dispatch({ type: 'card-check-release' });
}

/** The save that planned a restart has finished waiting, however it ended. */
export function noteCardRestartSettled({ link = getSharedCardLink() } = {}) {
  link.dispatch({ type: 'card-restart-settled' });
}

// An operation timeout/failure is stronger evidence than the background
// keepalive cadence. Demote immediately, but only when the failing operation's
// immutable lease still names the exact current card lifecycle. A late failure
// from an old tab/boot/host must never knock a newer valid card link offline.
export function invalidateCardLinkOperationLease(lease, {
  link = getSharedCardLink(),
  reason = 'card-stopped-answering',
} = {}) {
  if (!lease || !link?.getState || !link?.dispatch) return false;
  const current = link.getState();
  const currentTransport = current.transport || (current.state === 'connected-bridge' ? 'bridge' : current.state === 'connected-direct' ? 'direct' : '');
  const currentCardId = String(current.card?.id || current.card?.cardId || '').trim().toLowerCase();
  const expectedCardId = String(lease.expectedCardId || '').trim().toLowerCase();
  const exact = (current.state === 'connected-bridge' || current.state === 'connected-direct')
    && expectedCardId && currentCardId === expectedCardId
    && normalizeCardHost(current.host) === normalizeCardHost(lease.host)
    && currentTransport === lease.transport
    && Number.isSafeInteger(lease.operationGeneration)
    && current.operationGeneration === lease.operationGeneration
    && String(current.validatedBootId || '') === String(lease.validatedBootId || '')
    && (lease.transport !== 'bridge' || current.bridgeLifecycle === lease.bridgeLifecycle);
  if (!exact) return false;
  link.dispatch({ type: 'operation-boundary-lost', reason });
  return true;
}

// Feed direct-transport results (useCardStatus on http/file) into the machine.
export function reportDirectCardStatus({
  connected = false,
  checking = false,
  host = '',
  status = null,
  card = null,
  detectedStatus = null,
  reason = '',
  allowAdopt = false,
} = {}) {
  const link = getSharedCardLink();
  if (isCardLinkUserDisconnected(link.getState())) return;
  if (connected) {
    const identity = card?.id ? card : normalizeCardIdentity(status || card || {}, host);
    const acknowledgedAt = new Date().toISOString();
    const rememberedCard = readPersistedCardIdentity();
    // During an exact post-flash restoration, ordinary pairing is deliberately
    // withheld until independent project readback. A background direct status
    // poll must not demote that verified card to "found-unpaired" in the gap.
    // This is a transient expectation from the authoritative active setup,
    // never a persisted pairing or an authority for any other card/build.
    const activeFlow = !rememberedCard && status ? readCardCommissioning() : null;
    const commissioningCard = activeFlow?.stage === 'set-up-card'
      && activeFlow.cardAcknowledgedAt
      && !cardIdentityForgotAfter(activeFlow.cardAcknowledgedAt)
      && classifyCardReadiness(status, { expectedCard: activeFlow.expectedCard }).connected
      ? activeFlow.expectedCard : null;
    const expectedCard = rememberedCard || commissioningCard || null;
    const comparison = expectedCard?.id ? compareCardIdentity(expectedCard, identity) : { ok: true };
    if (identity.id && comparison.ok && rememberedCard?.id) {
      rememberCardHost(host);
      writeStoredCardHost(host);
    }
    const blank = classifiedCardBlank(status, identity.id);
    link.dispatch({
      type: 'direct-status', connected: true, host, card: identity, expectedCard,
      acknowledgedAt, allowAdopt, blank, readiness: status,
    });
    // The local status poll may establish the link before Studio bootstrap.
    // The verified address also belongs in the pairing used on the next load.
    const verified = link.getState();
    if (rememberedCard?.id === identity.id && rememberedCard.address !== verified.host
      && verified.state === 'connected-direct' && !verified.handoffCorrelation
      && verified.host === normalizeCardHost(host) && verified.card?.id === identity.id
      && verified.validatedBootId === status?.bootId) {
      rememberVerifiedPairedCardHost(verified.host, identity.id);
    }
    return;
  }
  if (detectedStatus) {
    const discoveredCard = normalizeCardIdentity(detectedStatus, host);
    const expectedCard = readPersistedCardIdentity() || null;
    link.dispatch({
      type: 'direct-status', connected: true, host, card: discoveredCard, expectedCard,
      allowAdopt: false,
    });
    return;
  }
  if (checking) {
    link.dispatch({ type: 'connecting', via: 'direct', host });
    return;
  }
  link.dispatch({ type: 'direct-status', connected: false, host, reason: reason || 'card-unreachable' });
}

export function reportCardStatusEnvelope({ host = '', status = null, transport = 'direct' } = {}) {
  if (!status || typeof status !== 'object' || Array.isArray(status)) return getCardLinkState();
  if (transport === 'bridge') {
    const link = getSharedCardLink();
    if (link.getState().handoffCorrelation) {
      link.dispatch({
        type: 'wifi-handoff-status', host,
        correlation: link.getState().handoffCorrelation,
        flowId: link.getState().handoffFlowId,
        bridgeLifecycle: link.getState().handoffBridgeLifecycle,
        readiness: status,
      });
      return link.getState();
    }
    const expectedCard = readPersistedCardIdentity() || link.getState().expectedCard || null;
    link.dispatch({
      type: 'bridge-ping-ok', host, readiness: status,
      card: normalizeCardIdentity(status, host), expectedCard,
      bridgeLifecycle: link.getState().bridgeLifecycle,
    });
    return link.getState();
  }
  reportDirectCardStatus({ connected: true, host, status });
  return getCardLinkState();
}

function persistedIdentityAuthorityToken(identity) {
  if (!identity) return 'null';
  return JSON.stringify(Object.entries(identity).sort(([left], [right]) => left.localeCompare(right)));
}

export const PAIR_IDENTITY_TIMEOUT_MS = 6000;

export async function adoptDiscoveredDirectCard({
  fetchImpl = (url, init) => globalThis.fetch(url, { ...init, cache: 'no-store', credentials: 'omit', targetAddressSpace: 'local' }),
  link = getSharedCardLink(), observedCardId = '', observedBootId = '', observedBuildId = '', host = '', signal,
} = {}) {
  signal?.throwIfAborted();
  const state = link.getState();
  const discoveredCard = state.discoveredCard;
  if (state.transport !== 'direct' || !discoveredCard?.id) {
    const error = new Error('No directly connected Lightweaver card is ready to pair.');
    error.reason = 'identity-missing';
    throw error;
  }
  const sameDiscoveredBoot = (candidate, cardId, bootId, buildId) => (
    candidate.reason === 'found-unpaired' && candidate.discoveredCard?.id === cardId
    && Boolean(bootId && buildId) && candidate.directDiscoveryBootId === bootId
    && candidate.discoveredCard.buildId === buildId
  );
  const requestedOtherHost = host && normalizeCardHost(host) !== state.host;
  if ((observedCardId && discoveredCard.id !== observedCardId)
    || (observedBootId && state.directDiscoveryBootId !== observedBootId)
    || (requestedOtherHost && !sameDiscoveredBoot(state, observedCardId, observedBootId, observedBuildId))) {
    const error = new Error('The card found has changed. Check the card now shown before pairing.');
    error.reason = 'wrong-card';
    throw error;
  }
  const snapshot = {
    host: state.host,
    cardId: discoveredCard.id,
    bootId: state.directDiscoveryBootId,
    revision: state.directDiscoveryRevision || 0,
    persistedAuthority: persistedIdentityAuthorityToken(readPersistedCardIdentity()),
  };
  // The identity read's own default (1.5 s) is shorter than a busy real card
  // takes to answer (~3.4 s measured), so a slow, healthy card could never be
  // paired. Pairing gets the same 6 s every other card read before a save gets
  // (CARD_READ_RETRY). Interruption test D5, todo/plans/practice-card-interruptions.md.
  const verifyOptions = { expected: discoveredCard, timeoutMs: PAIR_IDENTITY_TIMEOUT_MS, endpoints: ['status'] };
  if (fetchImpl) verifyOptions.fetchImpl = fetchImpl;
  const verified = await verifyExpectedCardAtHost(state.host, verifyOptions);
  // Read blank state here (before the authority/discovery gates re-check, which
  // stay the last thing before dispatch) so the paired card renders with the
  // correct cardBlank immediately instead of flashing green for one poll.
  const readiness = await probeDirectCardReadiness(state.host, (url, init) => fetchImpl(url, {
    ...init, signal: AbortSignal.timeout(PAIR_IDENTITY_TIMEOUT_MS),
  }));
  signal?.throwIfAborted();
  // `verified` is the card's OWN live read-back, so its firmware always agrees
  // with this probe unless the card rebooted onto a different build between the
  // two reads — an update landing mid-pair, not a different card. Only a
  // different card id may stop a pairing here; the firmware note is re-learned
  // (F13) and the card is paired on the build it is actually running.
  const classified = classifyPairedCardReadiness(readiness || {}, { expectedCard: verified });
  if (!classified.contractSupported || !classified.identityValid || !classified.bootId || isDifferentCardMismatch(classified)) {
    const error = new Error('Studio could not reverify the full card status before pairing.');
    error.reason = readinessReason(classified) || 'identity-missing';
    throw error;
  }
  if (snapshot.bootId && (classified.bootId !== snapshot.bootId
    || (requestedOtherHost && classified.buildId !== observedBuildId))) {
    const error = new Error('The card restarted or changed while pairing. Check the card now shown before pairing.');
    error.reason = 'wrong-card';
    throw error;
  }
  const blank = classified.blank;
  if (persistedIdentityAuthorityToken(readPersistedCardIdentity()) !== snapshot.persistedAuthority) {
    const error = new Error('The paired card changed in another tab while this check was running. Review the card now shown and try again.');
    error.reason = 'stale-identity';
    throw error;
  }
  const current = link.getState();
  // A newer discovery poll of the SAME card at the SAME address, reporting the
  // build this pairing just read back, has not moved anything. On a slow card
  // every pairing attempt (two reads, seconds each) overlapped a poll, so all
  // retries were refused as "a newer card discovery replaced this pairing
  // attempt" (interruption test D5, todo/plans/practice-card-interruptions.md).
  const sameCardNewerPoll = (current.directDiscoveryRevision || 0) !== snapshot.revision
    && current.discoveredCard?.id === snapshot.cardId
    && (!current.discoveredCard?.buildId || current.discoveredCard.buildId === verified.buildId);
  // Both reads verified the starting address. A poll can prefer another
  // address meanwhile. Keep the freshly read route only when that poll saw
  // exactly the same card and boot running the same firmware.
  const sameCardOtherAddress = current.host !== snapshot.host
    && discoveredCard.buildId === verified.buildId && classified.buildId === verified.buildId
    && sameDiscoveredBoot(current, snapshot.cardId, snapshot.bootId, verified.buildId);
  if (
    current.transport !== 'direct'
    || (current.host !== snapshot.host && !sameCardOtherAddress)
    || current.discoveredCard?.id !== snapshot.cardId
    || (snapshot.bootId && current.directDiscoveryBootId !== snapshot.bootId)
    || ((current.directDiscoveryRevision || 0) !== snapshot.revision && !sameCardNewerPoll)
  ) {
    const error = new Error('A newer card discovery replaced this pairing attempt. Try again with the card now shown.');
    error.reason = 'stale-discovery';
    throw error;
  }
  const acknowledgedAt = new Date().toISOString();
  persistCardIdentity(verified, { acknowledgedAt });
  rememberCardHost(state.host);
  writeStoredCardHost(state.host);
  link.dispatch({
    type: 'direct-status', connected: true, host: state.host, card: verified,
    expectedCard: verified, allowAdopt: true, acknowledgedAt, blank, readiness,
  });
  return verified;
}

// App-load behavior: adopt an opener/parent bridge when Studio was launched
// from the card page; otherwise, if a bridge was live last session, try one
// re-ping. Any failure lands in an honest disconnected state whose fix is the
// one-click connect below.
export function cardLinkBootstrapFailureReason(error) {
  const reason = error?.reason;
  if (reason === 'identity-missing' || reason === 'firmware-too-old' || reason === 'wrong-card') {
    return reason;
  }
  return reason === 'bridge-missing' ? 'bridge-missing' : 'no-answer';
}

export async function bootstrapCardLink() {
  const link = getSharedCardLink();
  const paired = readPersistedCardIdentity();
  if (paired?.id && cardRequiresExactWrites(paired.id)) return link.getState();
  const start = link.getState();
  // A commissioning handoff has its own exact card and can intentionally
  // differ from the remembered pairing. Leave its correlated verification
  // with the handoff, including when it starts during a startup read.
  const startupSuperseded = () => {
    const current = link.getState();
    return isCardLinkUserDisconnected(current) || current.disconnectGeneration !== start.disconnectGeneration
      || current.handoffCorrelation || getCardBridgeState().handoffCorrelation;
  };
  if (startupSuperseded()) return link.getState();
  const hasOpenerBridge = bootstrapCardBridgeFromOpener();
  if (!hasOpenerBridge && !readBridgeWasActive() && !isCardBridgeLaunch()) return link.getState();
  link.dispatch({ type: 'connecting', via: 'bridge', host: getCardBridgeState().host });
  try {
    await sendCardBridgeRequest('ping', {}, { timeoutMs: CARD_LINK_PING_TIMEOUT_MS });
    if (startupSuperseded()) return link.getState();
    const card = await verifyCardBridgeIdentity(getCardBridgeState().host);
    if (startupSuperseded()) return link.getState();
    const acknowledgedAt = new Date().toISOString();
    const expectedCard = readPersistedCardIdentity() || null;
    const comparison = expectedCard?.id ? compareCardIdentity(expectedCard, card) : { ok: true };
    // Resolve the complete readiness envelope before the green transition so
    // configured, factory, and unknown cards cannot be conflated.
    const readiness = comparison.ok
      ? await fetchBridgeCardReadiness(getCardBridgeState().host)
      : null;
    const currentPairing = readPersistedCardIdentity();
    if (currentPairing?.id && cardRequiresExactWrites(currentPairing.id)) return link.getState();
    if (startupSuperseded()) return link.getState();
    const blank = classifiedCardBlank(readiness, card.id);
    link.dispatch({
      type: 'card-verified', via: 'bridge', host: getCardBridgeState().host,
      card, expectedCard, acknowledgedAt, blank, readiness,
      bridgeLifecycle: getCardBridgeState().lifecycle,
    });
  } catch (error) {
    if (startupSuperseded()) return link.getState();
    // The remembered bridge is gone — forget it, so future app loads do not
    // pay this failing re-ping on every startup. A successful bridge
    // establishment sets the flag again (see dispatch's connected-bridge arm).
    writeBridgeWasActive(false);
    const currentPairing = readPersistedCardIdentity();
    if (currentPairing?.id && cardRequiresExactWrites(currentPairing.id)) return link.getState();
    link.dispatch({
      type: 'bridge-lost',
      reason: cardLinkBootstrapFailureReason(error),
    });
  }
  return link.getState();
}

// One-click "Connect to card": opens the card page popup (needs the user's
// click — that is fine) and waits for its ready handshake, which arrives via
// the CARD_BRIDGE_CHANGED_EVENT wiring above.
export function connectCardLink(rawHost = '', { background = false } = {}) {
  const paired = readPersistedCardIdentity();
  if (paired?.id && cardRequiresExactWrites(paired.id)) return null;
  if (background) return isCardLinkUserDisconnected() ? null : existingCardBridgeWindow(rawHost);
  resumeCardLink();
  const link = getSharedCardLink();
  const opened = openCardBridge(rawHost);
  if (!opened) {
    link.dispatch({ type: 'bridge-lost', reason: 'popup-blocked' });
    return null;
  }
  link.dispatch({ type: 'connecting', via: 'bridge', host: getCardBridgeState().host });
  return opened;
}
