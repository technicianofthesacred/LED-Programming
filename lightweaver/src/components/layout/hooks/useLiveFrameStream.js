import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPatternLabPreviewSession } from '../../../lib/patternLabPreviewSession.js';
import { getActiveCardTransportAuthority } from '../../../lib/cardTransport.js';
import { canPushDirectlyToCard } from '../../../lib/cardConnection.js';

// A card reached directly (not through its own page) takes live frames only
// from a caller holding its owner permission, which lasts a minute. Without it
// the stream falls back to the card-page bridge, which a direct connection
// does not have, and nothing reaches the strip. Ask before starting and again
// while the stream runs. A page served over plain http streams over the card's
// own socket and needs none. Returns false when this connection needs none.
const PERMISSION_RENEW_MS = 40_000;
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

// One card shows one stream. Whoever owns it ('placed' look, 'wiring' marker or
// 'arrange', the artwork as it is)
// is held here, so ticking one control stands the other down.
let owner = null;
const listeners = new Set();
export function claimLiveStream(who) {
  if (owner === who) return;
  owner = who;
  listeners.forEach(listener => listener());
}
export function releaseLiveStream(who) {
  if (owner !== who) return;
  owner = null;
  listeners.forEach(listener => listener());
}
export function useLiveStreamOwner() {
  return useSyncExternalStore(
    listener => { listeners.add(listener); return () => listeners.delete(listener); },
    () => owner,
    () => null,
  );
}

export const LIVE_FPS = 18;

// Every stop is awaited before the next start, across both owners, so the
// card's own look is back before another stream takes the lights.
let transition = Promise.resolve();

// While `running`, stream frames to the card: `getFrame(secondsSinceStart)`
// returns hex colours in the card's physical order, read fresh every tick, so
// a change shows at once. Stopping (running goes false, or the screen
// unmounts) puts the card's own look back, through the same session Pattern
// Lab's live preview uses. Returns that session's status (or null).
export function useLiveFrameStream({ running, getFrame, host, cardId, projectId, fps = LIVE_FPS }) {
  const [status, setStatus] = useState(null);
  const selection = useRef({ host, cardId, projectId });
  selection.current = { host, cardId, projectId };
  const latest = useRef(getFrame);
  latest.current = getFrame;
  useEffect(() => {
    if (!running) return undefined;
    let cancelled = false;
    // A new run never inherits the last run's ending.
    setStatus({ state: 'starting' });
    const started = Date.now();
    const frameNow = () => latest.current((Date.now() - started) / 1000);
    const makeSession = () => createPatternLabPreviewSession({
      host: selection.current.host, fps,
      validateCurrent: () => selection.current.projectId === projectId && selection.current.cardId === cardId,
      onStateChange: next => { if (!cancelled) setStatus(next); },
    });
    let session = null;
    const timer = setInterval(() => { session?.push(frameNow()); }, Math.round(1000 / fps));
    const renew = setInterval(() => { void ensureLiveStreamPermission(selection.current.host).catch(() => {}); }, PERMISSION_RENEW_MS);
    void transition.then(async () => {
      if (cancelled) return;
      // The session picks its route to the card when it is made, so the
      // permission has to be in hand first.
      await ensureLiveStreamPermission(selection.current.host);
      if (cancelled) return;
      session = makeSession();
      await session.start(frameNow());
    }).catch(error => { if (!cancelled) setStatus({ ...(session?.status() || {}), state: 'error', error }); });
    return () => {
      clearInterval(timer);
      clearInterval(renew);
      cancelled = true;
      if (!session) { setStatus(null); return; }
      const ending = session;
      setStatus({ state: 'stopping' });
      transition = ending.stop('user').then(() => setStatus(ending.status()))
        .catch(error => setStatus({ ...ending.status(), state: 'error', error }));
    };
    // Discovery may find the same card at another address. Keep the session
    // on its starting address while the paired card and project stay the same.
  }, [running, cardId, projectId]);
  return status;
}
