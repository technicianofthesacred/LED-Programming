// The wall check against a real card: wires lib/wallCheck.js (pure) to the
// card's /api/status, /api/zones and /api/frame, directly or through the card
// page's bridge. A page served over HTTPS cannot fetch the card's plain HTTP
// address, so there the frame travels through the bridge as base64.
import { runWallCheck, frameReader } from './wallCheck.js';
import { readCardStatusEnvelope } from './cardPushClient.js';
import { cardHostToUrl } from './cardConnection.js';
import { sendCardBridgeRequest } from './cardBridge.js';

function throughBridge(transport) {
  if (transport === 'bridge') return true;
  if (transport === 'direct') return false;
  return typeof window !== 'undefined' && window.location?.protocol === 'https:';
}

function bridgeFrameReader(host) {
  return async (start, count) => {
    const reply = await sendCardBridgeRequest('frame', { start, count }, { host, timeoutMs: 5000, retryOnTimeout: false });
    const text = typeof reply?.frame === 'string' ? atob(reply.frame) : '';
    if (!text) throw new Error('The card page did not pass the frame on. Update the card, then try again.');
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i);
    return bytes;
  };
}

// Read-only, so no identity guard: a card that has just restarted after a
// save is still the card the check is about, and the status read pins it.
function zonesReader(host, bridge) {
  return async () => {
    if (bridge) return sendCardBridgeRequest('zones', {}, { host, timeoutMs: 5000, retryOnTimeout: false });
    const response = await fetch(`${cardHostToUrl(host)}/api/zones`, { cache: 'no-store' });
    if (!response.ok) throw new Error(`the card answered ${response.status} for its parts`);
    return response.json();
  };
}

export function runCardWallCheck({ host, transport, expectedConfig, expectedColours = null } = {}) {
  const bridge = throughBridge(transport);
  return runWallCheck({
    expectedConfig,
    expectedColours,
    readStatus: () => readCardStatusEnvelope({ host, transport }),
    readZones: zonesReader(host, bridge),
    readFrame: bridge ? bridgeFrameReader(host) : frameReader(host),
  });
}
