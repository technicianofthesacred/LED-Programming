// Save to card's step for comps with overlays (lib/compOverlayCardSave.js),
// kept out of app.jsx: ask the card what it can play, record what needs it,
// and say what happened. A recording that will not fit stops the save here,
// before anything is sent, with its sentence on screen.
import { readCardProjectEvidence } from '../lib/cardPushClient.js';
import { connectedCardCapabilities } from '../lib/cardCapabilityEvidence.js';
import { prepareCompOverlaySave } from '../lib/compOverlayRenderer.js';
import { showCompSaveNotice } from './compSaveNotice.js';

/**
 * Returns null when no comp has an overlay, else
 * `{ storedController, cardController, sentences, recorded }`.
 */
export async function prepareCompOverlaysForSave({ snapshot, compiledWiring, sectionTargets, cardLink, host }) {
  try {
    return await prepareCompOverlaySave({
      snapshot, compiledWiring, sectionTargets,
      capabilities: connectedCardCapabilities(cardLink),
      readCapabilities: async () => (await readCardProjectEvidence({ host, transport: cardLink?.transport }))?.capabilities,
    });
  } catch (error) {
    showCompSaveNotice([error?.code === 'comp-recording-too-big'
      ? error.message
      : 'Studio could not record the comp with its overlay, so nothing was sent. Try Save to card again.']);
    throw error;
  }
}

export { showCompSaveNotice };
