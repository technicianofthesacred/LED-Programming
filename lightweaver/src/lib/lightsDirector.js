import { createPatternLabPreviewSession } from './patternLabPreviewSession.js';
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
};
const SNAPSHOT_FIELDS = ['state', 'driver', 'delivered', 'error', 'restored'];

const keyOf = claim => `${claim.host || ''}|${claim.cardId || ''}|${claim.projectId || ''}`;
const sameFields = (a, b, fields) => fields.every(field => a[field] === b[field]);

export function createLightsDirector({
  createSession,
  ensurePermission = async () => false,
  reclaim = async () => {},
  fps = 18,
  releaseGraceMs = 400,
  permissionRenewMs = 40_000,
  setIntervalImpl = (...args) => setInterval(...args),
  clearIntervalImpl = (...args) => clearInterval(...args),
  setTimeoutImpl = (...args) => setTimeout(...args),
  clearTimeoutImpl = (...args) => clearTimeout(...args),
  now = () => Date.now(),
} = {}) {
  const claims = new Map();
  const listeners = new Set();
  const statusCache = new Map();
  let sequence = 0;
  let snapshot = Object.freeze({ state: 'idle', driver: null, delivered: false, error: null, restored: null });
  let session = null;
  let current = null; // the token of the running session
  let sessionKey = '';
  let pumpTimer = null;
  let renewTimer = null;
  let graceTimer = null;
  let winding = false; // the grace window has closed and the session is on its way out
  let chain = Promise.resolve();

  const emit = () => { for (const listener of [...listeners]) { try { listener(); } catch { /* a listener must not stop the others */ } } };
  function commit(patch) {
    const next = { ...snapshot, ...patch };
    if (sameFields(snapshot, next, SNAPSHOT_FIELDS)) return;
    snapshot = Object.freeze(next);
    emit();
  }
  const enqueue = work => { chain = chain.then(work).catch(() => {}); return chain; };

  function pickWinner() {
    let best = null;
    for (const claim of claims.values()) {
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
    if (!winner || !session || snapshot.state !== 'live') return;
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
      void Promise.resolve().then(() => ensurePermission(host)).catch(() => {});
    }, permissionRenewMs);
  }
  function cancelGrace() {
    if (graceTimer !== null) { clearTimeoutImpl(graceTimer); graceTimer = null; }
    winding = false;
  }

  function onSessionState(token, next) {
    if (token !== current || token.stopping) return;
    switch (next?.state) {
      case 'superseded':
        // Another window took the lights. Its stream is on the card now, so
        // nothing is restored from here.
        dropSession();
        commit({ state: 'stood-down', delivered: false, restored: false, error: new Error('Another Studio window took the lights') });
        break;
      case 'error':
        dropSession();
        commit({ state: 'error', delivered: false, restored: next.restored ?? null, error: next.error || new Error('The card did not take the live frames') });
        break;
      case 'restored':
      case 'stopped':
        // The session ended itself (delivery stopped). A reason rides along.
        dropSession();
        commit(next.error
          ? { state: 'error', delivered: false, restored: next.restored ?? null, error: next.error }
          : { state: 'idle', delivered: false, restored: next.restored ?? null, error: null });
        break;
      case 'live':
      case 'native-look':
        commit({ state: 'live', delivered: next.delivered === true });
        break;
      case 'starting':
      case 'stopping':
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
      commit({ state: 'idle', delivered: false, error: null, restored: status.restored ?? null });
    } catch (error) {
      dropSession();
      commit({ state: 'error', delivered: false, error, restored: false });
    } finally {
      winding = false;
    }
  }

  async function startSession(winner) {
    const key = keyOf(winner);
    commit({ state: 'starting', driver: winner.id, delivered: false, error: null, restored: null });
    const token = { stopping: false };
    try {
      // Other windows let go first, then the permission is in hand before the
      // session picks its route to the card. A live session of ours is never
      // reclaimed: this only runs when there is none.
      await reclaim(winner.host);
      await ensurePermission(winner.host);
      const driver = pickWinner();
      if (!driver || keyOf(driver) !== key) {
        // The claims moved on while we were asking. Let the loop decide again.
        commit({ state: 'idle', delivered: false });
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
      commit({ state: 'live', driver: pickWinner()?.id ?? null, delivered: status.delivered === true });
    } catch (error) {
      if (snapshot.state === 'stood-down' && current !== token) return;
      if (current === token || session) dropSession();
      commit({ state: 'error', delivered: false, restored: null, error });
    }
  }

  async function settle() {
    for (let round = 0; round < 8; round += 1) {
      const winner = pickWinner();
      if (!winner) return;
      if (snapshot.state === 'stood-down' || snapshot.state === 'error') return;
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
    if (snapshot.state === 'stood-down' || snapshot.state === 'error') {
      dropSession();
      commit({ state: 'idle', delivered: false, error: null, restored: null });
    }
  }

  function claim({ id, level = LIGHTS_LEVEL.screen, getFrame, host = '', cardId = '', projectId = '' } = {}) {
    if (id === undefined || id === null) throw new Error('A lights claim needs an id');
    const entry = { id, level, getFrame, host, cardId, projectId, seq: (sequence += 1), startedAt: now() };
    claims.set(id, entry);
    cancelGrace();
    // A claim made now is a deliberate act in this window, so it may take the
    // lights back after standing down or a failure.
    resetStoppedState();
    const changed = syncDriver();
    if (snapshot.state === 'idle' && !session) commit({ state: 'starting' });
    if (changed) pushNow();
    emit();
    void kick();
    return {
      release() {
        if (claims.get(id) !== entry) return;
        claims.delete(id);
        statusCache.delete(id);
        const moved = syncDriver();
        if (claims.size === 0) {
          if (snapshot.state === 'stood-down' || snapshot.state === 'error') {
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
    };
  }

  function takeBack() {
    resetStoppedState();
    if (claims.size && snapshot.state === 'idle' && !session) commit({ state: 'starting' });
    return kick();
  }

  function statusFor(id) {
    const entry = claims.get(id);
    if (!entry) { statusCache.delete(id); return null; }
    let next;
    if (snapshot.driver !== id) {
      next = { state: 'waiting', active: false };
    } else {
      let state = STATUS_STATE[snapshot.state] || 'starting';
      let delivered = snapshot.delivered;
      // This claim wants another card or project than the live session has.
      if (snapshot.state === 'live' && sessionKey && sessionKey !== keyOf(entry)) { state = 'starting'; delivered = false; }
      next = { state, active: state === 'live', delivered, error: snapshot.error, restored: snapshot.restored };
    }
    const previous = statusCache.get(id);
    if (previous && Object.keys(next).length === Object.keys(previous).length
        && Object.keys(next).every(field => previous[field] === next[field])) return previous;
    statusCache.set(id, next);
    return next;
  }

  return {
    claim,
    takeBack,
    getState: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    statusFor,
    // Resolves when the work queued so far has finished.
    whenSettled: () => chain,
  };
}

let shared = null;
export function getLightsDirector() {
  if (!shared) {
    shared = createLightsDirector({
      createSession: options => createPatternLabPreviewSession(options),
      ensurePermission: host => ensureLiveStreamPermission(host),
      reclaim: host => reclaimCardFrameStreams(host),
    });
  }
  return shared;
}

// The singleton, made on first use so importing this module costs nothing.
export const lightsDirector = {
  claim: options => getLightsDirector().claim(options),
  takeBack: () => getLightsDirector().takeBack(),
  getState: () => getLightsDirector().getState(),
  subscribe: listener => getLightsDirector().subscribe(listener),
  statusFor: id => getLightsDirector().statusFor(id),
  whenSettled: () => getLightsDirector().whenSettled(),
};
