import { useEffect, useReducer, useRef, useState } from 'react';
import { useOpenCardProject } from '../../../v3/CardPickup.jsx';
import { useProject } from '../../../state/ProjectContext.jsx';
import { useOptionalCloudLibrary } from '../../../state/CloudLibraryContext.jsx';
import { getActiveCardTransportAuthority, reacquireCardTransportAuthority } from '../../../lib/cardTransport.js';
import { cardConnectionOptionsFor } from '../../../lib/cardConnection.js';
import { LAYOUT_BACKUP_TOO_BIG_SENTENCE, writeCardLayoutBackup } from '../../../lib/cardLayoutBackup.js';
import { StackSectionLinks } from '../../patterns/StackSectionLink.jsx';
import { cardActionReducer, createCardActionState } from '../../../lib/cardAction.js';
import {
  getCardHostname,
  setCardHostname,
  pushConfigToCard,
  readCardProjectEvidence,
  readCardStatusEnvelope,
  buildCardConfigHandoffUrl,
  CardPushError,
  assignCardWiringIdentityForChange,
  assignExactCandidateWiringIdentity,
  cardConfigRequiresWiringTest,
  withCardReadRetry,
  CARD_READ_RETRY,
  CARD_SLOW_READ_MS,
} from '../../../lib/cardPushClient.js';
import {
  prepareCardDeployment,
  refreshCardDeploymentFingerprint,
  classifyCardDeploymentResume,
  cardStatusAsConfig,
  assertCardDeploymentPreflightIdentity,
  correlateCardDeploymentReadinessEvidence,
  isCardAlreadyCurrent,
  orchestrateCardDeploymentStart,
  waitForCardDeploymentVerification,
  verifyCardWiringTestOutputs,
  CARD_RESTART_WAIT_MS,
} from '../../../lib/cardDeployment.js';
import {
  activateAndWaitForCardWiring,
  confirmCardWiringCandidate,
  getCardWiringStatus,
  readCardWiringCandidateEvidence,
  rollbackCardWiringCandidate,
} from '../../../lib/cardWiringSafety.js';
import { openLocalCardPage } from '../../../lib/cardBridge.js';
import { isUncertainCardWriteFailure } from '../../../lib/cardTransientFailure.js';
import { readPersistedCardIdentity } from '../../../lib/cardIdentity.js';
import { installedByThisBrowser } from '../../../lib/projectLifecycle.js';
import { connectedCardConfigLimitBytes } from '../../../lib/cardCapabilityEvidence.js';
import { prepareCardStoragePayload } from '../../../lib/cardStoragePayload.js';
import { withStudioHardwareOperation } from '../../../lib/studioHardwareOperation.js';
import { acquireCardWriteLease } from '../../../lib/cardWriteLease.js';
import { clearCardProject } from '../../../lib/cardClearProject.js';
import { BENCH_PROJECT_ID } from '../../../lib/benchConfig.js';
import { setLightTestActivity } from '../../../lib/lightTestActivity.js';
import { mergeCardLooksIntoController, readCardLooksController } from '../../../lib/lookLossGuard.js';
import { getCardLinkState, noteCardCheckHold, noteCardCheckRelease, noteCardRestartPlanned, noteCardRestartSettled, reportCardStatusEnvelope } from '../../../lib/cardLink.js';
import { installRecordedMediaForRuntimePackage } from '../../../lib/cardRecordedMedia.js';
import { prepareCardDeploymentForComps } from '../../../lib/compOverlayCardSave.js';
import { prepareCompOverlaysForSave, showCompSaveNotice } from '../../../v3/compOverlaySave.js';
import { resolveShapeMapForProject } from '../../../lib/shapePatternNative.js';
import { cardSaveProject } from '../../../lib/cardSaveProject.js';
import { formatGpio } from '../../../lib/cardPinout.js';
import { recordInstallerWiringConfirmation } from '../../../lib/installerWiringSheet.js';
import { displayStripName } from '../../../lib/stripLabels.js';
import { InstallerSetupProgress } from '../../card/InstallerSetupProgress.jsx';
import { runCardWallCheck } from '../../../lib/wallCheckCard.js';

const LOCAL_BRIDGE_RECOVERY_REASONS = new Set([
  'mixed-content',
  'bridge-missing',
  'bridge-timeout',
  'bridge-post-failed',
]);

export function validateCardPushAttempt(attempt, projectLifecycle) {
  if (!attempt || attempt.revision !== projectLifecycle.editedRevision ||
      attempt.generation !== projectLifecycle.generation) {
    throw new CardPushError('project-changed', 'The project changed after this card attempt was prepared. Start a new install so the card receives the current project.');
  }
}

// F36: every read here used to omit `transport`, so on a hosted https Studio
// with a genuine direct link (isMixedContentBlocked() always true there) this
// guessed the card-page bridge even when a plain fetch would have answered.
// Default to the shared link's own transport, same source app.jsx builds the
// cardLink prop from everywhere else, so a caller with a fresher hint can
// still override it.
async function readReadyDeploymentEvidence(host, transport = getCardLinkState().transport, timeoutMs) {
  const [project, status] = await Promise.all([
    readCardProjectEvidence({ host, transport, timeoutMs }),
    readCardStatusEnvelope({ host, transport, timeoutMs }),
  ]);
  return { ...correlateCardDeploymentReadinessEvidence(project, status), readiness: status };
}

async function waitForReadyDeploymentVerification(prepared, host, { fromBootId, timeoutMs } = {}) {
  let readiness = null;
  const verification = await waitForCardDeploymentVerification(prepared, {
    readEvidence: async () => {
      const evidence = await readReadyDeploymentEvidence(host, undefined, timeoutMs);
      readiness = evidence.readiness;
      return evidence;
    },
    requireReady: true,
    // Every accepted save restarts the card (about 14 s on the real card).
    // Wait for the new boot instead of failing after a few seconds.
    ...(fromBootId !== undefined ? {
      restartWaitMs: CARD_RESTART_WAIT_MS,
      restartFromBootId: fromBootId,
      intervalMs: 800,
    } : {}),
  });
  return { verification, readiness };
}

async function publishVerifiedReadiness(prepared, host, timeoutMs) {
  const transport = getCardLinkState().transport;
  if (!['direct', 'bridge'].includes(transport)) return;
  for (let read = 0; read < 2; read += 1) {
    const evidence = await readReadyDeploymentEvidence(host, transport, timeoutMs);
    await waitForCardDeploymentVerification(prepared, {
      readEvidence: async () => evidence,
      attempts: 1,
      intervalMs: 0,
      requireReady: true,
    });
    reportCardStatusEnvelope({ host, status: evidence.readiness, transport });
  }
}

async function waitForCardAfterCandidateRollback(host, expected = {}) {
  const transport = getCardLinkState().transport; // F36: same guess-avoidance as readReadyDeploymentEvidence above
  let lastError = null;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    if (attempt > 0) await new Promise(resolve => setTimeout(resolve, 500));
    try {
      const [project, status, wiringStatus] = await Promise.all([
        readCardProjectEvidence({ host, transport }),
        readCardStatusEnvelope({ host, transport }),
        getCardWiringStatus({ host, transport }),
      ]);
      const cardId = project.cardId || status.cardId;
      const buildId = project.buildId || status.buildId;
      if (!cardId || project.cardId !== status.cardId || !buildId || project.buildId !== status.buildId) {
        throw new CardPushError('readback', 'The card is still reconnecting after the unfinished test was discarded.');
      }
      if (expected.cardId && cardId !== expected.cardId) {
        throw new CardPushError('wrong-card', 'A different card answered after the unfinished test was discarded.');
      }
      if (expected.buildId && buildId !== expected.buildId) {
        throw new CardPushError('target-mismatch', 'The card firmware changed while the unfinished test was being discarded.');
      }
      if (!wiringStatus.hasCandidate) return { project, status, wiringStatus };
      lastError = new CardPushError('candidate-conflict', 'The card is still clearing the unfinished light test.');
    } catch (error) {
      lastError = error;
      if (['wrong-card', 'target-mismatch'].includes(error?.reason)) throw error;
    }
  }
  throw lastError || new CardPushError('readback', 'The card did not reconnect after the unfinished light test was discarded.');
}

