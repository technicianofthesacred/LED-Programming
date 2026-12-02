// Three short facts about the card in front of the owner, printed in the
// Status header where the setup label used to sit. Wording and verdicts live in
// lib/cardHealthLine.js; this only reads the authorities that already exist.
import { useMemo } from 'react';
import { deriveCardHealthLine } from '../../lib/cardHealthLine.js';
import { useCardProjectLink } from '../../v3/useCardProjectLink.js';
import { useCloudLibrary } from '../../state/CloudLibraryContext.jsx';

function useSessionStatus() {
  try { return useCloudLibrary()?.session?.status || ''; } catch { return ''; }
}

export function useCardHealthFacts(firmwareStatus = null) {
  const { link } = useCardProjectLink();
  const sessionStatus = useSessionStatus();
  return useMemo(
    () => deriveCardHealthLine({ link, firmwareStatus, sessionStatus }),
    [link, firmwareStatus, sessionStatus],
  );
}

export function CardHealthLine({ facts }) {
  if (!facts?.length) return null;
  return (
    <ul className="card-health-line" data-testid="card-health-line" aria-label="Card health">
      {facts.map(fact => (
        <li key={fact.id} data-testid={`card-health-${fact.id}`} data-tone={fact.tone}>
          <span className="card-health-dot" aria-hidden="true" />
          {fact.text}
        </li>
      ))}
    </ul>
  );
}
