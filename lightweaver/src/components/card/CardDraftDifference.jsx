import { LAYOUT_PINS_ROUTE } from '../../lib/cardDraftDifference.js';
import '../../styles/lw-card-difference.css';

// The mismatch landing for Save to card: what the card holds against what the
// draft would put there, and the one thing to do about it. Presentational only;
// the numbers come from lib/cardDraftDifference.js and the write stays in
// CardPushControl, passed in as children.
//
// `blocked` renders the "can't be saved yet" form: one sentence, one fix, and
// the raw validator list behind a Details disclosure.
export function CardDraftDifference({
  difference,
  blocked = false,
  backToPatterns = false,
  primaryClassName = 'btn primary lww-cta',
  details = null,
  children = null,
}) {
  if (blocked) {
    return (
      <div className="lw-draftdiff is-blocked" data-testid="card-draft-difference" data-state="blocked">
        <h3 className="lw-draftdiff-title">Your draft can’t be saved yet</h3>
        <p className="lw-draftdiff-sentence" data-testid="card-draft-problem">
          {difference?.problemSentence || 'Every strip needs a data pin and a place in the wiring order.'}
        </p>
        <a className={primaryClassName} href={LAYOUT_PINS_ROUTE} data-testid="card-draft-fix">Assign pins in Layout</a>
        {details}
      </div>
    );
  }
  const { sections, lights } = difference || {};
  const mismatch = Boolean(sections?.differs);
  return (
    <div className="lw-draftdiff" data-testid="card-draft-difference" data-state={mismatch ? 'mismatch' : 'ready'}>
      <div className="lw-draftdiff-head">
        <h3 className="lw-draftdiff-title">{mismatch ? 'The card and your draft don’t match' : 'Save this draft to the card'}</h3>
        {backToPatterns && <a className="lw-draftdiff-back" href="#screen=pattern">Back to Patterns</a>}
      </div>
      <dl className="lw-draftdiff-rows">
        <div className="lw-draftdiff-row">
          <dt>Sections</dt>
          <dd>
            {sections?.known
              ? (mismatch
                ? <><span>Card: <b>{sections.card}</b></span><span>Draft: <b>{sections.draft}</b></span></>
                : <span>Same on the card and in your draft: <b>{sections.draft}</b></span>)
              : <span className="is-quiet">Not compared yet</span>}
          </dd>
        </div>
        <div className="lw-draftdiff-row">
          <dt>Lights</dt>
          <dd><span>{lights?.text}</span></dd>
        </div>
      </dl>
      <p className="lw-draftdiff-note">Saving can interrupt playback. Required light checks stay in place.</p>
      {children}
    </div>
  );
}