// Send-to-card control (Wire mode, Phase 2 step 9 / plan Phase 3). Extracted
// from PatchBoardScreen.pushToCard + its push* state. The `connected` prop
// drives the ambient status dot (grey when disconnected, green when the card
// link is live) but never disables the button — pushConfigToCard runs its own
// discovery/fallback, so a push is worth attempting even when the ambient link
// reads disconnected. `children` render next to the Send button (Wire mode
// slots the Export ledmap.json button in there).
export function CardPushControl({
  connected,
  board,
  compiledWiring,
  strips,
  projectId,
  projectName,
  standaloneController,
  disabled = false,
  autoStart = false,
  resumeCandidate = false,
  installerSetup = false,
  replaceProjectIntent = false,
  onInstalled,
  // True while a Setup ladder above this control already owns the page's
  // primary action. Applies to the Install button ONLY. The wiring-candidate
  // confirmations below ("Start light test", "The lights look correct") stay
  // primary whatever else is on the page: the card is holding its previous
  // working wiring and will put it back unless a human answers, so at that
  // moment they ARE the page's next step and nothing outranks them.
  yieldPrimary = false,
  actionLabel = 'Save to card',
  children,
}) {
  const openCardProject = useOpenCardProject();
  const { projectLifecycle, readProjectLifecycle, markProjectInstalled, markCardLookConfirmed,
    wiring, layoutLayerGroups, sectionFamilies, palette, hidden, bpm,
    gammaEnabled, gammaValue, symSettings, sidesMirrored, sectionTargets, setStandaloneController, serializeProject, commitProjectStateWithoutEdit } = useProject();
  const cloudSession = useOptionalCloudLibrary()?.session;
  // The quiet second stage of a verified save: a small layout-only copy (no
  // artwork) goes into the card's own project store so the layout can be
  // reopened with no internet. Nothing here can fail the save; the only thing
  // it may add is one line when the copy was too big.
  const writeOfflineBackup = async host => {
    try {
      // A save restarts the card, which retires the old transport authority:
      // take a fresh one for this exact card, giving a slow restart a moment.
      let authority = getActiveCardTransportAuthority(host);
      const link = getCardLinkState();
      const expectedCardId = link.card?.id || readPersistedCardIdentity()?.id || '';
      for (let attempt = 0; !authority && expectedCardId && attempt < 3; attempt += 1) {
        if (attempt) await new Promise(resolve => setTimeout(resolve, 1500));
        const fresh = await reacquireCardTransportAuthority({ ...cardConnectionOptionsFor(link, host), expectedCardId }).catch(() => null);
        if (fresh?.connected) authority = fresh;
      }
      if (!authority) return;
      const signedIn = cloudSession?.status === 'authenticated' && cloudSession.username;
      const result = await writeCardLayoutBackup({
        authority,
        project: serializeProject(),
        owner: signedIn ? { accountId: cloudSession.username, name: cloudSession.displayName || cloudSession.username } : null,
        card: getCardLinkState().readiness,
      });
      if (!result.ok && result.reason === 'too-big') setPushStatus(LAYOUT_BACKUP_TOO_BIG_SENTENCE);
    } catch { /* a backup is never a reason to fail a save */ }
  };
  // "Check the wall": read what the card's lights hold and compare it with the
  // config this project builds for that card (lib/wallCheck.js). Read-only.
  const [wallCheck, setWallCheck] = useState(null);
  const checkWall = async () => {
    const link = getCardLinkState();
    const host = pushHost || link.host;
    setWallCheck({ running: true, sentence: 'Checking the wall…' });
    try {
      const evidence = await readCardProjectEvidence({ host, transport: link.transport, timeoutMs: CARD_SLOW_READ_MS });
      const expected = prepareCardDeployment({
        projectId, projectName, projectRevision: projectLifecycle.editedRevision,
        strips, patchBoard: board, wiring, compiledWiring, symSettings, standaloneController,
      }, { cardId: evidence?.cardId, buildId: evidence?.buildId, capabilities: evidence?.capabilities });
      const result = await runCardWallCheck({ host, transport: link.transport, expectedConfig: expected.config });
      setWallCheck({ running: false, ok: result.ok, sentence: result.sentence });
    } catch (error) {
      setWallCheck({ running: false, ok: false, sentence: `The wall could not be checked: ${error?.message || 'the card did not answer'}` });
    }
  };
  // L1: a save that would remove looks from the card stops and asks.
  const [lookLoss, setLookLoss] = useState(null);
  const allowLookRemovalRef = useRef(false);
  const keepCardLooks = async () => {
    try {
      const cardController = await readCardLooksController({
        host: pushHost || getCardLinkState().host, cardId: getCardLinkState().card?.id || '', transport: getCardLinkState().transport,
        skeleton: { strips, patchBoard: board, wiring },
      });
      const merged = mergeCardLooksIntoController(standaloneController, cardController);
      const added = (merged.looks?.length || 0) - (standaloneController?.looks?.length || 0);
      setStandaloneController(merged);
      setLookLoss(null);
      setPushStatus(added > 0
        ? `Kept the card's looks: ${added} added back to your project. Save to card again to send them.`
        : "Your project already has the card's looks. Save to card again.");
    } catch (error) {
      setPushStatus(`Studio could not read the card's looks (${error?.message || 'no answer'}). Nothing was changed.`);
    }
  };
  const [pushHost, setPushHost] = useState(() => getCardHostname());
  // An install queued by the URL (Layout's "Check and install") or a press
  // shows it is working at once: the preflight reads come before the send's
  // own status, and on a busy page that left about a second of a screen with
  // no sign of work (F-D4, todo/plans/false-failures.md).
  // The card said it has no room for the change (F-F1). When it is holding the
  // temporary Find-my-strips setup, clearing that setup is the way out, so it
  // is offered right where the save failed.
  const [storageFull, setStorageFull] = useState(false);
  const [clearState, setClearState] = useState('');
  const cardHoldsTemporarySetup = (() => {
    const readiness = getCardLinkState().readiness || {};
    return readiness.provisionalSetup === true || String(readiness.projectId || readiness.piece?.id || '') === BENCH_PROJECT_ID;
  })();
  const clearTemporarySetupHere = async () => {
    if (clearState === 'busy') return;
    setClearState('busy');
    setPushStatus('Clearing the temporary Find-my-strips setup…');
    try {
      await clearCardProject({ host: pushHost.trim().toLowerCase() || 'lightweaver.local', transport: getCardLinkState().transport });
      setStorageFull(false);
      setClearState('done');
      setPushStatus('The temporary setup was cleared. The card is restarting blank and keeps its Wi-Fi; save to card again in a few seconds.');
    } catch (error) {
      setClearState('');
      setPushStatus(error?.message || 'The card did not confirm the clear. Keep it powered, then try again.');
    }
  };
  const [pushStatus, setPushStatus] = useState(() => (autoStart && !disabled ? 'Checking card…' : ''));
  const [staleLookIds, setStaleLookIds] = useState([]);
  const [action, dispatchAction] = useReducer(cardActionReducer, { confirmedRevision: projectLifecycle.installedRevision }, createCardActionState);
  const [pushFallbackJson, setPushFallbackJson] = useState('');
  const [pushFallbackPackage, setPushFallbackPackage] = useState(null);
  const [wiringCandidate, setWiringCandidate] = useState(null);
  const [wiringTestState, setWiringTestState] = useState('idle');
  const trial = wiringCandidate?.attempt.mediaProject?.compiledWiring;
  const trialStrips = wiringCandidate?.attempt.mediaProject?.strips || [];
  const trialLabels = (trial?.outputs || []).flatMap(({ id, pin }) => {
    const sourceIds = new Set(trial.runs.filter(run => run.outputId === id && run.type === 'strip').map(run => run.source.stripId));
    const names = trialStrips.filter(strip => sourceIds.has(strip.id))
      .map(strip => displayStripName(strip, wiringCandidate.attempt.mediaProject.sectionFamilies));
    return names.length ? [{ id, pin, names }] : [];
  });
  const [candidateConflict, setCandidateConflict] = useState(null);
  const [writeOwnerConflict, setWriteOwnerConflict] = useState(null);
  const [installAlreadyCurrent, setInstallAlreadyCurrent] = useState(false);
  // True while Studio is waiting out a card-initiated reboot after a push —
  // a pixel-count-only save applies and restarts the card at once (F14), and
  // the HTTP reply that would say so is exactly what a real card loses
  // mid-restart. A lost reply after a successful write is "verification
  // pending", never automatically "write failed" (the same rule F3 already
  // applies to card-restarted /api/control failures).
  const [installRestarting, setInstallRestarting] = useState(false);
  const failedAttemptRef = useRef(null);
  const installInFlightRef = useRef(false);
  const assertCurrentAttempt = attempt => validateCardPushAttempt(attempt, readProjectLifecycle());

  const verifyWiringTestOutput = async attempt => {
    if (!attempt.verifyTestOutputs) return;
    const status = await readCardStatusEnvelope({
      host: attempt.host, transport: getCardLinkState().transport, timeoutMs: CARD_SLOW_READ_MS,
    });
    const verification = verifyCardWiringTestOutputs(attempt.prepared, status, attempt.bootBeforeTest);
    if (!verification.ok) {
      throw new CardPushError('wiring-test-unverified',
        status.outputInitialization?.ok === false && status.outputInitialization?.message
          ? `The card reports: ${status.outputInitialization.message}. Restore the working setup or check again.`
          : 'Studio could not verify the test outputs and their pixel allocation. Restore the working setup or check again.');
    }
  };

  const showActiveWiringTest = async attempt => {
    setWiringTestState('checking-outputs');
    try {
      await verifyWiringTestOutput(attempt);
      setWiringTestState('testing');
      setLightTestActivity('testing');
      setPushStatus('Testing the new wiring. Check that the lights are steady. The card will restore the working setup automatically if you do not confirm it.');
    } catch (error) {
      setWiringTestState('unverified');
      setPushStatus(error.message || 'Studio could not verify the test outputs. Restore the working setup or check again.');
    }
  };

  // One write owner per card, ACROSS tabs. withStudioHardwareOperation below
  // serialises hardware work inside this page and cannot see another one, so
  // until this wrapper existed two Studio tabs could both take the direct-apply
  // branch and POST /api/config at the same card, each reporting a clean
  // install. The lease is taken before any write and released in `finally`, so
  // a refused tab is told exactly which operation it is waiting on and nothing
  // retries on its behalf — a silent retry is how one command reaches a card
  // twice. Cards are keyed by their paired identity, falling back to the host
  // when Studio has not named the card yet.
  const withCardWriteOwnership = async (operation, host, task) => {
    const cardId = readPersistedCardIdentity()?.id || host || getCardHostname();
    const claim = acquireCardWriteLease({ cardId, operation });
    if (!claim.ok) {
      setWriteOwnerConflict({ operation: claim.conflict.operation, message: claim.message });
      return undefined;
    }
    setWriteOwnerConflict(null);
    try {
      return await task();
    } finally {
      claim.release();
    }
  };

  // Serialize the current patch board into the firmware's runtime contract.
  // Direct push is only for local HTTP/file Studio sessions; hosted HTTPS
  // flows use the copy-paste fallback shown by the error state.
  // Another window saved to this card since this window last saw it.
  const [staleCardConflict, setStaleCardConflict] = useState(false);
  const saveAnywayRef = useRef(false);
  const pushToCard = async (retryAttempt = null, { readOnlyCandidate = false } = {}) => {
    setStaleCardConflict(false);
    // Auto-start and a click can land before React paints `pushing`. The
    // cross-tab lease deliberately permits nesting in this tab, so block a
    // second install synchronously at this component's entry point.
    if (installInFlightRef.current) return;
    setStaleLookIds([]);
    const cleanHost = retryAttempt?.host || pushHost.trim().toLowerCase() || 'lightweaver.local';
    installInFlightRef.current = true;
    setStorageFull(false);
    setPushStatus(current => current || 'Checking card…');
    // While the install checks a slow card, the footer does not call it gone.
    noteCardCheckHold();
    try {
      return await withCardWriteOwnership('install-project', cleanHost, () => withStudioHardwareOperation('install-project', async () => {
    setCardHostname(cleanHost);
    setPushHost(getCardHostname());
    let attempt = retryAttempt;
    // The Save after Find my strips meets a card settling after the restart
    // that follows it: the real card answers in ~13–14 s about half the time
    // (D11). At 6 s a read every reply missed, so the save stopped before
    // sending ("did not return independent firmware and project evidence").
    // While the card holds the temporary setup every read in this save waits
    // 15 s; any other save keeps the 6 s reads (F-C1).
    const slowCard = retryAttempt?.readMs === CARD_SLOW_READ_MS || (() => {
      const readiness = getCardLinkState().readiness || {};
      return readiness.provisionalSetup === true || String(readiness.projectId || readiness.piece?.id || '') === BENCH_PROJECT_ID;
    })();
    const readMs = slowCard ? CARD_SLOW_READ_MS : CARD_READ_RETRY.timeoutMs;
    const onSlowRetry = () => setPushStatus(slowCard
      ? 'Checking the card: it is answering slowly. Studio is still waiting for it.'
      : 'Checking card…');
    setWiringTestState('idle');
    setWiringCandidate(null);
    setCandidateConflict(null);
    setInstallAlreadyCurrent(false);
    setInstallRestarting(false);
    setPushFallbackJson(''); setPushFallbackPackage(null);
    failedAttemptRef.current = null;
    try {
      if (!attempt) {
        // A shape pattern reads where each light sits: build that table here
        // (async SHA-256) so the synchronous config build can name it. Null
        // when no look uses one; a shape look with no layout is refused by the
        // card client with its own sentence.
        const shapeMap = await resolveShapeMapForProject({ standaloneController, strips, compiledWiring });
        // A comp with an overlay plays on the card as a recording (v3/compOverlaySave.js).
        const compSave = await prepareCompOverlaysForSave({ snapshot: serializeProject(), compiledWiring, sectionTargets, cardLink: getCardLinkState(), host: cleanHost });
        // The recording is kept for the next save; keeping it is not an edit.
        if (compSave?.recorded.length) commitProjectStateWithoutEdit(() => setStandaloneController(current => ({ ...current, sequenceAssets: compSave.storedController.sequenceAssets })));
        const project = cardSaveProject({
          projectId,
          projectName,
          projectRevision: projectLifecycle.editedRevision,
          strips,
          patchBoard: board,
          wiring,
          compiledWiring,
          symSettings,
          sidesMirrored,
          standaloneController: compSave?.swapped ? compSave.cardController : standaloneController,
          shapeMap,
          palette,
        });
        const mediaProject = { strips, patchBoard: board, wiring, compiledWiring,
          layoutLayerGroups, sectionFamilies, palette, hidden, bpm,
          gammaEnabled, gammaValue, symSettings, sectionTargets };
        prepareCardStoragePayload(prepareCardDeployment(project).runtimePackage, { maxBytes: connectedCardConfigLimitBytes() });
        let before;
        let status;
        let wiringStatus;
        let handoffOnly = false;
        try {
          // A busy card answers in ~3.4 s and can go quiet 4–12 s: each read
          // gets 6 s and the set is asked up to three times (F-C1).
          [before, status, wiringStatus] = await withCardReadRetry(() => Promise.all([
            readCardProjectEvidence({ host: cleanHost, transport: getCardLinkState().transport, timeoutMs: readMs }),
            readCardStatusEnvelope({ host: cleanHost, transport: getCardLinkState().transport, timeoutMs: readMs }),
            getCardWiringStatus({ host: cleanHost, transport: getCardLinkState().transport, timeoutMs: readMs }),
          ]), { onRetry: onSlowRetry });
          assertCardDeploymentPreflightIdentity(before, status);
        } catch (preflightError) {
          if (!LOCAL_BRIDGE_RECOVERY_REASONS.has(preflightError?.reason)) throw preflightError;
          const rememberedCard = readPersistedCardIdentity();
          if (!rememberedCard?.id) {
            throw new CardPushError('identity-missing', 'Pair this Lightweaver card before creating an installer handoff.');
          }
          // A hosted HTTPS Studio cannot independently read local HTTP state
          // without its card tab. Build a bounded handoff for the exact paired
          // card, but do not mark it installed until later read-back succeeds.
          before = { cardId: rememberedCard.id };
          status = {};
          wiringStatus = null;
          handoffOnly = true;
        }
        let prepared = prepareCardDeploymentForComps(project, standaloneController, {
          cardId: before.cardId,
          buildId: before.buildId,
          capabilities: before.capabilities,
          activationId: wiringStatus?.activationId,
          previousConfig: cardStatusAsConfig({ ...status, outputs: wiringStatus?.outputs || status.outputs }),
        });
        const liveWiring = { ...status, outputs: wiringStatus?.outputs || status.outputs };
        const hasCandidate = wiringStatus?.hasCandidate === true
          || ['staged', 'testing'].includes(wiringStatus?.state)
          || wiringStatus?.candidateState === 'awaiting-confirmation';
        if (!handoffOnly) {
          if (hasCandidate) {
            // Exact candidate evidence takes precedence over the active
            // geometry: while testing, both /api/status and wiring status
            // can describe the probationary output, so a fresh structural
            // comparison cannot derive the original revision.
            await assignExactCandidateWiringIdentity(prepared.config, wiringStatus, before);
          } else if (cardConfigRequiresWiringTest(liveWiring, prepared.config)) {
            await assignCardWiringIdentityForChange(prepared.config, liveWiring);
          }
          validateCardPushAttempt({ revision: projectLifecycle.editedRevision, generation: projectLifecycle.generation }, readProjectLifecycle());
          prepared = refreshCardDeploymentFingerprint(prepared);
        }
        // A second install of exactly the project the card already holds and
        // already reports ready is permitted by the write lease above
        // (correctly — nothing here disagrees about who owns the card) but
        // has nothing left to send. Only decided here, never upstream of the
        // preflight reads: it needs the SAME independent card/status evidence
        // every other preflight decision uses, and it must never fire while a
        // wiring candidate is staged or testing — that is a real, separate
        // decision (resume-activation / resume-confirmation), not a
        // redundant write.
        //
        // `!installedByThisBrowser(...)` scopes this to a caller who does not
        // already locally know it just installed this exact revision — the
        // "second tab, after the first finished" shape this exists for. A
        // caller whose OWN lifecycle already records this revision as
        // installed (the same component, clicking Install again on purpose —
        // tests/layout-send-to-card.spec.ts's "a failed push retains the
        // acknowledged installed revision and Retry installs successfully"
        // does exactly this to exercise its own retry path) is a deliberate
        // explicit resend and must still reach the card.
        const alreadyCurrent = !readOnlyCandidate && !handoffOnly
          && !installedByThisBrowser(readProjectLifecycle())
          && isCardAlreadyCurrent(prepared, status)
          && !wiringStatus?.hasCandidate
          && !prepared.runtimePackage?.mediaAssets?.length;
        attempt = {
          host: cleanHost,
          projectId,
          readOnlyCandidate,
          revision: projectLifecycle.editedRevision,
          generation: projectLifecycle.generation,
          zoneCount: prepared.config.zones.length,
          pkg: prepared.runtimePackage,
          mediaProject,
          prepared,
          handoffOnly,
          alreadyCurrent,
          replaceProjectIntent,
          readMs,
          verifyTestOutputs: status.pixelCapacity?.candidateRollback === true,
          compSentences: compSave?.sentences || [],
          bootBeforeTest: hasCandidate && wiringStatus?.state !== 'staged' ? '' : (status.bootId || ''),
        };
      }
      assertCurrentAttempt(attempt);
      dispatchAction({ type: 'start', revision: attempt.revision });
      if (attempt.handoffOnly) {
        throw new CardPushError('bridge-missing', 'Open the paired card installer to continue. Nothing was sent.');
      }
      if (attempt.alreadyCurrent) {
        dispatchAction({ type: 'confirm' });
        markProjectInstalled({
          revision: attempt.revision,
          generation: attempt.generation,
          cardId: attempt.prepared.cardId,
          projectRevision: attempt.prepared.config.projectRevision,
          projectFingerprint: attempt.prepared.config.projectFingerprint,
        });
        failedAttemptRef.current = null;
        setInstallAlreadyCurrent(true);
        setPushStatus(`This exact project is already on the card · ${attempt.zoneCount} zone${attempt.zoneCount === 1 ? '' : 's'} at ${cleanHost}. Nothing was sent.`);
        onInstalled?.();
        // The card may hold the install but no offline copy yet (flashed earlier).
        writeOfflineBackup(cleanHost);
        return;
      }
      let configPushAttempted = false;
      let deploymentStart;
      let bootBeforeSave = '';
      let restartPlanned = false;
      try {
        deploymentStart = await orchestrateCardDeploymentStart(
          attempt.prepared,
          {
            readFirmwareInfo: () => withCardReadRetry(() => readCardProjectEvidence({ host: attempt.host, transport: getCardLinkState().transport, timeoutMs: readMs }), { onRetry: onSlowRetry }),
            readStatus: () => withCardReadRetry(() => readCardStatusEnvelope({ host: attempt.host, transport: getCardLinkState().transport, timeoutMs: readMs }), { onRetry: onSlowRetry }),
            readWiringStatus: () => withCardReadRetry(() => getCardWiringStatus({ host: attempt.host, transport: getCardLinkState().transport, timeoutMs: readMs }), { onRetry: onSlowRetry }),
            lastSeen: (readProjectLifecycle?.() || projectLifecycle)?.installation || null,
            saveAnyway: saveAnywayRef.current,
            config: async () => {
              if (readOnlyCandidate) {
                throw new CardPushError('candidate-missing', 'No matching staged wiring remains on this card. Nothing was sent. Start a new install intentionally.');
              }
              assertCurrentAttempt(attempt);
              setPushStatus(`Sending revision ${attempt.revision} to ${cleanHost}...`);
              if (attempt.pkg?.mediaAssets?.length) {
                const transport = getCardLinkState().transport;
                const mediaReceipt = await installRecordedMediaForRuntimePackage(attempt.pkg, {
                  host: attempt.host,
                  transport,
                  project: attempt.mediaProject,
                  confirmPairing: () => window.confirm('Touch a physical control on the Lightweaver card, then choose Continue to save recorded media to this exact card.'),
                });
                assertCurrentAttempt(attempt);
                const freshCard = await readCardStatusEnvelope({ host: attempt.host, transport });
                if (freshCard.cardId !== mediaReceipt.cardId || freshCard.bootId !== mediaReceipt.bootId
                  || String(freshCard.projectHead || '') !== mediaReceipt.projectHead) {
                  throw new CardPushError('target-changed', 'The card changed after recording upload. The project configuration was not sent.');
                }
              }
              configPushAttempted = true;
              bootBeforeSave = getCardLinkState().validatedBootId || getCardLinkState().readiness?.bootId || '';
              // A card settling after its restart answers in up to ~10 s
              // (Real profile, save-trace-NOSAVE.json). The 6 s default gave up
              // on the write itself, so Studio never learned it was staged
              // (D11). This one write gets 15 s.
              return pushConfigToCard(attempt.pkg, { host: attempt.host, transport: getCardLinkState().transport,
                timeoutMs: 15000,
                readTimeoutMs: readMs,
                allowLayoutChange: true, allowProjectChange: attempt.replaceProjectIntent === true,
                allowLookRemoval: allowLookRemovalRef.current === true,
                mediaVerified: Boolean(attempt.pkg?.mediaAssets?.length) });
            },
          },
        );
      } catch (configError) {
        // A pixel-count-only save applies and reboots the card at once
        // (F14) — the reply that would tell Studio that is exactly what a
        // real card loses mid-restart. Nothing was sent yet (a bad preflight
        // read, before the POST) is a genuine failure and falls straight to
        // the outer catch below, same as always — resending it is safe. A
        // transport failure AFTER the POST was sent may mean the write
        // already landed: treat it as verification pending, not write
        // failed, and fall into the exact same "wait, read back, decide"
        // path the success case takes below.
        if (!configPushAttempted || !isUncertainCardWriteFailure(configError)) throw configError;
        deploymentStart = { action: 'stage-new', status: null, response: { pendingVerification: true } };
        // A wiring change is staged, not applied: if the card took it, it is
        // waiting for this owner's light test, and only Studio can start it.
        // Ask the card before deciding anything — its "staged" reply may
        // simply have arrived late. Without this the owner never saw "Start
        // light test" and the staged change expired (F-E1, real card 2026-11-21).
        //
        // Staging never restarts the card, so a look that gets no answer means
        // this was not a staged change (a length-only save restarts at once):
        // stop at once and go to the ordinary read-back, without replacing its
        // "Verifying…" line. A card that answers with no candidate yet may
        // still be storing a late write, so it is asked once more, 2 s later.
        //
        // A change the card must STAGE (requiresPhysicalTest) is the exception:
        // staging restarts nothing, so a look with no answer is a slow card —
        // the real card answers in ~14 s about half the time right after the
        // restart that follows a Find my strips Save. Taking that silence for
        // "nothing staged" read back the temporary setup and reported
        // read-back-mismatch with no light test (interruption test D11,
        // todo/plans/practice-card-interruptions.md). Keep asking until the
        // restart limit and say so; a card that answers twice with no
        // candidate still goes to the read-back, so a true mismatch is still one.
        const stagingExpected = attempt.prepared?.changes?.requiresPhysicalTest === true;
        const lookDeadline = Date.now() + CARD_RESTART_WAIT_MS;
        let answeredLooks = 0;
        for (let look = 0; stagingExpected ? Date.now() < lookDeadline : look < 5; look += 1) {
          if (look > 0) await new Promise(resolve => setTimeout(resolve, 2000));
          const staged = await getCardWiringStatus({ host: attempt.host, transport: getCardLinkState().transport, timeoutMs: readMs }).catch(() => null);
          if (!staged) {
            if (!stagingExpected) break;
            setPushStatus('Checking the card: it is answering slowly. Studio is waiting to see the staged change before the light test.');
            continue;
          }
          answeredLooks += 1;
          if (!staged.hasCandidate) { if (answeredLooks >= 2) break; continue; }
          const action = classifyCardDeploymentResume(attempt.prepared, staged);
          if (action && action !== 'stage-new') deploymentStart = { action, status: staged, response: null };
          break;
        }
      }
      attempt = { ...attempt, wiringStatus: deploymentStart.status, resumeAction: deploymentStart.action };
      if (attempt.resumeAction === 'candidate-conflict') {
        setCandidateConflict({
          activationId: attempt.wiringStatus?.activationId,
          host: attempt.host,
          cardId: attempt.wiringStatus?.cardId,
          buildId: attempt.wiringStatus?.buildId,
          readOnlyCandidate,
        });
        throw new CardPushError(
          'candidate-conflict',
          'This card already has a different staged installation. Roll back that candidate or intentionally replace it, then retry. Nothing was sent.',
        );
      }
      if (attempt.resumeAction !== 'stage-new') {
        setWiringCandidate({
          activationId: attempt.wiringStatus.activationId,
          attempt,
          ...(attempt.resumeAction === 'resume-physical-test' || attempt.resumeAction === 'resume-confirmation'
            ? { expiresAt: Date.now() + (attempt.wiringStatus.remainingMs || 90000), expiryChecks: 0 }
            : {}),
        });
        if (attempt.resumeAction === 'resume-activation') {
          setWiringTestState('staged');
          setPushStatus('This exact wiring installation is already staged. Continue with its light test; nothing was sent again.');
        } else if (attempt.resumeAction === 'resume-physical-test' || attempt.resumeAction === 'resume-confirmation') {
          await showActiveWiringTest(attempt);
        }
        failedAttemptRef.current = null;
        return;
      }
      const response = deploymentStart.response;
      if (response?.state === 'staged' && response.activationId) {
        let candidateEvidence;
        try {
          // A card settling after its restart answers in seconds, and one
          // timed-out read of the staged candidate ended the save with no
          // light test (D11). Unanswered reads are asked again until the
          // restart limit, saying so; any other failure stops at once.
          const readDeadline = Date.now() + CARD_RESTART_WAIT_MS;
          for (;;) {
            try {
              candidateEvidence = await readCardWiringCandidateEvidence(response.activationId, {
                host: attempt.host, transport: getCardLinkState().transport, timeoutMs: readMs,
              });
              break;
            } catch (readError) {
              const unanswered = ['timeout', 'network'].includes(readError?.reason) || readError?.name === 'AbortError';
              if (!unanswered || Date.now() >= readDeadline) throw readError;
              setPushStatus('Checking the card: it is answering slowly. Studio is reading the staged change before the light test.');
              await new Promise(resolve => setTimeout(resolve, 1500));
            }
          }
        } catch (error) {
          failedAttemptRef.current = { ...attempt, awaitingCandidateReadback: true };
          throw new CardPushError('candidate-readback', `Wiring was staged, but Studio could not verify its exact identity (${error?.message || 'readback unavailable'}). Retry only reads this candidate.`, error);
        }
        if (classifyCardDeploymentResume(attempt.prepared, candidateEvidence) !== 'resume-activation') {
          failedAttemptRef.current = { ...attempt, awaitingCandidateReadback: true };
          throw new CardPushError('candidate-conflict', 'The staged wiring did not match the exact card, build, project, and wiring identity. Nothing else was sent.');
        }
        setWiringCandidate({ activationId: response.activationId, attempt });
        setWiringTestState('staged');
        failedAttemptRef.current = null;
        // The owner just pressed Save and is looking at the lights: start the
        // test without a second press. Only a candidate THIS press staged —
        // one resumed after a reload still waits for "Start light test".
        testAfterStageRef.current = response.activationId;
        setPushStatus('New wiring is ready to test. Your current working setup is still safe.');
        return;
      }
      // Only an explicit reply establishes that a restart was requested.
      // A lost reply still requires read-back, but cannot prove a restart.
      const cardIsRestarting = response?.requiresReboot === true || response?.rebooting === true;
      setPushStatus(cardIsRestarting ? 'Restarting the card…' : 'Verifying the exact project on the card…');
      if (cardIsRestarting) {
        setInstallRestarting(true);
        noteCardRestartPlanned({ waitMs: CARD_RESTART_WAIT_MS });
        restartPlanned = true;
      }
      let verification;
      try {
        ({ verification } = await waitForReadyDeploymentVerification(attempt.prepared, attempt.host,
          // Only a reply that said the card is restarting earns the restart
          // wait. A lost reply proves nothing about a restart: it is read back
          // as it is (F-D2: "has not come back after restarting" was shown
          // about a card that never restarted).
          cardIsRestarting ? { fromBootId: bootBeforeSave || '' } : undefined));
        if (restartPlanned) { noteCardRestartSettled(); restartPlanned = false; }
      } catch (verifyError) {
        // Once a config may have reached the card, a failed read is
        // inconclusive, whether or not the reply mentioned a reboot.
        if (restartPlanned) { noteCardRestartSettled(); restartPlanned = false; }
        setInstallRestarting(false);
        if (verifyError?.reason === 'restart-timeout') {
          failedAttemptRef.current = { ...attempt, awaitingRestartConfirmation: true, verifyReason: verifyError.reason };
          dispatchAction({ type: 'fail', error: verifyError.message });
          setPushStatus(verifyError.message);
          return;
        }
        failedAttemptRef.current = { ...attempt, awaitingRestartConfirmation: true, verifyReason: verifyError?.reason };
        const message = `${cardIsRestarting ? 'The card restarted, but Studio' : 'Studio'} could not verify this install (${verifyError?.reason || 'readback unavailable'}). Retry reads the card again without sending the project.`;
        dispatchAction({ type: 'fail', error: message });
        setPushStatus(message);
        return;
      }
      try {
        await publishVerifiedReadiness(attempt.prepared, attempt.host);
        assertCurrentAttempt(attempt);
        dispatchAction({ type: 'confirm' });
        markProjectInstalled({
          revision: attempt.revision,
          generation: attempt.generation,
          cardId: verification.cardId,
          projectRevision: attempt.prepared.config.projectRevision,
          projectFingerprint: attempt.prepared.config.projectFingerprint,
        });
        markCardLookConfirmed({ ...(standaloneController?.defaultLook || {}), syncZones: true });
        failedAttemptRef.current = null;
        setInstallRestarting(false);
        setPushStatus(`Installed revision ${attempt.revision} on card · ${attempt.zoneCount} zone${attempt.zoneCount === 1 ? '' : 's'} at ${cleanHost}`);
        if (attempt.compSentences?.length) showCompSaveNotice(attempt.compSentences);
        onInstalled?.();
        writeOfflineBackup(cleanHost);
      } catch (postVerifyError) {
        // Exact card readback already succeeded. A later Studio publish or
        // local project change cannot turn that fact into "card missing".
        setInstallRestarting(false);
        failedAttemptRef.current = { ...attempt, awaitingRestartConfirmation: true, cardVerified: true, verifyReason: postVerifyError?.reason };
        const message = postVerifyError?.reason === 'project-changed'
          ? `Installed revision ${attempt.revision} on the card, but the Studio project changed during verification. Start a new install for the current Studio project.`
          : `Installed revision ${attempt.revision} on the card, but Studio could not finish refreshing its status (${postVerifyError?.reason || 'status unavailable'}). Retry reads the card again without sending the project.`;
        dispatchAction({ type: 'fail', error: message });
        setPushStatus(message);
      }
    } catch (err) {
      setInstallRestarting(false);
      if (err?.code === 'stack-sections-changed') {
        const message = 'Update saved looks before installing.';
        setStaleLookIds(err.lookIds);
        dispatchAction({ type: 'fail', error: message });
        setPushStatus(message);
        return;
      }
      if (err?.reason === 'card-changed-elsewhere') {
        dispatchAction({ type: 'reset' });
        setPushStatus('');
        setStaleCardConflict(true);
        return;
      }
      if (err?.reason === 'looks-would-drop') {
        dispatchAction({ type: 'reset' });
        setLookLoss(err.droppedLooks || null);
        setPushStatus(err.message);
        return;
      }
      if (!failedAttemptRef.current?.awaitingCandidateReadback) failedAttemptRef.current = attempt;
      const message = err instanceof CardPushError ? err.message : `Push failed: ${err.message || err}`;
      dispatchAction({ type: 'fail', error: message });
      if (attempt?.pkg && LOCAL_BRIDGE_RECOVERY_REASONS.has(err?.reason)) {
        setPushStatus('Browser blocked the request. Use the JSON below: connect to the card and paste at its onboard page.');
        setPushFallbackJson(JSON.stringify(attempt.pkg.config, null, 2));
        setPushFallbackPackage(attempt.pkg);
      } else if (err instanceof CardPushError) {
        setPushStatus(err.message);
        if (err.reason === 'card-storage-full') setStorageFull(true);
      } else {
        setPushStatus(`Push failed: ${err.message || err}`);
      }
    }
    }));
    } finally {
      noteCardCheckRelease();
      setPushStatus(current => (current === 'Checking card…' ? '' : current));
      installInFlightRef.current = false;
      saveAnywayRef.current = false;
      allowLookRemovalRef.current = false;
    }
  };

  // Retry after a restart-recovery failure (see the `awaitingRestartConfirmation`
  // attempt above). Retry is read-only: an unavailable or incomplete read
  // cannot prove the previous write failed, so it never resends that write.
  const retryAfterCardRestart = async () => {
    const pending = failedAttemptRef.current;
    if (pending?.readOnlyCandidate && !pending.awaitingCandidateReadback) {
      return pushToCard(null, { readOnlyCandidate: true });
    }
    if (pending?.awaitingCandidateReadback) {
      dispatchAction({ type: 'retry' });
      try {
        const status = await getCardWiringStatus({ host: pending.host, transport: getCardLinkState().transport });
        const action = classifyCardDeploymentResume(pending.prepared, status);
        if (action === 'candidate-conflict' || action === 'stage-new') {
          throw new CardPushError('candidate-conflict', 'The exact staged candidate could not be verified. Inspect this card before starting a new install.');
        }
        setWiringCandidate({ activationId: status.activationId, attempt: pending });
        if (action === 'resume-activation') setWiringTestState('staged');
        else await showActiveWiringTest(pending);
        failedAttemptRef.current = null;
        if (action === 'resume-activation') setPushStatus('This exact wiring installation is staged. Continue the light test; nothing was sent again.');
      } catch (error) {
        setPushStatus(error.message || 'Candidate readback is still inconclusive. Retry only reads the card.');
        dispatchAction({ type: 'fail', error: error.message || 'Candidate readback unavailable.' });
      }
      return;
    }
    if (!pending?.awaitingRestartConfirmation) return pushToCard(pending);
    let cardVerified = pending.cardVerified === true;
    setPushStatus('Reading the card again before retrying…');
    dispatchAction({ type: 'retry' });
    try {
      const verification = await waitForCardDeploymentVerification(pending.prepared, {
        readEvidence: () => readReadyDeploymentEvidence(pending.host),
        attempts: 1,
        intervalMs: 0,
        requireReady: true,
      });
      cardVerified = true;
      await publishVerifiedReadiness(pending.prepared, pending.host);
      assertCurrentAttempt(pending);
      dispatchAction({ type: 'confirm' });
      markProjectInstalled({
        revision: pending.revision,
        generation: pending.generation,
        cardId: verification.cardId,
        projectRevision: pending.prepared.config.projectRevision,
        projectFingerprint: pending.prepared.config.projectFingerprint,
      });
      markCardLookConfirmed({ ...(standaloneController?.defaultLook || {}), syncZones: true });
      failedAttemptRef.current = null;
      setPushStatus(`Installed revision ${pending.revision} on card · ${pending.zoneCount} zone${pending.zoneCount === 1 ? '' : 's'} at ${pending.host}`);
      if (pending.compSentences?.length) showCompSaveNotice(pending.compSentences);
      onInstalled?.();
      writeOfflineBackup(pending.host);
    } catch (error) {
      const message = error?.reason === 'project-changed'
        ? `Installed revision ${pending.revision} on the card, but the Studio project changed. Start a new install for the current Studio project.`
        : cardVerified
          ? `Revision ${pending.revision} was verified on the card. Studio could not finish refreshing its status (${error?.reason || 'readback unavailable'}). Retry only reads the card.`
          : `Studio still cannot verify revision ${pending.revision} on the card (${error?.reason || 'readback unavailable'}). Retry only reads the card; use ${actionLabel} to start a new send.`;
      failedAttemptRef.current = { ...pending, cardVerified, verifyReason: error?.reason };
      dispatchAction({ type: 'fail', error: message });
      setPushStatus(message);
    }
  };

  const startWiringTest = async () => {
    if (!wiringCandidate) return undefined;
    return withCardWriteOwnership('activate-wiring', wiringCandidate.attempt.host, () => withStudioHardwareOperation('activate-wiring', async () => {
    setWiringTestState('starting');
    setPushStatus('Restarting the card with the test wiring…');
    // FS3: Card Home reads the card's silence during this restart as the
    // light test, not a lost card. Wording only; the card link is untouched.
    setLightTestActivity('starting');
    try {
      assertCurrentAttempt(wiringCandidate.attempt);
      const testingStatus = await activateAndWaitForCardWiring(wiringCandidate.activationId, {
        host: wiringCandidate.attempt.host,
        transport: getCardLinkState().transport,
        timeoutMs: CARD_RESTART_WAIT_MS,
        requestTimeoutMs: CARD_SLOW_READ_MS,
      });
      setWiringCandidate(current => current ? {
        ...current,
        expiresAt: Date.now() + (testingStatus.remainingMs || 90000),
        expiryChecks: 0,
      } : current);
      await showActiveWiringTest(wiringCandidate.attempt);
    } catch (error) {
      setLightTestActivity('');
      const exactStaged = error.reason === 'activation-staged' && classifyCardDeploymentResume({
        ...wiringCandidate.attempt.prepared, activationId: wiringCandidate.activationId,
      }, error.response) === 'resume-activation';
      setWiringTestState(exactStaged ? 'staged' : 'activation-unverified');
      setPushStatus(error.message || 'Studio could not read the light test status. Check again before starting or confirming a test.');
    }
    }));
  };

  const readWiringActivation = async () => {
    if (!wiringCandidate) return;
    setWiringTestState('checking-activation');
    try {
      const { attempt, activationId } = wiringCandidate;
      assertCurrentAttempt(attempt);
      const status = await getCardWiringStatus({
        host: attempt.host, transport: getCardLinkState().transport, timeoutMs: CARD_SLOW_READ_MS,
      });
      const next = classifyCardDeploymentResume({ ...attempt.prepared, activationId }, status);
      if (next === 'resume-activation') {
        setWiringTestState('staged');
        setPushStatus('This exact wiring change is staged. Start the light test when ready.');
      } else if (status.state === 'testing' && (next === 'resume-physical-test' || next === 'resume-confirmation')) {
        setWiringCandidate({ ...wiringCandidate, expiresAt: Date.now() + status.remainingMs, expiryChecks: 0 });
        await showActiveWiringTest(attempt);
      } else if (next === 'stage-new' && status.cardId === attempt.prepared.cardId && status.buildId === attempt.prepared.buildId) {
        setWiringCandidate(null);
        setWiringTestState('idle');
        dispatchAction({ type: 'reset' });
        setPushStatus('This card no longer has the light test. Read the current setup before sending another change.');
      } else {
        throw new CardPushError('candidate-conflict', 'This card did not report the same wiring change. Restore the setup or read the card again.');
      }
    } catch (error) {
      setWiringTestState('activation-unverified');
      setPushStatus(error.message || 'Studio could not read the light test status. Check again.');
    }
  };

  const finishWiringTest = async visible => {
    if (!wiringCandidate) return;
    let confirmedAttempt = null;
    await withCardWriteOwnership('finish-wiring', wiringCandidate.attempt.host, () => withStudioHardwareOperation('finish-wiring', async () => {
    if (!wiringCandidate) return;
    setWiringTestState(visible ? 'confirming' : 'rolling-back');
    setLightTestActivity('finishing');
    try {
      if (visible) {
        assertCurrentAttempt(wiringCandidate.attempt);
        try {
          await verifyWiringTestOutput(wiringCandidate.attempt);
        } catch (error) {
          setWiringTestState('unverified');
          setPushStatus(error.message);
          return;
        }
        await confirmCardWiringCandidate(wiringCandidate.activationId, {
          host: wiringCandidate.attempt.host,
          transport: getCardLinkState().transport,
          timeoutMs: CARD_SLOW_READ_MS,
        });
        setPushStatus('Verifying the confirmed wiring on the card…');
        const { verification } = await waitForReadyDeploymentVerification(
          wiringCandidate.attempt.prepared,
          wiringCandidate.attempt.host,
          { timeoutMs: CARD_SLOW_READ_MS },
        );
        assertCurrentAttempt(wiringCandidate.attempt);
        dispatchAction({ type: 'confirm' });
        markProjectInstalled({
          revision: wiringCandidate.attempt.revision,
          generation: wiringCandidate.attempt.generation,
          cardId: verification.cardId,
          projectRevision: wiringCandidate.attempt.prepared.config.projectRevision,
          projectFingerprint: wiringCandidate.attempt.prepared.config.projectFingerprint,
        });
        markCardLookConfirmed({ ...(standaloneController?.defaultLook || {}), syncZones: true });
        setPushStatus(`Wiring confirmed. Revision ${wiringCandidate.attempt.revision} is now the card’s working setup.`);
        setWiringTestState('confirmed');
        confirmedAttempt = wiringCandidate.attempt;
      } else {
        assertCurrentAttempt(wiringCandidate.attempt);
        await rollbackCardWiringCandidate(wiringCandidate.activationId, { host: wiringCandidate.attempt.host, transport: getCardLinkState().transport });
        failedAttemptRef.current = wiringCandidate.attempt;
        dispatchAction({ type: 'fail', error: 'Wiring test rolled back.' });
        setPushStatus(installerSetup
          ? 'Restored the last working setup. Check the strip’s connection before testing again.'
          : 'Restored the last working setup. Use Find my LED wire before trying again.');
        setWiringTestState('rolled-back');
      }
      setWiringCandidate(null);
    } catch (error) {
      setWiringTestState('failed');
      setPushStatus(error.message || 'The card could not finish the wiring test. It will roll back automatically when the timer ends.');
    } finally {
      setLightTestActivity('');
    }
    }));
    if (!confirmedAttempt) return;
    try {
      await publishVerifiedReadiness(confirmedAttempt.prepared, confirmedAttempt.host, CARD_SLOW_READ_MS);
      const { mediaProject, prepared } = confirmedAttempt;
      const confirmedRunIds = (mediaProject?.compiledWiring?.runs || []).filter(run => run.type === 'strip').map(run => run.id);
      recordInstallerWiringConfirmation({ cardId: prepared.cardId, projectId: confirmedAttempt.projectId, wiring: mediaProject?.wiring, confirmedRunIds });
      onInstalled?.();
    } catch (error) {
      dispatchAction({ type: 'fail', error: 'The confirmed card status did not reach Studio.' });
      setPushStatus(error.message || 'The wiring is confirmed, but Studio could not refresh the card. Read this card again before opening Patterns.');
    }
  };

  const pushing = action.status === 'pending' && wiringTestState === 'idle';
  const wiringTransactionActive = Boolean(wiringCandidate);
  useEffect(() => {
    if (!['testing', 'unverified'].includes(wiringTestState) || !wiringCandidate?.expiresAt) return undefined;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const status = await getCardWiringStatus({ host: wiringCandidate.attempt.host, transport: getCardLinkState().transport });
        if (cancelled) return;
        const expectedCardId = wiringCandidate.attempt.prepared?.cardId;
        const expectedBuildId = wiringCandidate.attempt.prepared?.buildId;
        const exactCard = (!expectedCardId || status.cardId === expectedCardId)
          && (!expectedBuildId || status.buildId === expectedBuildId);
        if (!exactCard) {
          failedAttemptRef.current = wiringCandidate.attempt;
          setWiringCandidate(null);
          setWiringTestState('failed');
          dispatchAction({ type: 'fail', error: 'The card identity changed while the light test was open.' });
          setPushStatus('A different card or firmware build answered. Read this card again before retrying.');
          return;
        }
        if (status.hasCandidate && status.activationId === wiringCandidate.activationId && status.state === 'testing') {
          setWiringCandidate(current => current ? {
            ...current,
            expiresAt: Date.now() + Math.max(status.remainingMs || 1000, 1000),
            expiryChecks: 0,
          } : current);
          return;
        }
        failedAttemptRef.current = wiringCandidate.attempt;
        setWiringCandidate(null);
        if (!status.hasCandidate && ['known-good', 'rolled-back'].includes(status.state)) {
          setWiringTestState('rolled-back');
          dispatchAction({ type: 'fail', error: 'The card restored its working setup before the light test was confirmed.' });
          setPushStatus('The light test expired, so the card restored its working setup. Start the install again when you can check the lights.');
        } else {
          setWiringTestState('failed');
          dispatchAction({ type: 'fail', error: 'The card returned a different light-test state.' });
          setPushStatus('Studio could not confirm how the light test ended. Read this card again before retrying.');
        }
      } catch (error) {
        if (cancelled) return;
        // An expired light test restarts the card back to its working setup
        // (about 14 s on the real card). Four quick checks ended a healthy
        // restart with "did not answer"; keep asking up to the save's
        // restart limit, and say what is happening (follow-up F-B3).
        const checks = Number(wiringCandidate.expiryChecks || 0) + 1;
        const quietSince = wiringCandidate.expiryQuietSince || Date.now();
        if (Date.now() - quietSince < CARD_RESTART_WAIT_MS) {
          if (checks === 1) setPushStatus('The light test ended. The card is restarting to its working setup…');
          setWiringCandidate(current => current ? {
            ...current, expiresAt: Date.now() + 1000, expiryChecks: checks, expiryQuietSince: quietSince,
          } : current);
        } else {
          failedAttemptRef.current = wiringCandidate.attempt;
          setWiringCandidate(null);
          setWiringTestState('failed');
          dispatchAction({ type: 'fail', error: 'The card has not come back since the light test ended (45 s).' });
          setPushStatus('The card has not come back since the light test ended (45 s). Check it has power and is on this Wi-Fi, then read it again.');
        }
      }
    }, Math.max(0, wiringCandidate.expiresAt - Date.now()) + 250);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [wiringCandidate, wiringTestState]);
  // A fresh stage starts its own light test (see the stage-new branch above).
  // Nothing about the protection moves: the card still holds its last working
  // setup, puts it back on its own if nobody confirms, and the confirm stays a
  // deliberate press beside "No, restore working setup".
  // A control that goes away mid light test leaves no signal behind (FS3).
  useEffect(() => () => setLightTestActivity(''), []);
  const testAfterStageRef = useRef('');
  useEffect(() => {
    if (wiringTestState !== 'staged' || !wiringCandidate?.activationId) return;
    if (testAfterStageRef.current !== wiringCandidate.activationId) return;
    testAfterStageRef.current = '';
    void startWiringTest();
  }, [wiringCandidate, wiringTestState]);
  const autoStartedRef = useRef(false);
  useEffect(() => {
    if (!autoStart || disabled || autoStartedRef.current) return;
    autoStartedRef.current = true;
    void pushToCard(null, { readOnlyCandidate: resumeCandidate });
  }, [autoStart, disabled, resumeCandidate]);
  const discardOldCandidateAndRetry = async () => {
    if (!candidateConflict?.activationId) return;
    let cleared = false;
    await withStudioHardwareOperation('finish-wiring', async () => {
      setPushStatus('Discarding the unfinished light test…');
      try {
        await rollbackCardWiringCandidate(candidateConflict.activationId, { host: candidateConflict.host, transport: getCardLinkState().transport });
        setPushStatus('Reconnecting to this card…');
        await waitForCardAfterCandidateRollback(candidateConflict.host, candidateConflict);
        setCandidateConflict(null);
        failedAttemptRef.current = null;
        cleared = true;
      } catch (error) {
        setPushStatus(error.message || 'The unfinished light test could not be discarded. The working setup is still safe.');
      }
    });
    if (cleared) {
      if (candidateConflict.readOnlyCandidate) {
        setPushStatus('Staged change discarded. The working setup remains on the card. Start a new install when ready.');
      } else {
        await pushToCard();
      }
    }
  };
  const openInstaller = () => {
    const host = failedAttemptRef.current?.host || getCardHostname();
    const url = new URL(buildCardConfigHandoffUrl(host, pushFallbackPackage));
    openLocalCardPage(host, {
      path: `${url.pathname}${url.search}${url.hash}`,
      reason: 'card-installer',
    });
  };

  return (
    <div className="la-card-push">
      {writeOwnerConflict && (
        <div className="la-card-push-banner is-err" role="alert" data-testid="card-write-owner-conflict">
          {writeOwnerConflict.message}
        </div>
      )}
      {!wiringTransactionActive && <div className="la-card-push-row">
        <button
          className={yieldPrimary ? 'btn la-card-push-btn' : 'btn primary la-card-push-btn'}
          data-testid="layout-send-to-card"
          disabled={disabled || resumeCandidate || pushing || wiringTransactionActive}
          onClick={() => pushToCard()}
          data-tooltip="Send this verified project to the card, replacing its active project after card verification."
        >
          <span className={`la-card-push-dot${connected ? ' on' : ' off'}`}/>
          <span className="la-card-push-label">{pushing ? 'Saving…' : actionLabel}<small>{connected ? 'Ready' : 'Connect first'}</small></span>
        </button>
        {connected && !pushing && (
          <button type="button" className="btn la-card-wall-btn" data-testid="layout-check-wall"
                  disabled={wallCheck?.running}
                  onClick={() => { void checkWall(); }}
                  title="Read what the card's lights are showing and compare it with this project. Changes nothing on the card."
                  data-tooltip="Read what the card's lights are showing and compare it with this project. Changes nothing on the card.">
            {wallCheck?.running ? 'Checking…' : 'Check the wall'}
          </button>
        )}
        {children}
      </div>}
      {wallCheck && !wallCheck.running && (
        <div className={`la-card-push-banner ${wallCheck.ok ? 'is-ok' : 'is-err'}`} role="status" data-testid="wall-check-result">
          {wallCheck.sentence}
        </div>
      )}

      {staleCardConflict && (
        <div className="la-card-push-banner is-pending" data-testid="stale-card-conflict" role="status">
          This card was changed from another window.
          <div className="lw-setup-banner-actions">
            <button type="button" className="btn primary" title="Open the project now on the card. Your copy here is kept as a saved project." data-tooltip="Open the project now on the card. Your copy here is kept as a saved project." onClick={() => { setStaleCardConflict(false); void openCardProject({ keepCopy: true }); }}>Open the card&rsquo;s version</button>
            <button type="button" className="btn" title="Replace the card's project with the one open here." data-tooltip="Replace the card's project with the one open here." onClick={() => { saveAnywayRef.current = true; setStaleCardConflict(false); void pushToCard(); }}>Save mine anyway</button>
          </div>
        </div>
      )}
      {pushStatus && !(installerSetup && wiringTestState === 'testing') && (
        <div
          className={`la-card-push-banner ${action.status === 'confirmed' ? 'is-ok' : action.status === 'failed' ? 'is-err' : 'is-pending'}`}
          {...(installAlreadyCurrent
            ? { 'data-testid': 'card-install-already-current' }
            : installRestarting ? { 'data-testid': 'card-install-restarting' } : {})}
        >
          {(action.status === 'pending' || pushStatus === 'Checking card…' || clearState === 'busy') && <span className="lw-notice-spinner" aria-hidden="true" />}
          {pushStatus}
          {staleLookIds.length > 0 && <StackSectionLinks lookIds={staleLookIds} looks={standaloneController.looks} />}
          {storageFull && cardHoldsTemporarySetup && (
            <button type="button" className="btn primary" data-testid="card-install-clear-temporary" disabled={clearState === 'busy'}
              title="Remove the temporary Find-my-strips setup from the card so your project has room." data-tooltip="Remove the temporary Find-my-strips setup from the card so your project has room." onClick={() => void clearTemporarySetupHere()}>
              Clear temporary setup
            </button>
          )}
          {action.status === 'failed' && !failedAttemptRef.current?.awaitingRestartConfirmation && action.confirmedRevision != null && <p>Confirmed revision {action.confirmedRevision} remains on the card.</p>}
          {pushFallbackJson && (
            <div className="lw-wire-recovery" role="group" aria-label="Mixed-content recovery">
              <textarea readOnly value={pushFallbackJson} onClick={e => e.target.select()} className="la-card-push-fallback"/>
              <button className="btn" title="Copy the installer JSON so it can be pasted into the card's onboard page." data-tooltip="Copy the installer JSON so it can be pasted into the card's onboard page." onClick={() => navigator.clipboard?.writeText(pushFallbackJson)}>Copy payload</button>
              <button className="btn" title="Open the paired card's local installer with this project ready to apply." data-tooltip="Open the paired card's local installer with this project ready to apply." onClick={openInstaller}>Open installer</button>
            </div>
          )}
          {candidateConflict?.activationId ? (
            <button className="btn" data-testid="discard-candidate-and-retry" title="Discard the unfinished card light test and keep the working setup." data-tooltip="Discard the unfinished card light test and keep the working setup." onClick={() => void discardOldCandidateAndRetry()}>{candidateConflict.readOnlyCandidate ? 'Discard staged change' : 'Discard old test and retry'}</button>
          ) : installerSetup && wiringTestState === 'rolled-back' ? (
            <a className="btn" href="#screen=layout&mode=draw&installer=1">Back to strips</a>
          ) : action.status === 'failed' && (
            <button className="btn" title="Try the failed card installation again using the same prepared project." data-tooltip="Try the failed card installation again using the same prepared project." onClick={() => void retryAfterCardRestart()}>Retry</button>
          )}
        </div>
      )}
      {lookLoss && (
        <div className="lw-setup-banner" role="alert" data-testid="look-loss-guard">
          <p className="hh">The card holds: {lookLoss.cardIds.join(', ')}. This save would send: {lookLoss.sentIds.join(', ') || 'no looks'}.</p>
          <div className="lw-setup-banner-actions">
            <button type="button" className="btn primary" title="Read the card's looks again and add the ones this project is missing. Nothing is sent until you save." data-tooltip="Read the card's looks again and add the ones this project is missing. Nothing is sent until you save." data-testid="look-loss-keep" onClick={() => void keepCardLooks()}>Keep the card&rsquo;s looks</button>
            <button type="button" className="btn" title="Save this project as it is, removing the listed looks from the card." data-tooltip="Save this project as it is, removing the listed looks from the card." data-testid="look-loss-replace" onClick={() => { allowLookRemovalRef.current = true; setLookLoss(null); void pushToCard(null); }}>Replace anyway</button>
          </div>
        </div>
      )}
      {wiringCandidate && (
        <section className="lw-wiring-candidate" aria-label="Wiring safety check" data-installer-setup={installerSetup || undefined}>
          {/* This is the SECOND time the owner is asked to look at the lights,
              and it is not Studio repeating itself: the card is holding its
              previous working wiring and will put it back on its own unless a
              human confirms. Saying which ask this is stops it reading as the
              same question twice. */}
          {installerSetup && <InstallerSetupProgress step="test" />}
          <strong>{installerSetup
            ? (wiringTestState === 'testing' ? 'Are all the lights steady?' : 'Test the lights')
            : (wiringTestState === 'testing' ? 'Last look — do the lights still look right?' : 'One last check on the card itself')}</strong>
          <p>{installerSetup
            ? (wiringTestState === 'testing'
              ? 'Look at each strip below. If one is dark or flickers, restore the previous setup.'
              : 'The card keeps your previous setup until you confirm the lights. If a strip is dark, check the connector and power, then try again.')
            : (wiringTestState === 'testing'
            ? 'The card is running your new wiring now. Confirming makes it permanent; if you say nothing, the card puts its old setup back by itself.'
            : 'The card keeps its last working setup until you confirm this one on the real lights. Nothing is permanent yet.')}</p>
          {installerSetup && wiringTestState === 'testing' && trialLabels.length > 0 && (
            <ul className="lw-installer-test-strips" aria-label="Strips to check">
              {trialLabels.map(({ id, pin, names }) => <li key={id}><strong>{formatGpio(pin)}</strong> {names.join(', ')}</li>)}
            </ul>
          )}
          {wiringTestState === 'staged' || wiringTestState === 'failed' ? (
            <div><button className="btn primary" title="Restart the card using the staged wiring so you can check the real LEDs before committing it." data-tooltip="Restart the card using the staged wiring so you can check the real LEDs before committing it." data-testid="wiring-test-start" onClick={startWiringTest}>Start light test</button><button className="btn" title="Discard the staged wiring change and keep the card's last working setup." data-tooltip="Discard the staged wiring change and keep the card's last working setup." data-testid="wiring-test-cancel" onClick={() => finishWiringTest(false)}>Cancel change</button></div>
          ) : wiringTestState === 'activation-unverified' ? (
            <div>
              <button type="button" className="btn primary" title="Read the card’s current test status without starting the test again." data-tooltip="Read the card’s current test status without starting the test again." data-testid="wiring-test-read-status" onClick={readWiringActivation}>Read test status</button>
              <button type="button" className="btn" title="Discard this wiring change and keep the card’s last working setup." data-tooltip="Discard this wiring change and keep the card’s last working setup." data-testid="wiring-test-cancel" onClick={() => finishWiringTest(false)}>Cancel change</button>
            </div>
          ) : wiringTestState === 'testing' ? (
            <div><button className="btn primary" title="Confirm the real light test passed and make this wiring the card's working setup." data-tooltip="Confirm the real light test passed and make this wiring the card's working setup." data-testid="wiring-test-confirm" onClick={() => finishWiringTest(true)}>{installerSetup ? 'Keep this setup' : 'The lights look correct'}</button><button className="btn" title="Reject the tested wiring and restore the card's last working setup." data-tooltip="Reject the tested wiring and restore the card's last working setup." data-testid="wiring-test-restore" onClick={() => finishWiringTest(false)}>{installerSetup ? 'Restore previous setup' : 'No, restore working setup'}</button></div>
          ) : wiringTestState === 'unverified' ? (
            <div><button className="btn" title="Read the card again to check whether the tested outputs are ready." data-tooltip="Read the card again to check whether the tested outputs are ready." data-testid="wiring-test-check-outputs" onClick={() => void showActiveWiringTest(wiringCandidate.attempt)}>Check outputs again</button><button className="btn primary" title="Reject the tested wiring and restore the card's last working setup." data-tooltip="Reject the tested wiring and restore the card's last working setup." data-testid="wiring-test-restore" onClick={() => finishWiringTest(false)}>{installerSetup ? 'Restore previous setup' : 'Restore working setup'}</button></div>
          ) : <p>Working…</p>}
        </section>
      )}
    </div>
  );
}
