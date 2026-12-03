import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { getFirstInstallState, resetFirstInstallState, setFirstInstallState, subscribeFirstInstallState } from '../../lib/firstInstallState.js';
import { useFirstSaveApplies } from './FirstSaveOrFind.jsx';
import { getCardLinkState, subscribeCardLink } from '../../lib/cardLink.js';
import { classifyCardReadiness } from '../../lib/cardReadiness.js';
import { useProject } from '../../state/ProjectContext.jsx';
import { normalizePatchBoard } from '../../lib/patchBoard.js';
import { CardPushControl } from '../layout/shared/CardPushControl.jsx';
import { layoutInstallController } from '../../lib/installController.js';
import { BlankCardFirstInstall } from './BlankCardFirstInstall.jsx';
import { WireHoverDescription } from '../layout/shared/WireHoverDescription.jsx';
import { WiringPreflight } from '../layout/wire/WiringPreflight.jsx';
import { evaluateCardInstallGate, readCardAccessLevel, readCardCommissioningVerification } from '../../lib/cardInstallGate.js';
import { STRIP_DISCOVERY_BLANK_MESSAGE, STRIP_DISCOVERY_LABEL, STRIP_DISCOVERY_ROUTE, needsStripDiscovery } from '../../lib/cardAction.js';
import { BENCH_PROJECT_ID } from '../../lib/benchConfig.js';
import { useCardProjectLink } from '../../v3/useCardProjectLink.js';
import { freshJourneyEvidence } from '../../lib/cardJourneyEvidence.js';
import { useCardJourneyEvidence } from '../../hooks/useSetupJourney.js';
import { deriveDraftDifference } from '../../lib/cardDraftDifference.js';
import { CardDraftDifference } from './CardDraftDifference.jsx';
import '../../styles/lw-wire.css';

