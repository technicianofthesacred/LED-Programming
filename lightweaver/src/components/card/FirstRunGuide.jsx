// A short guide for a new computer: sign in, find the card, open its project.
// Shown only while this browser holds the untouched starter project and one of
// the three is still missing. Every step is a door to an action that exists
// elsewhere; nothing here gates anything. Wording lives in lib/firstRunGuide.js.
import { useEffect, useState, useSyncExternalStore } from 'react';
import { getCardLinkState, isCardLinkConnected, subscribeCardLink } from '../../lib/cardLink.js';
import { deriveFirstRunGuide, markFirstRunGuideDone, readFirstRunGuideDone } from '../../lib/firstRunGuide.js';
import { useCloudLibrary } from '../../state/CloudLibraryContext.jsx';
import { useProject } from '../../state/ProjectContext.jsx';
import { useCardProjectLink } from '../../v3/useCardProjectLink.js';

function useLibrarySafely() {
  try { return useCloudLibrary(); } catch { return null; }
}

function GuideBody({ onFindCard }) {
  const cardLink = useSyncExternalStore(subscribeCardLink, getCardLinkState, getCardLinkState);
  const library = useLibrarySafely();
  const { starterPending } = useProject();
  const { link, run } = useCardProjectLink();
  const [done, setDone] = useState(() => readFirstRunGuideDone());
  const [busy, setBusy] = useState(false);

  const guide = deriveFirstRunGuide({
    starterPending,
    signedIn: library?.session?.status === 'authenticated',
    cardAnswering: isCardLinkConnected(cardLink),
    cardProjectOpen: link?.state === 'matches',
    done,
  });

  // All three true: it has done its job, in this browser, for good.
  useEffect(() => {
    if (guide.complete && !done) { markFirstRunGuideDone(); setDone(true); }
  }, [guide.complete, done]);

  if (!guide.visible) return null;

  const dismiss = () => { markFirstRunGuideDone(); setDone(true); };
  const openProject = async () => {
    if (!link?.primary || busy) return;
    setBusy(true);
    try { await run(link.primary.id); } finally { setBusy(false); }
  };
  const doors = {
    'sign-in': library?.signIn ? () => library.signIn() : null,
    card: onFindCard || null,
    project: link?.primary ? openProject : null,
  };

  return (
    <section className="first-run-guide" data-testid="first-run-guide" aria-label="First time on this computer">
      <div className="first-run-guide-head">
        <h2>First time on this computer</h2>
        <button type="button" className="btn btn-ghost" data-testid="first-run-guide-dismiss" onClick={dismiss}>Not now</button>
      </div>
      <ol>
        {guide.steps.map(step => (
          <li key={step.id} data-testid={`first-run-${step.id}`} data-done={step.done ? 'true' : 'false'}>
            <span className="first-run-mark" aria-hidden="true">{step.done ? '✓' : ''}</span>
            <span className="first-run-text"><strong>{step.title}</strong> {step.text}</span>
            {!step.done && doors[step.id] && (
              <button type="button" className="btn" data-testid={`first-run-${step.id}-door`} disabled={busy} onClick={doors[step.id]}>
                {step.door}
              </button>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}

export function FirstRunGuide({ onFindCard = null }) {
  const { starterPending } = useProject();
  // Outside the starter state, or once put away, nothing else even mounts.
  if (starterPending !== true || readFirstRunGuideDone()) return null;
  return <GuideBody onFindCard={onFindCard} />;
}
