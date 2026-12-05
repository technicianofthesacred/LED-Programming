import { createLeanLightsSession } from './lightsDirectorSession.js';
import { lightsHeld, registerLightsHolder } from './lightsHold.js';
import { reclaimCardFrameStreams } from './cardFrameStream.js';
import { getActiveCardTransportAuthority } from './cardTransport.js';
import { canPushDirectlyToCard } from './cardConnection.js';

// One owner for the lights in this window. Arrange, the wiring marker and a
// placed look all want to stream frames to the card. Each used to open its own
// preview session, and a switch fully stopped one (restoring the card's own
// look over many round trips) before the next could start. Here one session is
// shared: a claim says what it wants to show, the best claim drives, and
// changing the driver only changes which frame source the pump reads.

export const LIGHTS_LEVEL = Object.freeze({ screen: 1, test: 2 });
const levelNumber = level => (typeof level === 'string' ? LIGHTS_LEVEL[level] ?? LIGHTS_LEVEL.screen : level);

export { lightsHeld };

const PERMISSION_FRESH_MS = 30_000;
const HIDDEN_LET_GO_MS = 3 * 60_000;
const LET_GO_MESSAGES = {
  hidden: 'Studio let go of the lights while this window was hidden',
};
const letGoError = reason => new Error(LET_GO_MESSAGES[reason] || 'Studio let go of the lights');

// A card reached directly (not through its own page) takes live frames only
// from a caller holding its owner permission, which lasts a minute. Without it
// the stream falls back to the card-page bridge, which a direct connection
// does not have, and nothing reaches the strip. Ask before starting and again
// while the stream runs. A page served over plain http streams over the card's
// own socket and needs none. Returns false when this connection needs none.
export async function ensureLiveStreamPermission(host, { getAuthority = getActiveCardTransportAuthority, socketOpen = canPushDirectlyToCard() } = {}) {
  if (socketOpen) return false;
  const authority = getAuthority(host);
  if (!authority?.issueOwnerCapability || !['direct-lna', 'local-origin'].includes(authority.transport)) return false;
  await authority.issueOwnerCapability({
    commissioningProof: 'owner-confirmed-physical-control',
    expectedProjectHead: String(authority.readiness?.projectHead || ''),
  });
  return true;
}

const STATUS_STATE = {
  idle: 'starting', starting: 'starting', live: 'live', stopping: 'stopping', error: 'error', 'stood-down': 'superseded',
  reconnecting: 'reconnecting',
};
// While something still wants the lights and the card stops taking frames (it
// restarted, Wi-Fi dropped), the director tries again by itself at these gaps,
// the last one repeating, until a frame is delivered or nobody wants the lights.
export const RECONNECT_DELAYS_MS = Object.freeze([1000, 2000, 4000]);
const SNAPSHOT_FIELDS = ['state', 'driver', 'delivered', 'error', 'restored', 'stalledMs', 'otherWindow'];

const keyOf = claim => `${claim.host || ''}|${claim.cardId || ''}|${claim.projectId || ''}`;
const sameFields = (a, b, fields) => fields.every(field => a[field] === b[field]);

