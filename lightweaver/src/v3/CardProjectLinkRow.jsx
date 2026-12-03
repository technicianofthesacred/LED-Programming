// The one line, one primary and one quiet secondary that say how the open
// project relates to the project the card plays. Shown only when they differ
// (a matching card already has its status in the identity row, and a blank
// card has its own first-install flow). All wording is lib/cardProjectLink.js.
import { useState } from 'react';
import { useCardProjectLink } from './useCardProjectLink.js';

const QUIET_STATES = new Set(['matches', 'blank']);

export function CardProjectLinkRow() {
  const { link, run } = useCardProjectLink();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  // A matching card stays quiet, except to offer the online save and to say it worked.
  const quiet = !link || (QUIET_STATES.has(link.state) && !link.notInLibrary && !link.changesNotOnCard);
  if (quiet && !message) return null;
  if (quiet) {
    return (
      <div className="lw-card-link" data-testid="card-project-link" data-state={link?.state || 'matches'}>
        <p role="status" data-testid="card-project-link-saved">{message}</p>
      </div>
    );
  }

  const act = async action => {
    if (!action || busy) return;
    setBusy(true);
    setMessage('');
    try {
      let reported = false;
      const result = await run(action.id, { report: report => { if (report?.message) { reported = true; setMessage(report.message); } } });
      if (result && result.ok === false && result.reason && !reported) {
        setMessage('That did not finish. Nothing was replaced.');
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="lw-card-link" data-testid="card-project-link" data-state={link.state}>
      <p data-testid="card-project-link-line">{link.line}</p>
      {link.hint && <p data-testid="card-project-link-hint">{link.hint}</p>}
      {link.primary && (
        <button type="button" className="btn" data-testid="card-project-link-primary" disabled={busy} onClick={() => act(link.primary)}>
          {link.primary.label}
        </button>
      )}
      {link.secondary && (
        <button type="button" className="btn btn-ghost" data-testid="card-project-link-secondary" disabled={busy} onClick={() => act(link.secondary)}>
          {link.secondary.label}
        </button>
      )}
      {message && <p role="status">{message}</p>}
    </div>
  );
}