// Guided find-strips / finish-wire / LED check / color-order / install flow.
// Extracted from Test & Install so Card Home can render the same action later.
// CardPushControl stays the only project-write implementation.
export function CardInstallAction({
  connected,
  cardHost,
  onEditInWire,
  onAdjustBoundary,
  onAdjustOutput,
  mutationError = '',
  // True while the Setup ladder above is already offering the page's primary
  // action. Card Home renders three surfaces that each believe they own the
  // next step; only one may wear the primary style at a time, and the ladder
  // wins because it is the only one that knows which phase the owner is in.
  yieldPrimary = false,
  // Render, but as a secondary control: the page's primary lives elsewhere
  // (the ready banner's Open Patterns on a finished card).
  demote = false,
  // In the status row's door slot: no heading, no module chrome — the
  // control itself is the door. Light-test controls still render beneath it.
  compact = false,
  // Card Home's lights step (Find my strips, way in 1): render only the
  // blank-card first save and its light check, and nothing when they do not
  // apply. The caller shows Find my strips instead.
  firstSaveOnly = false,
}) {
  // `cta` is the class every headline button in this component uses. Kept as
  // one binding so a future branch cannot forget the rule.
  const cta = yieldPrimary || demote ? 'btn lww-cta' : 'btn primary lww-cta';
  // Names the project the card plays (lib/cardProjectLink.js), where this used to say "a different project".
  const { link: projectLink } = useCardProjectLink();
  const {
    wiring, updateWiring, compiledWiring, patchBoard,
    projectId, projectName, standaloneController, strips, symmetry,
  } = useProject();
  // Compiled wiring supplies the physical GPIO/segment geometry. The saved
  // patch board supplies each section's playback and stable patch identity;
  // rebuilding patches from runs loses both and makes every saved mix Aurora.
  const cardTransportBoard = useMemo(() => normalizePatchBoard(patchBoard, strips), [patchBoard, strips]);
  // Same body as Patterns' Save to card: the project's default look first
  // (lib/installController.js).
  const installController = useMemo(
    () => layoutInstallController(standaloneController, compiledWiring.outputs),
    [standaloneController, compiledWiring.outputs],
  );

  const stripIds = new Set(strips.map(strip => strip.id));
  const mappedStripIds = new Set(wiring.runs.filter(run => run.type === 'strip' && stripIds.has(run.source.stripId)).map(run => run.source.stripId));
  const mappingCoversEveryStrip = mappedStripIds.size === stripIds.size
    && !wiring.runs.some(run => run.type === 'strip' && !stripIds.has(run.source.stripId));
  const mappingReady = compiledWiring.ok && mappingCoversEveryStrip;
  const needsLayoutFinish = patchBoard?.dataWireCountNeedsReview || !mappingReady;
  const layoutFinishReason = patchBoard?.dataWireCountNeedsReview
    ? 'Confirm each strip’s GPIO in Layout before saving to the card.'
    : 'Every strip needs a GPIO and a place in the wiring order before saving to the card.';
  // Shared with the Playlist install gate so the two screens can never
  // disagree about what counts as a commissioned card (src/lib/cardInstallGate.js).
  const commissioning = readCardCommissioningVerification({ wiring, standaloneController });
  const commissioningVerified = commissioning.verified;
  // What the card itself reports it is holding. LayoutScreen passes only
  // `connected`/`cardHost`, so the readiness evidence is read from the shared
  // card link here rather than threaded through a file this panel does not own.
  const cardLink = useSyncExternalStore(subscribeCardLink, getCardLinkState, getCardLinkState);
  const cardReadinessState = cardLink.readiness
    ? classifyCardReadiness(cardLink.readiness, { expectedCard: cardLink.expectedCard }).state
    : (cardLink.cardBlank === true ? 'blank' : '');
  const cardAccess = readCardAccessLevel(
    cardReadinessState === 'blank' ? 'blank' : 'ready',
    cardLink.card,
    cardLink.readiness,
  );
  // This push always sends allowLayoutChange, so it is the wiring-affecting
  // case the gate exists for. It deliberately does not require a live ambient
  // link: pushConfigToCard runs its own discovery and can fall back to the
  // bounded installer handoff for the exact paired card. cardAccess is still
  // stated at its single source, so this screen cannot drift from the ones that
  // do check the link.
  const installGate = evaluateCardInstallGate({
    cardAccess,
    wiringAffecting: true,
    // Valid mapped wiring can enter CardPushControl's staged transaction even
    // before it has its final verification flags. The card keeps its working
    // setup until that control's real-light confirmation succeeds.
    wiringSendReady: compiledWiring.ok,
    commissioningVerified,
    // CardPushControl owns the card's staged wiring transaction and does not
    // commit it until the owner confirms the real lights there.
    stagedWiringConfirmation: true,
    requiresLiveLink: false,
  });
  useEffect(() => {
    // Verification auto-locks the wiring. Safe from looping: changeKind null
    // plus an unchanged wiring fingerprint (locked is excluded from it) means
    // locking never invalidates the verification it depends on.
    if (!commissioningVerified || !compiledWiring.ok || wiring.locked) return;
    updateWiring(draft => { draft.locked = true; }, { changeKind: null });
  }, [commissioningVerified, compiledWiring.ok, wiring.locked, updateWiring]);
  // The LED check below lights real LEDs, which means 'frame' messages, which
  // the bridge refuses while the card reports playbackReady=false. A card with
  // no project always reports exactly that — so offering the check here is
  // offering a button that cannot work, and the install it gates cannot be
  // reached any other way. Send those cards to discovery instead.
  //
  // A bench card is NOT sent there. It is Ready, it lights LEDs, and the whole
  // point of the bench config is to be replaced: this branch owns the install
  // CTA, so routing a bench card back to discovery would close the only exit
  // discovery has and loop the owner between the two screens forever.
  const cardNeedsStripDiscovery = needsStripDiscovery({ readinessState: cardReadinessState });
  const openStripDiscovery = () => { window.location.hash = STRIP_DISCOVERY_ROUTE; };
  // Way in 1 or 2 of Find my strips: one rule, shared with Card Home.
  const firstSaveApplies = useFirstSaveApplies();
  const cardRoute = typeof window !== 'undefined'
    ? new URLSearchParams(window.location.hash.slice(1))
    : new URLSearchParams();
  const continueToPatterns = cardRoute.get('next') === 'patterns';
  // Holds the blank-card panel on screen from the first-install click until it
  // has finished. Without it the card stops reading blank mid-install, the
  // ordinary install control below mounts, and next=patterns auto-starts a
  // second install of the same project as a wiring candidate (practice card,
  // tests/blank-card-first-install.spec.ts).
  // Shared across every install panel and every rebuild of one (lib/firstInstallState.js).
  const firstInstallState = useSyncExternalStore(subscribeFirstInstallState, getFirstInstallState, getFirstInstallState);
  const firstInstall = firstInstallState.phase;
  const setFirstInstall = phase => setFirstInstallState({ phase });
  // Once the card no longer reads blank, a finished first install hands the
  // panel back to the ordinary branches (it then reads as installed).
  useEffect(() => {
    // Reset the whole state, not only the phase: its "Installed on card"
    // message otherwise reappears on the next blank card, a success for a card
    // that holds nothing (real card, Studio 2666, 2026-11-23).
    if (firstInstall === 'done' && !cardNeedsStripDiscovery) resetFirstInstallState();
  }, [firstInstall, cardNeedsStripDiscovery]);
  // A failed first install whose write landed anyway (the read-back timed out,
  // say): once the card answers as something other than blank, the blank
  // panel must go, or its Save to card would push factory-blank at a card that
  // is no longer blank and be refused. It hands over WITHOUT next=patterns, so
  // the ordinary install control does not auto-start a second write.
  useEffect(() => {
    if (firstInstall !== 'failed' || !cardReadinessState || cardReadinessState === 'blank') return;
    if (continueToPatterns) {
      const route = new URLSearchParams(window.location.hash.slice(1));
      route.delete('next');
      window.location.hash = '#' + route.toString();
    }
    resetFirstInstallState();
  }, [firstInstall, cardReadinessState, continueToPatterns]);
  // The state belongs to one card: pairing another card starts clean.
  const pairedCardId = cardLink.card?.cardId || cardLink.expectedCard?.id || '';
  useEffect(() => {
    if (firstInstallState.cardId && pairedCardId && pairedCardId !== firstInstallState.cardId) resetFirstInstallState();
  }, [firstInstallState.cardId, pairedCardId]);
  const resumeCandidate = continueToPatterns && cardRoute.get('resume') === 'candidate';
  const installerSetup = cardRoute.get('installer') === '1';
  const installTaskOpen = cardRoute.get('task') === 'install-project';
  const cardProjectId = String(cardLink.readiness?.projectId || cardLink.readiness?.piece?.id || '').trim();
  // The temporary find-my-strips setup is Studio's own scaffolding, not an
  // owner's project: replacing it is the whole point of saving after a light
  // check, so it needs no "this card holds a different project" question
  // (simpler-journeys C4). A real other project still asks.
  const cardHoldsTemporarySetup = cardProjectId === BENCH_PROJECT_ID;
  const replaceProjectIntent = continueToPatterns
    && (cardRoute.get('replace') === 'project' || cardHoldsTemporarySetup);
  const differentProjectOnCard = Boolean(cardLink.card?.id && cardLink.readiness?.cardId === cardLink.card.id
    && cardProjectId && projectId && cardProjectId !== projectId && !cardHoldsTemporarySetup);
  const openProjectReplacement = () => {
    window.location.hash = `#screen=card&section=setup&task=install-project&next=patterns&replace=project${installerSetup ? '&installer=1' : ''}`;
  };

  const installedOutputs = cardLink.readiness?.outputs;
  const comparableOutputs = ['connected-direct', 'connected-bridge'].includes(cardLink.state)
    && cardLink.readiness?.cardId === cardLink.card?.id && Boolean(cardLink.readiness?.bootId)
    && Array.isArray(installedOutputs) && installedOutputs.length > 0
    && installedOutputs.every(output => Number.isInteger(output.pin) && Number.isInteger(output.pixels));
  // The card's own zones come from the shared journey evidence (one read per
  // card and boot, made by the journey refresh every screen already runs), the
  // same source Patterns uses. No request of this panel's own.
  const journeyEvidence = useCardJourneyEvidence();
  const cardZones = useMemo(() => {
    if (!comparableOutputs) return null;
    const fresh = freshJourneyEvidence(journeyEvidence, cardLink);
    return Array.isArray(fresh?.zones) ? fresh.zones : null;
  }, [comparableOutputs, journeyEvidence, cardLink]);
  const draftDifference = useMemo(() => deriveDraftDifference({
    strips,
    patchBoard,
    wiring,
    compiledWiring,
    symmetry,
    installedOutputs: comparableOutputs ? installedOutputs : null,
    capabilities: cardLink.readiness?.capabilities || null,
    zones: cardZones,
    mappedStripCount: mappedStripIds.size,
    dataWireCountNeedsReview: Boolean(patchBoard?.dataWireCountNeedsReview),
  }), [strips, patchBoard, wiring, compiledWiring, symmetry, comparableOutputs, installedOutputs, cardLink.readiness?.capabilities, cardZones, mappedStripIds.size]);
  const saveDifference = draftDifference.lights.text;

  if (firstSaveOnly && !firstSaveApplies) return null;

  // The full Check-and-install surface stands down while Setup owns the next
  // step. The compact Status door does not: Save to card is the one write
  // on that row, including when the open project and the card disagree.
  if (yieldPrimary && !installTaskOpen && !compact && !firstSaveOnly) return null;
  // A blank card cannot accept this project's ordinary save yet. Its one
  // truthful next step is the discovery action already rendered by Setup;
  // a compact Save to card beside it would be a second, unusable primary.
  if (compact && cardNeedsStripDiscovery) return null;

  // The difference landing owns the summary (and its testid) on the two
  // branches below; every other branch keeps the one-line summary.
  const landsOnDifference = !compact && !firstSaveOnly && !(differentProjectOnCard && !replaceProjectIntent)
    && firstInstall !== 'checking' && firstInstall !== 'done'
    && !cardNeedsStripDiscovery && (needsLayoutFinish || !firstInstall);
  const showSummaryLine = !firstSaveOnly && !landsOnDifference;

  return (
    <WireHoverDescription className={compact ? `lww-flow is-compact${installTaskOpen ? ' is-task-open' : ''}` : 'lww-flow'} data-testid="commissioning-step" aria-label="Check and install on this card">
      {/* This surface used to begin with a bare button sitting directly under
          the ladder's last phase description, so "Start LED check" read as
          that phase's button and was not. It is its own thing and says so.
          In the status row it is one door among three and needs no heading. */}
      {showSummaryLine && <p className="lww-flow-message" data-testid="card-save-summary">Save to card: {saveDifference}. This saves your draft to the card and can interrupt playback. Required light checks remain in place.</p>}
      {!compact && !firstSaveOnly && !landsOnDifference && <h2 className="lww-flow-heading">Check and install on this card</h2>}
      {compact && needsLayoutFinish ? (
        <>
          <p className="lww-flow-message" data-testid="layout-finish-reason">{layoutFinishReason}</p>
          <button
            type="button"
            className={cta}
            data-testid="layout-finish-before-save"
            onClick={onEditInWire}
          >Finish Layout</button>
        </>
      ) : differentProjectOnCard && !replaceProjectIntent ? (
        <>
          {!compact && <p className="lww-flow-message" data-testid="card-different-project">{(projectLink?.line || 'This card plays a different project').replace(/\.$/, '')}. Saving the open Studio project replaces it on this exact card.</p>}
          <button type="button" className={cta} data-testid="replace-card-project" onClick={openProjectReplacement}>
            Save to card
          </button>
        </>
      ) : compact ? (
        <CardPushControl
          connected={connected}
          yieldPrimary={yieldPrimary || demote}
          actionLabel="Save to card"
          board={cardTransportBoard}
          compiledWiring={compiledWiring}
          strips={strips}
          projectId={projectId}
          projectName={projectName}
          standaloneController={installController}
          disabled={!installGate.allowed}
        />
      ) : firstInstall === 'checking' ? (
        // The check itself is FirstInstallCheckSheet, one app-level sheet.
        <p className="lww-flow-message" role="status" data-testid="blank-card-checking">Checking the lights.</p>
      ) : firstInstall === 'done' ? (
        // Installed; never offer the blank-card save again on a card that is no
        // longer blank (a second press would be refused as a false failure).
        <p className="lww-flow-message" role="status" data-testid="blank-card-installed">Installed on card. Next, check the lights.</p>
      ) : (cardNeedsStripDiscovery || firstInstall) && !needsLayoutFinish ? (
        // The draft's wiring is complete, so the blank card can take it as its
        // first project in one save (see BlankCardFirstInstall). Find my strips
        // stays here for an owner who does not know their strips yet.
        <>
          <h3 className="lww-flow-title">Put your project on this card.</h3>
          <BlankCardFirstInstall
            host={cardHost || cardLink.host}
            transport={cardLink.transport}
            board={cardTransportBoard}
            controller={installController}
            className={cta}
            onStart={() => setFirstInstall('running')}
            onSettled={ok => {
              // A failed first install keeps the hold (phase 'failed'): the owner
              // sees why, and no other install control writes again on its own.
              // A finished first install runs the light check next (way in 1);
              // the check hands on to Patterns.
              setFirstInstall(ok ? 'checking' : 'failed');
            }}
          />
          <button
            type="button"
            className="btn btn-ghost"
            data-testid="wire-find-strips"
            title="Open strip discovery, which sets the card up once and then counts each strip with its own LEDs."
            data-tooltip="Open strip discovery, which sets the card up once and then counts each strip with its own LEDs."
            onClick={openStripDiscovery}
          >{STRIP_DISCOVERY_LABEL}</button>
        </>
      ) : cardNeedsStripDiscovery ? (
        <>
          <h3 className="lww-flow-title">Find this card&rsquo;s strips first</h3>
          <p className="lww-flow-message" data-testid="wire-blank-card-message">{STRIP_DISCOVERY_BLANK_MESSAGE}</p>
          <button
            type="button"
            className={cta}
            data-testid="wire-find-strips"
            title="Open strip discovery, which sets the card up once and then counts each strip with its own LEDs."
            data-tooltip="Open strip discovery, which sets the card up once and then counts each strip with its own LEDs."
            onClick={openStripDiscovery}
          >{STRIP_DISCOVERY_LABEL}</button>
        </>
      ) : needsLayoutFinish ? (
        <CardDraftDifference
          blocked
          difference={draftDifference}
          primaryClassName={cta}
          details={(compiledWiring.errors?.length || mutationError) ? (
            <details className="lw-draftdiff-details" open={Boolean(mutationError)}>
              <summary>Details</summary>
              <WiringPreflight compiled={compiledWiring} mutationError={mutationError} />
            </details>
          ) : null}
        />
      ) : (
        <>
          <section className="lw-wire-finish">
            <CardDraftDifference difference={draftDifference} backToPatterns={continueToPatterns}>
            <CardPushControl
              connected={connected}
              yieldPrimary={yieldPrimary || demote}
              actionLabel="Save to card"
              board={cardTransportBoard}
              compiledWiring={compiledWiring}
              strips={strips}
              projectId={projectId}
              projectName={projectName}
              standaloneController={installController}
              disabled={!installGate.allowed}
              autoStart={continueToPatterns}
              resumeCandidate={resumeCandidate}
              installerSetup={installerSetup}
              replaceProjectIntent={replaceProjectIntent}
              onInstalled={continueToPatterns ? () => {
                window.location.hash = installerSetup ? '#screen=layout&mode=draw&installer=1&sheet=1' : '#screen=pattern';
              } : undefined}
            />
            </CardDraftDifference>
          </section>
        </>
      )}
    </WireHoverDescription>
  );
}
