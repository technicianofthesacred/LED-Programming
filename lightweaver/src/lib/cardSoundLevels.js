/**
 * cardSoundLevels.js — sends the room's loudness to the connected card so shape
 * patterns that listen play from the wall as they do in the preview.
 *
 * The card takes three whole numbers, bass / mid / hi, 0..255 (capability
 * `soundLevels`; firmware LightweaverSoundLevels.h). It keeps the last packet for
 * 300 ms and eases to silence after that, so the pump keeps sending while it
 * runs and simply stops when it is told to. Nothing is stored on the card.
 *
 *  - Card-page bridge (the hosted Studio's usual route): postMessage type
 *    'levels' with { levels: [b, m, h] }, 30 Hz. The page relays it over its
 *    WebSocket (an HTTPS Studio cannot open ws:// itself).
 *  - Direct HTTP: POST /api/sound/levels {"l":[b,m,h]}, 10 Hz.
 *
 * Latest wins: only the newest levels are ever sent, never a queue, and a send
 * still in flight is never overtaken by a second one.
 */

export const SOUND_LEVELS_BRIDGE_HZ = 30;
export const SOUND_LEVELS_HTTP_HZ = 10;
export const SOUND_LEVELS_UPDATE_MESSAGE = 'Update this card to hear the room.';

export function cardHearsSound(capabilities) {
  return Number(capabilities?.soundLevels) >= 1;
}

const toByte = value => {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.round(Math.min(1, Math.max(0, number)) * 255);
};

/** {bass, mid, hi} (each 0..1) as the card's [b, m, h] bytes. */
export function levelsFromBands(bands) {
  return [toByte(bands?.bass), toByte(bands?.mid), toByte(bands?.hi)];
}

/**
 * @param {object} options
 * @param {'bridge'|'http'} options.transport
 * @param {(levels:number[]) => Promise<unknown>} options.send  one latest-wins send
 * @param {(error:Error) => void} [options.onError]  called once per run on the first failure
 * @param {Function} [options.setInterval] / [options.clearInterval]  injectable timers
 */
export function createSoundLevelsPump({
  transport = 'bridge',
  send,
  onError = () => {},
  setInterval: setTimer = globalThis.setInterval?.bind(globalThis),
  clearInterval: clearTimer = globalThis.clearInterval?.bind(globalThis),
} = {}) {
  const hz = transport === 'http' ? SOUND_LEVELS_HTTP_HZ : SOUND_LEVELS_BRIDGE_HZ;
  const intervalMs = Math.round(1000 / hz);
  let latest = [0, 0, 0];
  let timer = null;
  let inFlight = false;
  let reportedError = false;

  const dispatch = levels => {
    if (inFlight) return;
    inFlight = true;
    Promise.resolve()
      .then(() => send(levels))
      .catch(error => {
        if (reportedError) return;
        reportedError = true;
        onError(error);
      })
      .finally(() => { inFlight = false; });
  };

  return {
    transport,
    intervalMs,
    /** Record the newest levels. Sent on the next tick; older ones are dropped. */
    push(bands) { latest = levelsFromBands(bands); },
    start() {
      if (timer !== null) return;
      reportedError = false;
      timer = setTimer(() => dispatch(latest), intervalMs);
    },
    /** Stop sending. The card eases to silence by itself; one zero packet hurries it. */
    stop() {
      if (timer === null) return;
      clearTimer(timer);
      timer = null;
      latest = [0, 0, 0];
      inFlight = false;
      Promise.resolve().then(() => send([0, 0, 0])).catch(() => {});
    },
    get running() { return timer !== null; },
  };
}

/**
 * The one-send function for a connected card. `sendBridge(type, payload, opts)`
 * is sendCardBridgeRequest; `request(path, init)` is the active direct
 * transport authority's request (exact-write headers included).
 */
export function cardLevelsSender({ transport, host, sendBridge, request }) {
  if (transport === 'bridge') {
    return levels => sendBridge('levels', { levels }, { host, timeoutMs: 1500 });
  }
  return levels => request('/api/sound/levels', { method: 'POST', body: { l: levels } });
}
