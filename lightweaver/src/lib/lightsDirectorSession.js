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

// How long a live stream may go without one delivered frame before the session
// says so. Frames are sent about every 55 ms, so this is far above normal, and
// far below the failure grace above. A request that hangs (a card that is
// restarting does not refuse, it goes quiet) never reports a failure, so the
// only honest signal is the time since the last frame the card took.
export const LEAN_STALL_MS = 1500;
const STALL_CHECK_MS = 250;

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
  stallMs = LEAN_STALL_MS,
  now = () => Date.now(),
  setIntervalImpl = (...args) => setInterval(...args),
  clearIntervalImpl = (...args) => clearInterval(...args),
} = {}) {
  let state = 'idle';
  let stream = null;
  let delivered = false;
  let lastError = null;
  let restored = null;
  let stopPromise = null;
  let lastDeliveredAt = null; // when the card last took a frame; null until the first one
  let otherWindow = false; // the stream was taken by another browser window, not by a screen here
  let stalledMs = 0; // how long no frame has been taken, once past stallMs, else 0
  let stallTimer = null;
  const selectedCard = readPersistedCardIdentity()?.id;
  const selectedHost = normalizeCardHost(readStoredCardHost());

  function stopStallWatch() {
    if (stallTimer !== null) { clearIntervalImpl(stallTimer); stallTimer = null; }
    stalledMs = 0;
  }
  // Time since the last delivered frame, but only for a stream that has had one:
  // a stream still waiting for its first frame is starting, not reconnecting.
  function measureStall() {
    if (state !== 'live' || lastDeliveredAt === null) return 0;
    const quiet = now() - lastDeliveredAt;
    return quiet > stallMs ? quiet : 0;
  }
  function checkStall() {
    if (state !== 'live' || stopPromise) return;
    const quiet = measureStall();
    // Report on entering the stall and then once a second, not on every check.
    if (quiet === 0 || (stalledMs !== 0 && Math.floor(quiet / 1000) === Math.floor(stalledMs / 1000))) return;
    stalledMs = quiet;
    delivered = false;
    setState('live');
  }
  function watchStall() {
    if (stallTimer === null) stallTimer = setIntervalImpl(checkStall, STALL_CHECK_MS);
  }

  function setState(next) {
    state = next;
    if (state !== 'live') stopStallWatch();
    try { onStateChange?.({ state, active: state === 'live', error: lastError, restored, delivered, stalledMs, otherWindow }); } catch { /* a listener must not break the session */ }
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
      otherWindow = health.otherWindow === true || health.lastError?.otherWindow === true;
      lastError = health.lastError || Object.assign(new Error('Another Studio window took the lights'), { reason: health.reason });
      delivered = false;
      void yieldToNewOwner();
      return;
    }
    if (health?.delivered === true) {
      delivered = true;
      lastError = null;
      lastDeliveredAt = now();
      stalledMs = 0;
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
    if (delivered) { delivered = false; stalledMs = measureStall(); setState('live'); }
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
        watchStall();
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
      return { state, active: state === 'live', delivered, error: lastError, restored, stalledMs, otherWindow };
    },
  };
}
