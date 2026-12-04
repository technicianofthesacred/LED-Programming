import { useEffect, useMemo, useState } from 'react';
import { useProject } from '../../../state/ProjectContext.jsx';
import { wiringGuardFor } from '../../../lib/cardWiringMatch.js';
import { openCardFlow } from '../../../lib/cardFlowEntry.js';

// Guards the streams that light the wall (Check wiring, pin tests, walks, live
// looks). Their frames are laid out for the project's current wiring, so a card
// that still holds earlier wiring would show them on the wrong LEDs. The frames
// here are in physical order, so only pins and the LEDs on each pin can move
// them (lib/cardWiringMatch.js). A card whose outputs are not read yet never
// blocks. `card` is a useCardStatus() result; its polled status is the source.
export function useCardWiringGuard(card, { order = 'physical' } = {}) {
  const { compiledWiring, projectId } = useProject();
  const cardId = card?.status?.cardId || '';
  const cardOutputs = card?.connected && Array.isArray(card.status?.outputs) ? card.status.outputs : null;
  const projectOutputs = compiledWiring?.ok && Array.isArray(compiledWiring.outputs) ? compiledWiring.outputs : null;
  const guard = useMemo(
    () => wiringGuardFor(order, cardOutputs, projectOutputs),
    [order, JSON.stringify(cardOutputs), JSON.stringify(projectOutputs)], // eslint-disable-line react-hooks/exhaustive-deps
  );
  // "Test anyway" holds for this exact difference only; any change to either
  // side's wiring asks again.
  const [allowedFor, setAllowedFor] = useState('');
  const [tried, setTried] = useState(false);
  useEffect(() => { setAllowedFor(''); setTried(false); }, [projectId, cardId]);
  useEffect(() => { if (!guard.blocks) setTried(false); }, [guard.blocks]);
  const blocked = guard.blocks && allowedFor !== guard.sentence;
  return {
    ...guard,
    blocked,
    noteTry: () => setTried(true),
    allow: () => setAllowedFor(guard.sentence),
    // The line shows once something wanted the lights and was held back.
    showLine: wanted => blocked && (tried || Boolean(wanted)),
  };
}

// One line: what differs, the way to fix it, and a quiet way past it.
export function CardWiringDiffersLine({ guard }) {
  return (
    <p className="lyr-wire-differs" data-testid="wiring-card-differs" role="status">
      <span>{guard.sentence}</span>
      <button type="button" className="btn primary" data-testid="wiring-card-save"
              onClick={() => openCardFlow('install-project', { startProjectInstall: true })}>Save to card</button>
      <button type="button" className="lyr-link-quiet" data-testid="wiring-card-anyway" onClick={guard.allow}>Test anyway</button>
    </p>
  );
}
