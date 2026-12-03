import { fetchCardMutation } from './cardTransport.js';
import { cardHostToUrl } from './cardConnection.js';

// Stop whatever the card is playing so a probe frame is actually visible. A card
// running its own pattern redraws continuously and paints straight over anything
// sent to it, which reads as a dead button. A card restart brings the saved
// pattern back, so a test that ends in a rollback needs no separate restore.
export async function stopCardPlayback(host) {
  try {
    await fetchCardMutation(`${cardHostToUrl(host)}/api/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify({ cancelStream: false, blackout: false, patternId: '' }),
    });
  } catch { /* a card that will not take the request will show the probe or not on its own */ }
}