export function createLightsDirector({
  createSession,
  ensurePermission = async () => false,
  reclaim = async () => {},
  fps = 18,
  releaseGraceMs = 400,
  permissionRenewMs = 40_000,
  permissionFreshMs = PERMISSION_FRESH_MS,
  hiddenLetGoMs = HIDDEN_LET_GO_MS,
  visibility = null, // { isHidden(): boolean, subscribe(listener): unsubscribe }
  setIntervalImpl = (...args) => setInterval(...args),
  clearIntervalImpl = (...args) => clearInterval(...args),
  setTimeoutImpl = (...args) => setTimeout(...args),
  clearTimeoutImpl = (...args) => clearTimeout(...args),
  now = () => Date.now(),
} = {}) {
  const claims = new Map();
  const listeners = new Set();
  const statusCache = new Map();
  const tails = new Set(); // ids whose claim was released and whose ending is still being reported
  let sequence = 0;
  let snapshot = Object.freeze({ state: 'idle', driver: null, delivered: false, error: null, restored: null, stalledMs: 0, otherWindow: false });
  let session = null;
  let current = null; // the token of the running session
  let sessionKey = '';
  let pumpTimer = null;
  let renewTimer = null;
  let graceTimer = null;
  let winding = false; // the grace window has closed and the session is on its way out
  let chain = Promise.resolve();
  let parked = null; // { reason, driver, error } while the lights are let go on purpose
  let hiddenTimer = null;
  let frontScreen = null; // the screen the owner is looking at; null until the app says
  let retryTimer = null; // the pending retry while 'reconnecting'
  let retryDue = false; // a retry may start now
  let retryCount = 0; // attempts since the last delivered frame
  const permissionAt = new Map(); // host -> when a permission was last fetched
  const permissionInFlight = new Map(); // host -> the fetch in progress
  const prewarmAt = new Map();

  // The permission for a host, fetched at most once in permissionFreshMs.
  function permissionFor(host) {
    const fetchedAt = permissionAt.get(host);
    if (fetchedAt !== undefined && now() - fetchedAt < permissionFreshMs) return Promise.resolve();
    if (permissionInFlight.has(host)) return permissionInFlight.get(host);
    const fetching = Promise.resolve().then(() => ensurePermission(host)).then(() => {
      permissionAt.set(host, now());
    }).finally(() => { permissionInFlight.delete(host); });
    permissionInFlight.set(host, fetching);
    return fetching;
  }

  const emit = () => { for (const listener of [...listeners]) { try { listener(); } catch { /* a listener must not stop the others */ } } };
  function commit(patch) {
    const next = { ...snapshot, ...patch };
    // Only a live stream that is not taking frames has stalled.
    if (!('otherWindow' in patch) && next.state !== 'stood-down') next.otherWindow = false;
    if (!('stalledMs' in patch) && (next.state !== 'live' || next.delivered === true)) next.stalledMs = 0;
    if (sameFields(snapshot, next, SNAPSHOT_FIELDS)) return;
    snapshot = Object.freeze(next);
    emit();
  }
  const enqueue = work => { chain = chain.then(work).catch(() => {}); return chain; };

  // A claim made for a screen drives only while that screen is in front. A claim
  // that names no screen, or a director that was told no screen, always may.
  function eligible(claim) {
    if (!claim.screens || !frontScreen) return true;
    return claim.screens.includes(frontScreen);
  }
  function pickWinner() {
    let best = null;
    for (const claim of claims.values()) {
      if (!eligible(claim)) continue;
      if (!best || claim.level > best.level || (claim.level === best.level && claim.seq > best.seq)) best = claim;
    }
    return best;
  }
  const keyStillWanted = key => [...claims.values()].some(claim => keyOf(claim) === key);

  function frameFrom(claim) {
    try { return claim.getFrame((now() - claim.startedAt) / 1000); } catch { return null; }
  }
  function pushNow() {
    const winner = pickWinner();
    if (!winner || !session || (snapshot.state !== 'live' && snapshot.state !== 'reconnecting')) return;
    const frame = frameFrom(winner);
    if (frame) session.push(frame);
  }
  function stopTimers() {
    if (pumpTimer !== null) { clearIntervalImpl(pumpTimer); pumpTimer = null; }
    if (renewTimer !== null) { clearIntervalImpl(renewTimer); renewTimer = null; }
  }
  function dropSession() {
    stopTimers();
    session = null;
    current = null;
    sessionKey = '';
  }
  function startTimers(host) {
    stopTimers();
    pumpTimer = setIntervalImpl(pushNow, Math.round(1000 / fps));
    renewTimer = setIntervalImpl(() => {
      void Promise.resolve().then(() => ensurePermission(host)).then(() => { permissionAt.set(host, now()); }).catch(() => {});
    }, permissionRenewMs);
  }
  function cancelGrace() {
    if (graceTimer !== null) { clearTimeoutImpl(graceTimer); graceTimer = null; }
    winding = false;
  }

  function clearRetryTimer() {
    if (retryTimer !== null) { clearTimeoutImpl(retryTimer); retryTimer = null; }
  }
  function forgetRetry() {
    clearRetryTimer();
    retryDue = false;
    retryCount = 0;
  }
  // A card that restarted has forgotten the permission it gave, so none is reused.
  function forgetPermissions() {
    permissionAt.clear();
    prewarmAt.clear();
  }
  const wantsLights = () => pickWinner() !== null && !parked && snapshot.state !== 'stood-down';
  function scheduleRetry() {
    if (retryTimer !== null || retryDue) return;
    const delay = RECONNECT_DELAYS_MS[Math.min(retryCount, RECONNECT_DELAYS_MS.length - 1)];
    retryCount += 1;
    retryTimer = setTimeoutImpl(() => {
      retryTimer = null;
      if (snapshot.state !== 'reconnecting') return;
      retryDue = true;
      void kick();
    }, delay);
  }
  // A session ended in error. While something wants the lights this is not the
  // end: say so and try again. Otherwise it is an error the owner is told about.
  function fail(error, restored = null) {
    forgetPermissions();
    if (wantsLights()) {
      commit({ state: 'reconnecting', delivered: false, restored, error });
      scheduleRetry();
      return;
    }
    forgetRetry();
    commit({ state: 'error', delivered: false, restored, error });
  }
  // A claim or takeBack while reconnecting does not wait for the timer.
  function retryAtOnce() {
    clearRetryTimer();
    retryDue = true;
  }

  function onSessionState(token, next) {
    if (token !== current || token.stopping) return;
    switch (next?.state) {
      case 'superseded':
        // Another window took the lights. Its stream is on the card now, so
        // nothing is restored from here.
        dropSession();
        forgetRetry();
        // Another browser window can be told to give the lights back; a tool in
        // this window that took them is not something to take back from.
        commit({
          state: 'stood-down', delivered: false, restored: false, otherWindow: next.otherWindow === true,
          error: new Error(next.otherWindow === true ? 'Another Studio window took the lights' : 'Another screen took over the lights'),
        });
        break;
      case 'error':
        dropSession();
        fail(next.error || new Error('The card did not take the live frames'), next.restored ?? null);
        break;
      case 'restored':
      case 'stopped':
        // The session ended itself (delivery stopped). A reason rides along.
        dropSession();
        if (next.error) fail(next.error, next.restored ?? null);
        else commit({ state: 'idle', delivered: false, restored: next.restored ?? null, error: null });
        break;
      case 'live':
      case 'native-look':
        // While reconnecting, only a delivered frame brings it back to live.
        if (snapshot.state === 'reconnecting' && next.delivered !== true) break;
        if (next.delivered === true) { retryCount = 0; clearRetryTimer(); }
        commit({
          state: 'live', delivered: next.delivered === true,
          stalledMs: next.delivered === true ? 0 : Number(next.stalledMs) || 0,
          ...(next.delivered === true ? { error: null } : {}),
        });
        break;
      case 'starting':
      case 'stopping':
        if (next.state === 'starting' && snapshot.state === 'reconnecting') break;
        commit({ state: next.state });
        break;
      default:
    }
  }

  async function stopSession() {
    const ending = session;
    if (!ending) return;
    const token = current;
    token.stopping = true;
    stopTimers();
    commit({ state: 'stopping', delivered: false });
    try {
      await ending.stop('user');
      const status = ending.status();
      dropSession();
      if (status.state === 'error') { forgetPermissions(); commit({ state: 'error', delivered: false, error: status.error, restored: false }); }
      else commit({ state: 'idle', delivered: false, error: null, restored: status.restored ?? null });
    } catch (error) {
      dropSession();
      forgetPermissions();
      commit({ state: 'error', delivered: false, error, restored: false });
    } finally {
      winding = false;
    }
  }

  async function startSession(winner) {
    const key = keyOf(winner);
    const retrying = snapshot.state === 'reconnecting';
    retryDue = false;
    // A retry keeps saying 'reconnecting' until a frame is delivered.
    if (retrying) commit({ driver: winner.id });
    else commit({ state: 'starting', driver: winner.id, delivered: false, error: null, restored: null });
    const token = { stopping: false };
    try {
      // Other windows let go first, then the permission is in hand before the
      // session picks its route to the card. A live session of ours is never
      // reclaimed: this only runs when there is none.
      await reclaim(winner.host);
      if (retrying) permissionAt.delete(winner.host);
      await permissionFor(winner.host);
      const driver = pickWinner();
      if (parked) {
        commit({ state: 'idle', delivered: false });
        return;
      }
      if (!driver || keyOf(driver) !== key) {
        // The claims moved on while we were asking. Let the loop decide again.
        if (!retrying) commit({ state: 'idle', delivered: false });
        else retryDue = true;
        return;
      }
      const made = createSession({
        host: winner.host, fps,
        validateCurrent: () => keyStillWanted(key) || graceTimer !== null || winding || token.stopping,
        onStateChange: next => onSessionState(token, next),
      });
      session = made;
      current = token;
      sessionKey = key;
      await made.start(frameFrom(driver) || undefined);
      if (current !== token) return;
      const status = made.status();
      startTimers(winner.host);
      if (retrying && snapshot.state === 'reconnecting' && status.delivered !== true) {
        commit({ driver: pickWinner()?.id ?? null });
      } else {
        if (status.delivered === true) { retryCount = 0; clearRetryTimer(); }
        commit({ state: 'live', driver: pickWinner()?.id ?? null, delivered: status.delivered === true, error: null });
      }
      armHiddenTimer();
    } catch (error) {
      if (snapshot.state === 'stood-down' && current !== token) return;
      if (current === token || session) dropSession();
      fail(error);
    }
  }

  async function settle() {
    for (let round = 0; round < 8; round += 1) {
      const winner = pickWinner();
      if (parked) return;
      if (!winner) {
        // Every claim belongs to a screen that is not in front: the lights go
        // back to the card's own look until one of them is in front again.
        if (claims.size > 0 && session) { await stopSession(); continue; }
        return;
      }
      if (snapshot.state === 'stood-down' || snapshot.state === 'error') return;
      // Between retries nothing starts until the timer, a new claim or takeBack says so.
      if (snapshot.state === 'reconnecting' && !session && !retryDue) return;
      if (session && sessionKey !== keyOf(winner)) { await stopSession(); continue; }
      if (!session) { await startSession(winner); continue; }
      return;
    }
  }
  const kick = () => enqueue(settle);

  function syncDriver() {
    const before = snapshot.driver;
    const winner = pickWinner();
    commit({ driver: winner ? winner.id : null });
    return before !== snapshot.driver;
  }

  function onGraceExpired() {
    graceTimer = null;
    winding = true;
    enqueue(async () => {
      if (claims.size === 0 && session) await stopSession();
      winding = false;
    });
  }

  function resetStoppedState() {
    if (snapshot.state === 'stood-down' || snapshot.state === 'error' || snapshot.state === 'reconnecting') {
      forgetRetry();
      dropSession();
      commit({ state: 'idle', delivered: false, error: null, restored: null });
    }
  }

  // `screen` (a name, or a list of names) is the screen this claim belongs to.
  function claim({ id, level = LIGHTS_LEVEL.screen, getFrame, host = '', cardId = '', projectId = '', screen = null } = {}) {
    if (id === undefined || id === null) throw new Error('A lights claim needs an id');
    const screens = screen ? [].concat(screen).map(String) : null;
    const entry = { id, level: levelNumber(level), getFrame, host, cardId, projectId, screens, seq: (sequence += 1), startedAt: now() };
    claims.set(id, entry);
    tails.delete(id);
    statusCache.delete(id);
    parked = null;
    cancelGrace();
    // A claim made now is a deliberate act in this window, so it may take the
    // lights back after standing down or a failure.
    if (snapshot.state === 'reconnecting') retryAtOnce();
    else resetStoppedState();
    const changed = syncDriver();
    if (snapshot.state === 'idle' && !session && pickWinner()) commit({ state: 'starting' });
    if (changed) pushNow();
    emit();
    void kick();
    return {
      release() {
        if (claims.get(id) !== entry) return;
        claims.delete(id);
        statusCache.delete(id);
        tails.add(id);
        const moved = syncDriver();
        if (claims.size === 0) {
          parked = null;
          if (snapshot.state === 'stood-down' || snapshot.state === 'error' || (snapshot.state === 'reconnecting' && !session)) {
            resetStoppedState();
          } else if (session || snapshot.state === 'starting' || snapshot.state === 'stopping') {
            cancelGrace();
            graceTimer = setTimeoutImpl(onGraceExpired, releaseGraceMs);
          } else if (snapshot.state !== 'idle') {
            commit({ state: 'idle' });
          }
        } else if (moved) {
          pushNow();
        }
        emit();
        if (claims.size > 0) void kick();
      },
      isDriving: () => claims.get(id) === entry && snapshot.driver === id,
      // A claim can change its level without being made again.
      setLevel(next) {
        if (claims.get(id) !== entry) return;
        const level = levelNumber(next);
        if (entry.level === level) return;
        entry.level = level;
        if (syncDriver()) pushNow();
        emit();
      },
    };
  }

  function takeBack() {
    parked = null;
    if (snapshot.state === 'reconnecting' && pickWinner()) retryAtOnce();
    else resetStoppedState();
    if (pickWinner() && snapshot.state === 'idle' && !session) commit({ state: 'starting' });
    return kick();
  }

  // What a control that let go of the lights should say until it is told
  // otherwise: 'stopping' while the lights are still on their way back to the
  // card, then 'restored' (or the error). While another claim keeps the
  // session alive the card's own look is not back, so the ending is
  // 'handed-over' and says nothing about restoring.
  function endingStatus() {
    if (claims.size > 0) return { state: 'handed-over', active: false, released: true, delivered: false, error: null, restored: false };
    const busy = ['starting', 'live', 'reconnecting', 'stopping'].includes(snapshot.state) || session || graceTimer !== null || winding;
    if (busy) return { state: 'stopping', active: false, released: true, delivered: false, error: null, restored: null };
    if (snapshot.state === 'error') return { state: 'error', active: false, released: true, delivered: false, error: snapshot.error, restored: false };
    if (snapshot.state === 'stood-down') return { state: 'superseded', active: false, released: true, delivered: false, error: snapshot.error, restored: false, ...(snapshot.otherWindow ? { otherWindow: true } : {}) };
    return { state: 'restored', active: false, released: true, delivered: false, error: null, restored: true };
  }

  // Stops reporting the ending of a released claim (its control went away).
  function forget(id) {
    if (claims.has(id)) return;
    tails.delete(id);
    statusCache.delete(id);
  }

  function statusFor(id) {
    const entry = claims.get(id);
    if (!entry && !tails.has(id)) { statusCache.delete(id); return null; }
    let next;
    if (!entry) {
      next = endingStatus();
    } else if (parked && parked.driver === id) {
      next = { state: 'superseded', active: false, delivered: false, error: parked.error, restored: null };
    } else if (snapshot.driver !== id) {
      next = { state: 'waiting', active: false };
    } else {
      let state = STATUS_STATE[snapshot.state] || 'starting';
      let delivered = snapshot.delivered;
      // This claim wants another card or project than the live session has.
      if (snapshot.state === 'live' && sessionKey && sessionKey !== keyOf(entry)) { state = 'starting'; delivered = false; }
      // How long a live stream has gone without a delivered frame, or 0.
      const stalledMs = state === 'live' && delivered !== true ? snapshot.stalledMs : 0;
      next = {
        state, active: state === 'live', delivered, error: snapshot.error, restored: snapshot.restored, stalledMs,
        ...(state === 'superseded' && snapshot.otherWindow ? { otherWindow: true } : {}),
      };
    }
    const previous = statusCache.get(id);
    if (previous && Object.keys(next).length === Object.keys(previous).length
        && Object.keys(next).every(field => previous[field] === next[field])) return previous;
    statusCache.set(id, next);
    return next;
  }

  // Lets go of the lights on purpose: the session stops (the card's own look
  // resumes) and the claims stay, parked, until the next claim() or takeBack().
  function suspend(reason = 'suspend') {
    cancelGrace();
    clearHiddenTimer();
    forgetRetry();
    parked = { reason, driver: snapshot.driver, error: letGoError(reason) };
    return enqueue(async () => {
      winding = false;
      if (session) await stopSession();
      dropSession();
      commit({ state: 'idle', driver: null, delivered: false, error: null, restored: null });
      emit();
    });
  }

  // The screen the owner is looking at. Claims for other screens park (the
  // session stops and the card plays its own look) and resume when their
  // screen is in front again.
  function setFrontScreen(name) {
    const next = name ? String(name) : null;
    if (next === frontScreen) return;
    frontScreen = next;
    syncDriver();
    if (snapshot.state === 'reconnecting' && !session) retryAtOnce();
    pushNow();
    emit();
    void kick();
  }

  // Ask for the permission ahead of the first claim. Sends nothing to the lights.
  function prewarm({ host = '' } = {}) {
    const last = prewarmAt.get(host);
    if (last !== undefined && now() - last < permissionFreshMs) return Promise.resolve();
    prewarmAt.set(host, now());
    return permissionFor(host).catch(() => {});
  }

  function clearHiddenTimer() {
    if (hiddenTimer !== null) { clearTimeoutImpl(hiddenTimer); hiddenTimer = null; }
  }
  // Nobody is looking: after a few minutes hidden the lights are let go.
  function armHiddenTimer() {
    if (!visibility || hiddenTimer !== null || !visibility.isHidden() || snapshot.state !== 'live') return;
    hiddenTimer = setTimeoutImpl(() => {
      hiddenTimer = null;
      if (visibility.isHidden() && (session || ['live', 'starting', 'reconnecting'].includes(snapshot.state))) void suspend('hidden');
    }, hiddenLetGoMs);
  }
  if (visibility) {
    visibility.subscribe(() => {
      if (visibility.isHidden()) armHiddenTimer();
      else clearHiddenTimer();
    });
  }

  const director = {
    claim,
    takeBack,
    suspend,
    prewarm,
    setFrontScreen,
    getFrontScreen: () => frontScreen,
    getState: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    statusFor,
    forget,
    // Resolves when the work queued so far has finished.
    whenSettled: () => chain,
  };
  registerLightsHolder({
    // Held only while a claim of the screen in front is the one driving.
    isHeld: () => ['starting', 'live', 'reconnecting'].includes(snapshot.state) && pickWinner() !== null,
    suspend,
  });
  return director;
}

