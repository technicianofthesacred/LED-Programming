// Footer: the name of the project the connected card plays, with a quiet
// "differs" mark when it is not the project open in Studio. Opens Card Home.
import { useCardProjectLink } from './useCardProjectLink.js';

const DIFFERS = new Set(['different-in-library', 'different-not-in-library', 'revision-differs', 'another-account', 'in-archive', 'removed-from-library', 'bench-with-project']);

export function CardProjectChip() {
  const { link } = useCardProjectLink();
  if (!link) return null;
  const differs = DIFFERS.has(link.state);
  const name = link.state === 'matches' ? link.line.replace(/ is on this card$/, '')
    : (link.state === 'different-in-library' || link.state === 'revision-differs' || link.state === 'in-archive') ? link.title
      : (link.state === 'different-not-in-library' || link.state === 'another-account' || link.state === 'removed-from-library' || link.state === 'copy-pending') ? link.cardName
        : (link.state === 'bench-with-project' || link.state === 'bench-starter') ? 'Strip-finding setup' : '';
  if (!name) return null;
  return (
    <button
      type="button"
      className={`sb-card-project${differs ? ' is-different' : ''}`}
      data-testid="card-project-chip"
      title={differs ? `The card plays ${name}, which is not the open project.` : `The card plays ${name}.`}
      onClick={() => { window.location.hash = '#screen=card&section=setup'; }}
    >
      <span>{name}</span>
      {differs && <em>differs</em>}
    </button>
  );
}
