// Footer: the chip that names the connected card's project, and the "this is
// your card" summary it opens. The summary answers, in order: which card, which
// firmware, which project. It floats over the page, so it takes no layout, and
// it opens by itself only on the Card screens (once per card per boot per
// browser session); elsewhere the chip carries a quiet dot instead, because a
// floating box there covered panel buttons before.
//
// Project wording and actions come from useCardProjectLink; firmware state from
// the shell's footer firmware status; the one-click update is the existing
// flow (the shell's onStartUpdate). Nothing here re-derives any of them.
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { cardLinkReasonText, getCardLinkState, isCardLinkConnected, subscribeCardLink } from '../lib/cardLink.js';
import { cardSummaryAutoOpened, deriveCardSummary, markCardSummaryAutoOpened } from '../lib/cardSummary.js';
import { useCardProjectLink } from './useCardProjectLink.js';
import { useCardHomeName } from './useCardHomeName.js';

const DIFFERS = new Set(['different-in-library', 'different-not-in-library', 'revision-differs', 'another-account', 'in-archive', 'removed-from-library', 'bench-with-project']);

function chipName(link) {
  if (!link) return '';
  return link.state === 'matches' ? link.line.replace(/ is on this card(, but your latest changes are not)?$/, '')
    : (link.state === 'different-in-library' || link.state === 'revision-differs' || link.state === 'in-archive') ? link.title
      : (link.state === 'different-not-in-library' || link.state === 'another-account' || link.state === 'removed-from-library' || link.state === 'copy-pending') ? link.cardName
        : (link.state === 'bench-with-project' || link.state === 'bench-starter') ? 'Strip-finding setup' : '';
}

