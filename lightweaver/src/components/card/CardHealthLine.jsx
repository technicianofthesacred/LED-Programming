// One compact line of three facts about the card in front of the owner.
// Wording and verdicts live in lib/cardHealthLine.js; this only reads the
// authorities that already exist and prints them.
import { useMemo } from 'react';
import { deriveCardHealthLine } from '../../lib/cardHealthLine.js';
import { useCardProjectLink } from '../../v3/useCardProjectLink.js';
import { useCloudLibrary } from '../../state/CloudLibraryContext.jsx';

function useSessionStatus() {
  try { return useCloudLibrary()?.session?.status || ''; } catch { return ''; }
}

export function CardHealthLine({ firmwareStatus = null }) {
  const { link } = useCardProjectLink();
  const sessionStatus = useSessionStatus();
  const facts = useMemo(
    () => deriveCardHealthLine({ link, firmwareStatus, sessionStatus }),
    [link, firmwareStatus, sessionStatus],
  );
  if (!facts.length) return null;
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