let shared = null;
export function getLightsDirector() {
  if (!shared) {
    shared = createLightsDirector({
      createSession: options => createLeanLightsSession(options),
      ensurePermission: host => ensureLiveStreamPermission(host),
      reclaim: host => reclaimCardFrameStreams(host),
      visibility: typeof document === 'undefined' ? null : {
        isHidden: () => document.visibilityState === 'hidden',
        subscribe: listener => { document.addEventListener('visibilitychange', listener); return () => document.removeEventListener('visibilitychange', listener); },
      },
    });
  }
  return shared;
}

// The singleton, made on first use so importing this module costs nothing.
export const lightsDirector = {
  claim: options => getLightsDirector().claim(options),
  takeBack: () => getLightsDirector().takeBack(),
  setFrontScreen: name => getLightsDirector().setFrontScreen(name),
  getFrontScreen: () => getLightsDirector().getFrontScreen(),
  suspend: reason => getLightsDirector().suspend(reason),
  prewarm: options => getLightsDirector().prewarm(options),
  getState: () => getLightsDirector().getState(),
  subscribe: listener => getLightsDirector().subscribe(listener),
  statusFor: id => getLightsDirector().statusFor(id),
  forget: id => getLightsDirector().forget(id),
  whenSettled: () => getLightsDirector().whenSettled(),
};