export function CardProjectChip({
  firmwareStatus = null,
  tooOld = false,
  onCardScreen = false,
  suppressAutoOpen = false,
  updateDismissed = false,
  onStartUpdate,
  onLater,
  onManageCards,
}) {
  const cardLink = useSyncExternalStore(subscribeCardLink, getCardLinkState, getCardLinkState);
  const { link, run, cardId: linkCardId } = useCardProjectLink();
  const homeName = useCardHomeName(cardLink);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const triggerRef = useRef(null);
  const autoOpenedRef = useRef(false);
  const popRef = useRef(null);
  const [place, setPlace] = useState({ bottom: 40, top: null, left: 8 });
  const popId = useId();

  const cardId = linkCardId || (tooOld ? String(cardLink?.expectedCard?.id || '') : '');
  const connected = isCardLinkConnected(cardLink);
  const bootId = cardLink?.readiness?.bootId || cardLink?.validatedBootId || '';
  const summary = deriveCardSummary({
    cardId,
    firmwareVersion: cardLink?.card?.firmwareVersion || cardLink?.readiness?.firmwareVersion || '',
    buildId: cardLink?.card?.buildId || '',
    firmwareStatus,
    cardName: homeName.ownName,
    tooOld,
    tooOldText: tooOld ? cardLinkReasonText(cardLink?.reason === 'firmware-too-old' ? 'firmware-too-old' : 'identity-missing') : '',
    link,
    updateDismissed,
    onCardScreen,
    alreadyAutoOpened: cardSummaryAutoOpened(cardId, bootId),
  });
  const visible = Boolean(cardId) && (connected || tooOld);

  // A narrow window has no spare room: the sheet would cover Card Home's own
  // buttons, so there the chip's dot stands in (the old update box did the same).
  const roomToOpen = typeof window === 'undefined' || !window.matchMedia
    || window.matchMedia('(min-width: 1024px)').matches;
  const shouldAutoOpen = visible && summary.autoOpen && roomToOpen && !suppressAutoOpen && !open;
  useEffect(() => {
    if (!shouldAutoOpen) return;
    // It appears on its own: focus stays where the owner was.
    markCardSummaryAutoOpened(cardId, bootId);
    autoOpenedRef.current = true;
    setOpen(true);
  }, [shouldAutoOpen, cardId, bootId]);
  // A sheet that opened by itself belongs to the Card screen: leaving it (or the
  // guide taking over) puts it away, so it never sits over another screen's
  // buttons. One the owner opened stays until they close it.
  useEffect(() => {
    if (!open || !autoOpenedRef.current) return;
    if (onCardScreen && !suppressAutoOpen) return;
    autoOpenedRef.current = false;
    setOpen(false);
    setMessage('');
  }, [open, onCardScreen, suppressAutoOpen]);

  const close = useCallback((returnFocus = false) => {
    setOpen(false);
    setMessage('');
    if (returnFocus) triggerRef.current?.focus();
  }, []);

  // Sit just above the footer so the chip itself is never covered, whatever
  // height the footer wraps to on a phone.
  useLayoutEffect(() => {
    if (!open) return undefined;
    const measure = () => {
      const trigger = triggerRef.current;
      const footer = trigger?.closest('footer');
      if (!trigger || !footer) return;
      const footerBox = footer.getBoundingClientRect();
      const triggerBox = trigger.getBoundingClientRect();
      const width = Math.min(380, window.innerWidth - 16);
      // On a phone the footer sits at the top of the screen: open below it.
      const below = footerBox.top < window.innerHeight / 2;
      setPlace({
        bottom: below ? null : Math.max(8, window.innerHeight - footerBox.top + 6),
        top: below ? footerBox.bottom + 6 : null,
        left: Math.max(8, Math.min(triggerBox.left, window.innerWidth - width - 8)),
      });
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = event => {
      if (event.key !== 'Escape') return;
      const inside = popRef.current?.contains(document.activeElement) || triggerRef.current === document.activeElement;
      event.preventDefault();
      close(inside);
    };
    const onPointer = event => {
      const target = event.target;
      if (popRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      close(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointer, true);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointer, true);
    };
  }, [open, close]);

  if (!visible) return null;

  const differs = link && DIFFERS.has(link.state);
  const projectName = chipName(link);
  // A named card shows its name; a differing project still says which project.
  const label = (homeName.named && !differs ? homeName.title : projectName) || summary.name;
  const toggle = () => {
    if (open) { close(false); return; }
    autoOpenedRef.current = false;
    setOpen(true);
    // Opened by the owner: move into the box so the keyboard follows.
    window.setTimeout(() => popRef.current?.focus(), 0);
  };

  const act = async action => {
    if (!action || busy) return;
    setBusy(true);
    setMessage('');
    try {
      let reported = false;
      const result = await run(action.id, { report: report => { if (report?.message) { reported = true; setMessage(report.message); } } });
      if (result && result.ok === false && result.reason && !reported) {
        setMessage('That did not finish. Nothing was replaced.');
      } else if (result?.ok !== false && !reported) {
        close(false);
      }
    } finally {
      setBusy(false);
    }
  };

  const startUpdate = () => { close(false); onStartUpdate?.(); };
  const projectIsPrimary = summary.primary === 'project';
  const firmware = summary.firmware;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`sb-card-project${differs ? ' is-different' : ''}${summary.dot ? ' has-dot' : ''}${open ? ' is-open' : ''}`}
        data-testid="card-project-chip"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popId : undefined}
        aria-label={`${label}${differs ? ', differs from the open project' : ''}${summary.dot ? '. Something needs you' : ''}. Card summary`}
        title={differs ? `The card plays ${label}, which is not the open project.` : `This is ${summary.name}. Open its summary.`}
        onClick={toggle}
      >
        <span>{label}</span>
        {differs && <em>differs</em>}
        {summary.dot && <i className="sb-card-dot" data-testid="card-summary-dot" aria-hidden="true" />}
      </button>
      {open && (
        <div
          ref={popRef}
          id={popId}
          className="card-summary"
          role="dialog"
          aria-modal="false"
          aria-label={`${summary.name} summary`}
          tabIndex={-1}
          data-testid="card-summary"
          style={place.top !== null
            ? { '--cs-top': `${place.top}px`, '--cs-left': `${place.left}px`, '--cs-max': `${window.innerHeight - place.top - 16}px` }
            : { '--cs-bottom': `${place.bottom}px`, '--cs-left': `${place.left}px`, '--cs-max': `${window.innerHeight - place.bottom - 16}px` }}
        >
          <div className="cs-card">
            <strong data-testid="card-summary-name">{summary.name}</strong>
            <span className="cs-id" data-testid="card-summary-id">{summary.cardId}</span>
          </div>

          <div className="cs-row" data-testid="card-summary-firmware" data-kind={firmware.kind}>
            <span className="cs-fw">{firmware.text}</span>
            {firmware.verdict && <span className={`cs-verdict is-${firmware.kind}`} data-testid="card-summary-firmware-verdict">{firmware.verdict}</span>}
          </div>

          {summary.project && (
            <div className="cs-row cs-project" data-testid="card-summary-project" data-state={summary.project.state}>
              <p>{summary.project.line}</p>
            </div>
          )}

          {(summary.project?.primary || summary.project?.secondary || summary.showUpdate) && (
            <div className="cs-actions">
              {summary.project?.primary && (
                <button type="button" className="btn primary" data-testid="card-summary-project-primary" disabled={busy} onClick={() => act(summary.project.primary)}>
                  {summary.project.primary.label}
                </button>
              )}
              {summary.showUpdate && (
                <button
                  type="button"
                  className={`btn${projectIsPrimary ? '' : ' primary'}`}
                  data-testid="card-summary-update"
                  onClick={startUpdate}
                >
                  Update card
                </button>
              )}
              {summary.project?.secondary && (
                <button type="button" className="cs-link" data-testid="card-summary-project-secondary" disabled={busy} onClick={() => act(summary.project.secondary)}>
                  {summary.project.secondary.label}
                </button>
              )}
              {summary.showLater && (
                <button type="button" className="cs-link" data-testid="card-summary-later" onClick={() => { close(false); onLater?.(); }}>
                  Later
                </button>
              )}
            </div>
          )}
          {message && <p className="cs-message" role="status">{message}</p>}

          {onManageCards && (
            <div className="cs-foot">
              <button type="button" className="cs-link" data-testid="card-summary-manage" onClick={() => { close(false); onManageCards(); }}>
                Manage cards
              </button>
            </div>
          )}
        </div>
      )}
    </>
  );
}
