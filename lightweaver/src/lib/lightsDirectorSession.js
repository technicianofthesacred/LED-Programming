import { createCardFrameStream } from './cardFrameStream.js';
import { getActiveCardTransportAuthority } from './cardTransport.js';
import { readPersistedCardIdentity } from './cardIdentity.js';
import { canPushDirectlyToCard, normalizeCardHost, readStoredCardHost } from './cardConnection.js';
import { readStudioStripProfile } from './patternLabPreviewCalibration.js';

// The session the lights director runs. A plain frame stream never changes the
// card's look, playlist or zones: it only covers the canvas, and the card
// resumes its own playback by itself when the stream is released. So there is
// nothing to read first and nothing to put back. Starting sends the first
// frame at once; stopping sends the release and nothing else.

// How long frames may keep failing before the session gives up and says so.
export const LEAN_FAILURE_GRACE_MS = 5000;

// Same choice the Pattern Lab session makes: keep only an authority the
// current transport needs or a leased frame stream holds.
function leanAuthority(host) {
  const candidate = getActiveCardTransportAuthority(host);
  return !canPushDirectlyToCard() || candidate?.transport === 'local-origin' || candidate?.ownerCapability
    ? candidate : null;
}

export function createLeanLightsSession({
  host = readStoredCardHost(),
  fps = 18,
  authority = leanAuthority(host),
  validateCurrent = () => true,
  onStateChange = null,
  createStream = options => createCardFrameStream(options),
  getColorProfile = readStudioStripProfile,
  failureGraceMs = LEAN_FAILURE_GRACE_MS,
} = {}) {
  let state = 'idle';
  let stream = null;
  let delivered = false;
  let lastError = null;
  let restored = null;
  let stopPromise = null;
  const selectedCard = readPersistedCardIdentity()?.id;
  const selectedHost = normalizeCardHost(readStoredCardHost());

  function setState(next) {
    state = next;
    try { onStateChange?.({ state, active: state === 'live', error: lastError, restored, delivered }); } catch { /* a listener must not break the session */ }
  }

  function currentSelection() {
    if (validateCurrent() !== true || selectedCard !== readPersistedCardIdentity()?.id) return false;
    return Boolean(selectedCard) || selectedHost === normalizeCardHost(readStoredCardHost());
  }

  // Another window took the lights, so it owns the card's stream now. Sending
  // a cancel would drop its stream: only let go of what is ours.
  function yieldToNewOwner() {
    if (stopPromise) return stopPromise;
    const ending = stream;
    stopPromise = (async () => {
      try { await ending?.stop?.(); } catch { /* nothing of ours is left on the card */ }
      stream = null;
      restored = false;
      setState('superseded');
    })();
    return stopPromise;
  }

  function onHealth(health) {
    if (state !== 'live' || stopPromise) return;
    if (health?.reason === 'stream-superseded' || health?.reason === 'stream-reclaimed') {
      lastError = health.lastError || Object.assign(new Error('Another Studio window took the lights'), { reason: health.reason });
      delivered = false;
      void yieldToNewOwner();
      return;
    }
    if (health?.delivered === true) {
      delivered = true;
      lastError = null;
      setState('live');
      return;
    }
    if (health?.delivered !== false) return;
    // A single failed frame is not the end: the stream retries on its next
    // tick. Only a delivery that has been failing for a while is given up.
    const stats = stream?.getStats?.() || {};
    const failingFor = Number(stats.failingForMs ?? health.failingForMs) || 0;
    const failing = Number(stats.consecutiveFailures ?? health.consecutiveFailures) || 0;
    lastError = health.lastError || stats.lastError || Object.assign(new Error('The card did not take the live frames'), { reason: health.reason || 'delivery-failed' });
    if (delivered) { delivered = false; setState('live'); }
    if (failing > 0 && failingFor > failureGraceMs) {
      const ending = stream;
      stopPromise = (async () => {
        try { await ending?.stop?.(); } catch { /* the error below is what the owner needs */ }
        stream = null;
        restored = false;
        setState('error');
      })();
    }
  }

  return {
    async start(initialFrame) {
      if (state !== 'idle') throw new Error('The lights session has already started');
      setState('starting');
      try {
        stream = createStream({
          host, authority, fps, onHealth, getColorProfile, canSendFrame: currentSelection,
          ...(authority ? {} : { transport: canPushDirectlyToCard() ? 'direct' : 'legacy-bridge' }),
        });
        if (stream.start() === false) throw new Error('The live frame stream could not start');
        setState('live');
        if (initialFrame) stream.push(initialFrame);
        return true;
      } catch (error) {
        lastError = error;
        stream = null;
        setState('error');
        throw error;
      }
    },
    push(frame) {
      return state === 'live' ? Boolean(stream?.push(frame)) : false;
    },
    async stop() {
      if (stopPromise) { await stopPromise; return { restored }; }
      if (!stream) {
        if (state === 'idle') setState('stopped');
        return { restored };
      }
      const ending = stream;
      const before = ending.getStats?.().lastError || null;
      setState('stopping');
      let failure = null;
      stopPromise = (async () => {
        try {
          await ending.stop();
          // Without a custom cancel the stream records a failed release
          // instead of throwing it.
          const after = ending.getStats?.().lastError || null;
          if (after && after !== before) throw after;
          stream = null;
          restored = true;
          setState('restored');
        } catch (error) {
          failure = error;
          stream = null;
          lastError = error;
          restored = false;
          setState('error');
        }
      })();
      await stopPromise;
      if (failure) throw failure;
      return { restored };
    },
    status() {
      return { state, active: state === 'live', delivered, error: lastError, restored };
    },
  };
}
