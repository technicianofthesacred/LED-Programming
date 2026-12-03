import { useEffect, useRef, useSyncExternalStore } from 'react';
import { ensureLiveStreamPermission, getLightsDirector, LIGHTS_LEVEL } from '../../../lib/lightsDirector.js';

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
// frame source without stopping the stream. Releasing the last claim puts the
// card's own look back, through the same session Pattern Lab's live preview
// uses. Returns this control's status (or null).
export function useLiveFrameStream({ running, getFrame, host, cardId, projectId, fps = LIVE_FPS }) {
  const id = useRef(null);
  if (id.current === null) id.current = `live-stream-${hookCount += 1}`;
  const selection = useRef({ host, cardId, projectId });
  selection.current = { host, cardId, projectId };
  const latest = useRef(getFrame);
  latest.current = getFrame;
  useEffect(() => {
    if (!running) return undefined;
    const claim = getLightsDirector().claim({
      id: id.current,
      level: LIGHTS_LEVEL.screen,
      getFrame: seconds => latest.current(seconds),
      host: selection.current.host,
      cardId: selection.current.cardId,
      projectId: selection.current.projectId,
    });
    return () => claim.release();
    // Discovery may find the same card at another address. Keep the session
    // on its starting address while the paired card and project stay the same.
  }, [running, cardId, projectId]);
  return useSyncExternalStore(
    subscribeToLights,
    () => (running ? getLightsDirector().statusFor(id.current) : null),
    () => null,
  );
}
