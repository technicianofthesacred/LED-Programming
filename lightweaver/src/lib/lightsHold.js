// A window-wide fact for code that must not import the lights director: is a
// live frame stream of this window holding the lights right now? The director
// registers itself here when it is made. Card commands read it to decide
// whether to ask the card to drop the stream (they must not while it is held),
// and the deliberate "Stop lights" and "Recover lights" ask it to let go first.
let holder = null;

export function registerLightsHolder(next) {
  holder = next || null;
}

// True while this window's session is starting or live.
export function lightsHeld() {
  try { return Boolean(holder?.isHeld()); } catch { return false; }
}

// Lets go of the lights and keeps them let go until the next claim. Never throws.
export async function suspendLights(reason = 'suspend') {
  try { await holder?.suspend(reason); } catch { /* the caller's own command still runs */ }
}
