import React, { useEffect, useRef } from 'react';
import { useProject } from '../state/ProjectContext.jsx';
import useLiveAudioBands from '../hooks/useLiveAudioBands.js';
import { sendCardBridgeRequest } from '../lib/cardBridge.js';
import { getActiveCardTransportAuthority } from '../lib/cardTransport.js';
import {
  SOUND_LEVELS_UPDATE_MESSAGE,
  cardHearsSound,
  cardLevelsSender,
  createSoundLevelsPump,
} from '../lib/cardSoundLevels.js';

const connectedCapabilities = cardLink => {
  const capabilities = cardLink?.readiness?.capabilities;
  return capabilities && typeof capabilities === 'object' ? capabilities : null;
};

/** True when a card is connected, reported what it can do, and cannot do `name`. */
export function cardLacksCapability(name, connected, cardLink) {
  if (!name || !connected || !cardLink?.readiness) return false;
  return !(Number(connectedCapabilities(cardLink)?.[name]) >= 1);
}

const MIC = (
  <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" /></svg>
);

/**
 * "Listen" in the Patterns header, shown when the open pattern answers to sound.
 * The microphone feeds the preview (ProjectContext audioBands) and, when a card
 * that reports `soundLevels` is connected, the same levels go to the wall:
 * 30 Hz over the card page, 10 Hz when Studio talks to the card directly.
 */
export default function ListenToggle({ pattern, connected, cardLink, cardHost }) {
  const { audioBands } = useProject() || {};
  const live = useLiveAudioBands();
  const pumpRef = useRef(null);
  const listens = Boolean(pattern?.listens);
  const hears = cardHearsSound(connectedCapabilities(cardLink));
  const transport = cardLink?.transport === 'bridge' ? 'bridge' : 'http';
  const pumping = live.listening && listens && connected && hears;

  // Leaving a pattern that does not listen turns the microphone off.
  useEffect(() => {
    if (!listens && live.listening) live.stop();
  }, [listens, live.listening, live.stop]);

  useEffect(() => {
    if (!pumping) return undefined;
    const send = cardLevelsSender({
      transport,
      host: cardHost,
      sendBridge: sendCardBridgeRequest,
      request: (path, init) => {
        const authority = getActiveCardTransportAuthority(cardHost);
        if (!authority) return Promise.reject(new Error('No direct card connection.'));
        return authority.request(path, init);
      },
    });
    const pump = createSoundLevelsPump({ transport, send });
    pumpRef.current = pump;
    pump.start();
    return () => { pump.stop(); pumpRef.current = null; };
  }, [pumping, transport, cardHost]);

  useEffect(() => { pumpRef.current?.push(audioBands); }, [audioBands]);

  if (!listens) return null;
  const needsUpdate = live.listening && connected && cardLink?.readiness && !hears;
  // A card with its own microphone hears the room with no tab open. Listen
  // here still takes over while it runs.
  const cardListens = connected && cardLink?.readiness?.cardMic === 'listening';
  return (
    <>
      <button
        type="button"
        className="btn pm-listen"
        aria-pressed={live.listening}
        title={live.error || 'Let this pattern hear the room through this computer\'s microphone'}
        data-testid="pattern-listen"
        onClick={live.toggle}
      >{MIC}Listen</button>
      {live.error && <span className="pm-listen-note" role="status">{live.error}</span>}
      {!live.error && !live.listening && cardListens && <span className="pm-listen-note" role="status" data-testid="pattern-listen-card-mic">The card is listening through its own microphone.</span>}
      {!live.error && needsUpdate && <span className="pm-listen-note" role="status" data-testid="pattern-listen-update">{SOUND_LEVELS_UPDATE_MESSAGE}</span>}
    </>
  );
}
