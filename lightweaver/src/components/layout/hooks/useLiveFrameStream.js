import { useEffect, useRef, useSyncExternalStore } from 'react';
import { ensureLiveStreamPermission, getLightsDirector } from '../../../lib/lightsDirector.js';

export { ensureLiveStreamPermission };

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

let hookCount = 0;
const subscribeToLights = listener => getLightsDirector().subscribe(listener);

// While `running`, this control holds a claim on the lights: `getFrame(secondsSinceStart)`
// returns hex colours in the card's physical order, read fresh every tick, so
// a change shows at once. One session is shared by every control in this
// window (see lightsDirector.js), so switching from one to another changes the
// frame source without stopping the stream. Releasing the last claim
// releases the stream, and the card's own playback resumes by itself. Returns this control's status (or null).
//
// `level` ('screen', the default, or 'test') says how firmly this claim holds
// the lights: a test (the wiring marker, a pin count) beats a screen claim. It
// is read fresh, so changing it never re-claims.
export function useLiveFrameStream({ running, getFrame, host, cardId, projectId, level = 'screen', fps = LIVE_FPS }) {
  const id = useRef(null);
  if (id.current === null) id.current = `live-stream-${hookCount += 1}`;
  const selection = useRef({ host, cardId, projectId });
  selection.current = { host, cardId, projectId };
  const latest = useRef(getFrame);
  latest.current = getFrame;
  const levelRef = useRef(level);
  levelRef.current = level;
  const handle = useRef(null);
  // With a card connected and nothing running yet, get the permission ready so
  // the first claim does not wait for it. This sends nothing to the lights.
  useEffect(() => {
    if (running || !host) return;
    void getLightsDirector().prewarm({ host });
  }, [running, host]);
  useEffect(() => { handle.current?.setLevel(level); }, [level]);
  useEffect(() => {
    if (!running) return undefined;
    const claim = getLightsDirector().claim({
      id: id.current,
      level: levelRef.current,
      getFrame: seconds => latest.current(seconds),
      host: selection.current.host,
      cardId: selection.current.cardId,
      projectId: selection.current.projectId,
    });
    handle.current = claim;
    return () => { if (handle.current === claim) handle.current = null; claim.release(); };
    // Discovery may find the same card at another address. Keep the session
    // on its starting address while the paired card and project stay the same.
  }, [running, cardId, projectId]);
  return useSyncExternalStore(
    subscribeToLights,
    () => (running ? getLightsDirector().statusFor(id.current) : null),
    () => null,
  );
}
