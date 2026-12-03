import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AutomaticInstallScreen, TechnicianFlashScreen } from './lw-flash.jsx';
import { InstallerScreen } from './lw-installer.jsx';
import { FirstRunGuide } from '../components/card/FirstRunGuide.jsx';
import { CardFacts } from '../components/card/CardFacts.jsx';
import { useCardHomeName } from './useCardHomeName.js';
import { IconHardware, IconRecovery, IconSupport } from '../components/card/CardIcons.jsx';
import { deriveStudioArrivalReadiness } from '../lib/studioArrivalReadiness.js';
import { BoardManager, BoardManagerEntry } from '../components/card/BoardManager.jsx';
import { CardInstallAction } from '../components/card/CardInstallAction.jsx';
import { DeploymentCheckPanel } from '../components/card/DeploymentCheckPanel.jsx';
import { ProductionScreen } from './lw-production.jsx';
import { SettingsScreen } from './lw-settings.jsx';
import { SetupScreen } from './lw-setup.jsx';
import { useCardActions } from './CardActionsProvider.jsx';
import { useSetupJourney, useCommissioningFlow } from '../hooks/useSetupJourney.js';
import { ladderOwnsPrimary as deriveLadderOwnsPrimary, showFreshWorkerStart } from '../lib/setupJourneyInputs.js';
import { cardRouteFromHash, consumeCardSectionNavigation, DEFAULT_CARD_SECTION } from './cardWorkspaceRoute.js';
import { cardLinkReasonText, getCardLinkState, isCardLinkConnected } from '../lib/cardLink.js';
import { loadProductionJobFromIndexEntry, loadProductionJobIndex } from '../lib/productionJobPackage.js';
import { readCardProjectEvidence, readCardStatusEnvelope } from '../lib/cardPushClient.js';
import { recoverCardLightsVerified, requireExactReadyCardStatus } from '../lib/cardRecoverLights.js';
import { withStudioHardwareOperation } from '../lib/studioHardwareOperation.js';
import { clearCardProject } from '../lib/cardClearProject.js';
import { guardedResolutionRun, resolvedMatchKey } from '../lib/cardProjectAdoption.js';
import { describeResolvedCardProject } from '../lib/cardProjectResolver.js';
import { readPersistedCardIdentity } from '../lib/cardIdentity.js';
import { cardConnectionOptionsFor, normalizeCardHost, readStoredCardHost } from '../lib/cardConnection.js';
import { isBenchProjectEvidence, BENCH_PROJECT_ID } from '../lib/benchConfig.js';
import { deriveCardLifecycle } from '../lib/cardLifecycle.js';
import {
  CARD_LINK_JOURNAL_LIMIT,
  clearCardLinkJournal,
  formatCardLinkJournal,
  readCardLinkJournal,
  summarizeCardLinkJournal,
} from '../lib/cardLinkJournal.js';

// navigateStudio (the `go` prop) takes a bare screen key, not the `screen=…`
// hash fragment that STRIP_DISCOVERY_ROUTE holds — passing the fragment fell
// through normalizeView() and silently landed on Layout.
const STRIP_DISCOVERY_VIEW = 'discovery';
import {
  clearAbandonedCardEditIntent,
  isCardEditIntentAbandoned,
  readCardEditIntent,
} from '../lib/cardEditIntent.js';
import {
  clearCardEditAuthorization,
  issueCardEditAuthorization,
  issueSignedProductionCardEditAuthorization,
} from '../lib/cardEditAuthorization.js';

// A planned restart is still running, or the link is re-reading the card
// right after one: the card is not ready, and that is expected.
function cardRestartingOrRereading(link, lifecycleState = '') {
  // The same states Card Home already shows as "Card restarted — verifying" /
  // "Checking card…": the card is being re-read, not broken.
  if (['verifying', 'connecting', 'confirming'].includes(lifecycleState)) return true;
  if (!link) return false;
  if (Number(link.plannedRestartUntil || 0) > Date.now()) return true;
  return link.state === 'revalidating' || link.state === 'connecting' || link.state === 'reconnecting';
}

const SECTION_HEADINGS = Object.freeze({
  settings: 'Hardware settings',
  support: 'Support',
  install: 'Install or update',
  preferences: 'Preferences',
  workshop: 'Batch production',
  boards: 'Board Manager',
});

const SUPPORT_TOOLS = [
  ['technician', 'Technician firmware & logs', 'Manual firmware, offsets, erase controls, and serial output.'],
  ['guide', 'GPIO & install guide', 'Wiring pins, installation steps, and bench signoff.'],
  ['json', 'Designer JSON', 'Inspect the exact configuration Studio would write.'],
  ['recovery', 'Recovery', 'Reconnect and inspect the card.'],
  ['deployment', 'Deployment check', 'Verify this site’s signed release from the browser.'],
  ['connection-log', 'Connection log', 'Read and copy recorded connection changes.'],
  ['workshop', 'Batch production', 'Signed jobs, card identity, and pass records.'],
];

function PublicWorkerStart({ onStartLayout, onOpenProjects, onSetUpCard }) {
  return (
    <div className="lw-worker-start" data-testid="public-worker-start" role="group" aria-label="Start">
      <button type="button" className="lw-worker-start-path btn primary" data-testid="setup-connect-card" onClick={onSetUpCard}>
        <strong>Set up this card</strong>
      </button>
      <button type="button" className="lw-worker-start-path" onClick={onStartLayout}>
        <strong>Start a layout</strong>
      </button>
      <button type="button" className="lw-worker-start-path" onClick={onOpenProjects}>
        <strong>Open saved work</strong>
      </button>
    </div>
  );
}

function cardEditIntent() {
  return readCardEditIntent(window.location.search);
}

// Card Home's evidence panels — formerly the whole "Card status" overview.
// The status verdict and the next-action verdict now live in the Setup
// journey rendered above these panels (SetupScreen: identity row + 4-phase
// ladder), so what remains here is the connected-state evidence the overview
// always carried: the lifecycle-keyed presentation of a card that is actually
// answering, the matching-card-project offer with its guarded adoption
// machine, checks & recovery, and the batch-production link.
// The last health result per card, so the Health row is never wallpaper:
// it says when the card was last read and what it said.
const HEALTH_MEMORY_KEY = 'lw_card_health_v1';
function readHealthMemory(cardId) {
  if (!cardId || typeof window === 'undefined') return null;
  try {
    const all = JSON.parse(window.localStorage.getItem(HEALTH_MEMORY_KEY) || '{}');
    const entry = all && typeof all === 'object' ? all[cardId] : null;
    return entry && typeof entry === 'object' ? entry : null;
  } catch {
    return null;
  }
}
function writeHealthMemory(cardId, entry) {
  if (!cardId || typeof window === 'undefined') return;
  try {
    const all = JSON.parse(window.localStorage.getItem(HEALTH_MEMORY_KEY) || '{}');
    window.localStorage.setItem(HEALTH_MEMORY_KEY, JSON.stringify({ ...(all && typeof all === 'object' ? all : {}), [cardId]: entry }));
  } catch {
    // Without storage the row just says "not checked yet" next time.
  }
}

function CardHomePanels({
  connected,
  cardHost,
  cardLink,
  cardLifecycle,
  onConnectCard,
  onOpenConnectionCenter,
  onOpenSection,
  replaceProject,
  currentProject,
  projectGeneration,
  activeCloudProjects = [],
  browserProjects = [],
  readBrowserProjects,
  readCloudProject,
  openMatchingCardProject,
  saveBeforeCardProjectSwitch,
  isProjectSwitchSnapshotCurrent,
  onMatchedProjectLoaded,
  onMatchedProjectVerified,
  onStartNewProject,
  suppressMatchingProject = false,
  yieldPrimary = false,
  wiringTestActive = false,
  blackedOut = false,
  firmwareStatus = null,
  arrival,
  pendingInstallationVerification,
  countEditor = null,
}) {
  const cardActions = useCardActions();
  const [matchingProjectState, setMatchingProjectState] = useState({ status: 'idle', message: '' });
  const [hardwareActionState, setHardwareActionState] = useState({ status: 'idle', message: '' });
  const healthCardId = cardLink?.card?.id || cardLink?.readiness?.cardId || '';
  const [lastHealth, setLastHealth] = useState(() => readHealthMemory(healthCardId));
  useEffect(() => { setLastHealth(readHealthMemory(healthCardId)); }, [healthCardId]);
  const rememberHealth = (status, message) => {
    const entry = { at: new Date().toISOString(), status, message };
    writeHealthMemory(healthCardId, entry);
    setLastHealth(entry);
  };
  const resolutionContextRef = useRef(null);
  const projectSwitchInFlightRef = useRef(false);
  const cardProjectProbeRef = useRef('');
  const pendingCardProjectProbeRef = useRef(null);
  // F18: which edit intent (if any) has already been routed to Patterns after
  // a refused resolved-adoption run, so a re-render carrying the SAME refusal
  // does not navigate twice. A fresh intent (owner asks for a different look)
  // is a different value and is allowed through again.
  const editIntentPatternRouteRef = useRef('');
  const [cardProjectProbeRevision, requestCardProjectProbe] = React.useReducer(value => value + 1, 0);
  resolutionContextRef.current = {
    browserProjects,
    cardLink,
    currentProject,
    projectGeneration,
    ready: cardLink ? isCardLinkConnected(cardLink) : connected,
  };

  const identity = cardLink?.identity?.name
    || cardLink?.identity?.id
    || cardLink?.card?.name
    || cardLink?.card?.id
    || cardLink?.cardName
    || cardLink?.cardId
    || cardLink?.host
    || cardHost;
  const ready = cardLink ? isCardLinkConnected(cardLink) : connected;
  const state = cardLink?.state || (ready ? 'connected-direct' : 'disconnected');
  const activity = cardLink?.activity || 'idle';
  const verifiedTransport = Boolean(cardLink?.card?.id && (
    state === 'connected-direct' || state === 'connected-bridge'
  ));
  const blankCard = verifiedTransport && cardLink?.cardBlank === true;
  // Prefer the card's own claim: new firmware reports provisionalSetup on
  // /api/status when the stored config carries "provisional": true
  // (cardLink.readiness is the raw status envelope). Older firmware never
  // sends the field, so the projectId string match stays as the fallback that
  // recognizes bench configs written before the flag existed (finding #5).
  // One authority for "is this the temporary Find-my-strips setup?", reading the
  // card's own answer in BOTH directions. The `||` here meant a card that had
  // explicitly said provisionalSetup:false still matched on the bench project
  // id — which a properly installed discovery-derived project keeps — so the
  // detected state told the owner their finished card was running a temporary
  // setup, directly under a banner saying it was already set up.
  const benchProject = isBenchProjectEvidence(cardLink?.readiness || {});
  // The card is already holding the project that is open in Studio, so there is
  // nothing to "load".
  const cardHoldsOpenProject = Boolean(
    String(cardLink?.readiness?.projectId || '').trim()
    && String(cardLink.readiness.projectId).trim() === String(currentProject?.id || '').trim(),
  );
  const matchingProjectOffer = matchingProjectState.status !== 'idle'
    || Boolean(cardLink?.readiness?.productionJobId)
    || Boolean(cardLink?.readiness?.productionJobDigest);

  // Detected-state presentation, keyed off the ONE diagnosis authority
  // (deriveCardLifecycle) instead of a private raw-link ladder. Each row
  // reproduces the copy the old ladder showed for the links that produce that
  // lifecycle state; the only extra inputs are the bench/blank/identity
  // evidence this component already probes. The shell passes its lifecycle
  // (computed with the open project and firmware-update evidence); a bare
  // render derives the same diagnosis from the link alone — the rows below
  // treat `ready` and `project-mismatch` identically, so the missing project
  // input cannot change what renders.
  const lifecycle = cardLifecycle || deriveCardLifecycle({ link: cardLink || {} });
  // Legacy shape: a caller with no cardLink object at all only says
  // `connected` — honor it as the ready presentation, as the old ladder did.
  const lifecycleState = !cardLink && connected ? 'ready' : lifecycle.state;
  const lifecycleReason = cardLink ? lifecycle.reason : '';
  const factoryCardAwaitingSetup = lifecycleState === 'setup-required' && blankCard
    && !benchProject && !String(cardLink?.readiness?.projectId || '').trim();

  const presentations = {
    operationFailed: () => ({
      tone: 'failure',
      message: 'The last card operation failed. Reconnect and inspect the card before retrying it.',
    }),
    cardRestarted: () => ({
      tone: 'connecting',
      message: 'Card restarted — verifying the exact card, firmware, and project before commands resume.',
    }),
    // A save restarts the card on purpose; this is that restart, not a fault.
    restartingAfterSave: () => ({
      tone: 'connecting',
      message: 'Restarting the card to apply the save. This takes about 15 seconds.',
    }),
    checkingStability: () => ({
      tone: 'connecting',
      message: 'Checking card. Studio is waiting for two stable exact status checks before commands resume.',
    }),
    stoppedResponding: () => ({
      tone: 'connecting',
      message: 'Card stopped responding. Studio is reconnecting and will require fresh status before commands resume.',
    }),
    recoveringOperation: () => ({
      tone: 'connecting',
      message: 'Studio is recovering the last card operation. Keep this page open until the result is confirmed.',
    }),
    pendingOperation: () => ({
      tone: 'connecting',
      message: 'A card operation is in progress. Keep this page open until Studio confirms the result.',
    }),
    connecting: () => ({
      tone: 'connecting',
      message: 'Studio is looking for the card. Keep the card page open while its identity is verified.',
    }),
    blank: () => ({
      tone: factoryCardAwaitingSetup ? 'connected' : 'failure',
      message: factoryCardAwaitingSetup
        ? 'This factory card is connected and ready for setup. Continue with the next setup step.'
        : 'Blank — load a project, or find this card’s strips first.',
    }),
    bench: () => ({
      tone: 'connecting',
      message: `${identity || 'A Lightweaver card'} is connected, but it is running the temporary Find-my-strips setup — not one of your projects. Install your project to replace it, run Find my strips again, or use Clear temporary setup under Checks & recovery below.`,
    }),
    // `redundant` means: the Setup identity row and the phase ladder directly
    // above already carry this verdict AND its action, so printing it again
    // here is the third telling of one fact. The presentation is still built
    // (other code reads its tone and actions); Home just does not render the
    // Detected-state block for it.
    readyForLightCheck: () => ({
      tone: 'connected',
      redundant: true,
      message: `${identity || 'A Lightweaver card'} is connected and ready for light check.`,
    }),
    checkingEvidence: () => ({
      tone: 'connecting',
      message: 'Checking card. Studio is waiting for complete identity, project, and command readiness evidence.',
    }),
    // Distinct from checkingEvidence on purpose. The card HAS answered, with
    // complete evidence, and that evidence says it is not ready — so telling
    // the owner Studio is "waiting for complete evidence" is untrue, and it
    // reads as a screen that will resolve itself if they wait. It will not.
    // Checks & recovery is rendered for this card now, so there is something
    // real to point at.
    answeringNotReady: () => ({
      tone: 'attention',
      message: `${identity || 'This card'} is answering, but it is not reporting a ready runtime. Run Recover lights below, then check what the strip does.`,
    }),
    foundUnpaired: () => {
      const foundProjectId = cardLink?.discoveredCard?.projectId || '';
      // Same one authority: the card's own provisional answer wins over the
      // bench project id, which a properly installed project keeps forever.
      const foundIsProvisional = isBenchProjectEvidence({
        projectId: foundProjectId,
        ...(typeof cardLink?.readiness?.provisionalSetup === 'boolean'
          ? { provisionalSetup: cardLink.readiness.provisionalSetup } : {}),
      });
      return {
        tone: 'disconnected',
        message: foundIsProvisional
          ? 'Lightweaver found — it is holding an unfinished Find my strips setup, not one of your projects. Tap Connect to pair, then finish setup or install your project.'
          : foundProjectId
            ? 'Lightweaver found, holding a project — tap Connect to pair.'
            : 'Lightweaver found — tap Connect to pair.',
      };
    },
    updateNeeded: failureReason => ({
      tone: 'failure',
      message: `${cardLinkReasonText(failureReason)} Update it before loading changes.`,
    }),
    reasonFailure: failureReason => ({
      tone: 'failure',
      message: `${cardLinkReasonText(failureReason)} Reconnect and inspect the card before loading changes.`,
    }),
    notConnected: () => ({
      tone: 'disconnected',
      message: 'A Lightweaver card is not connected. Connect one to inspect it before installing or loading a project.',
    }),
  };

  let presentation;
  switch (lifecycleState) {
    case 'verifying':
      presentation = lifecycleReason === 'card-restarted'
        ? presentations.cardRestarted()
        : lifecycleReason === 'card-restarting'
          ? presentations.restartingAfterSave()
          : presentations.checkingStability();
      break;
    case 'reconnecting':
      presentation = presentations.stoppedResponding();
      break;
    case 'recovering':
      presentation = presentations.recoveringOperation();
      break;
    case 'connecting':
      presentation = activity === 'pending'
        ? presentations.pendingOperation()
        : presentations.connecting();
      break;
    case 'updating':
    case 'update-recovering':
      // A firmware update in flight is an operation in progress on this
      // surface (the old ladder read the link's pending activity here).
      presentation = presentations.pendingOperation();
      break;
    case 'update-rolled-back':
    case 'target-mismatch':
    case 'project-changed':
      // A blocked or rolled-back update is a failed operation to recover
      // from; the guided detail lives in Setup and the install section.
      presentation = presentations.operationFailed();
      break;
    case 'setup-required':
      presentation = presentations.blank();
      break;
    // Studio's own light test (FS1, FS3): the card is running or restarting
    // into the tested wiring. Neither is "not connected".
    case 'wiring-test':
      presentation = {
        tone: 'connecting',
        redundant: true,
        message: 'Testing lights. Use the final setup controls above to confirm or restore them.',
      };
      break;
    case 'wiring-test-restart':
      presentation = {
        tone: 'connecting',
        message: 'The card is restarting for the light test. This takes about 15 seconds.',
      };
      break;
    case 'confirming':
      presentation = presentations.checkingEvidence();
      break;
    case 'ready':
      presentation = benchProject ? presentations.bench() : presentations.readyForLightCheck();
      break;
    // A connected card holding this project with a different length or newer
    // content is connected. These used to fall to the default branch and say
    // "A Lightweaver card is not connected" beside a Save to card button.
    case 'length-mismatch':
    case 'content-mismatch':
    case 'project-mismatch':
      // Also a command-ready card, but saying "ready for light check" here put
      // a fourth, different account on a screen whose other three lines all
      // said the project still has to be saved. Same fact, same words.
      presentation = benchProject ? presentations.bench() : {
        tone: 'connecting',
        // Identity row says Connection / Installed; the ladder's active task
        // says save it to the card. Same fact, same words, third place.
        redundant: true,
        message: `${identity || 'This Lightweaver'} is connected. The project open in Studio has changed since it was installed — save it to the card to bring them back into step.`,
      };
      break;
    case 'discovery-setup':
      // The temporary Find-my-strips setup, now named by the lifecycle instead
      // of arriving here inside the attention bucket. Same presentation it
      // always had; it just no longer has to be a "failure" to reach it.
      presentation = presentations.bench();
      break;
    case 'found-unpaired':
      presentation = presentations.foundUnpaired();
      break;
    case 'wrong-card':
      presentation = presentations.reasonFailure('wrong-card');
      break;
    case 'update-required':
      presentation = presentations.updateNeeded(lifecycleReason || 'firmware-too-old');
      break;
    case 'attention-required':
      if (activity === 'failed') presentation = presentations.operationFailed();
      else if (ready) presentation = benchProject ? presentations.bench() : presentations.readyForLightCheck();
      else if (verifiedTransport) presentation = presentations.answeringNotReady();
      else if (lifecycleReason && lifecycleReason !== 'never-connected') presentation = presentations.reasonFailure(lifecycleReason);
      else presentation = presentations.notConnected();
      break;
    case 'disconnected':
    default:
      presentation = lifecycleReason && lifecycleReason !== 'never-connected'
        ? presentations.reasonFailure(lifecycleReason)
        : presentations.notConnected();
      break;
  }

  if (wiringTestActive) {
    presentation = {
      tone: 'connecting',
      redundant: true,
      message: 'Testing lights. Use the final setup controls above to confirm or restore them.',
    };
  }

  // Connect actions must be visible: prefer the connection center when the
  // shell provides it, and fall back to the background probe otherwise.
  const openConnection = () => (onOpenConnectionCenter ? onOpenConnectionCenter() : onConnectCard?.());
  const requireExactReadyStatus = (status) => requireExactReadyCardStatus(status, cardLink?.card?.id);
  // W1-6 (b6a9bfa9) / F33 / F33b: every call that reaches the card must route
  // by the link it actually holds, not by guessing "bridge" from the page
  // protocol — see `cardConnectionOptionsFor` in cardConnection.js (F33b
  // moved it there so lw-pattern.jsx's Patterns screen, and F35's install
  // screen, could share it too) for why every card-reaching call goes
  // through one shared builder instead of a plain function or hook scoped to
  // one file.
  const cardConnectionOptions = () => cardConnectionOptionsFor(cardLink, cardHost);
  const verifyHardware = async () => {
    if (hardwareActionState.status === 'loading') return;
    setHardwareActionState({ status: 'loading', message: 'Reading exact card hardware state…' });
    try {
      const status = requireExactReadyStatus(await readCardStatusEnvelope(cardConnectionOptions()));
      const pixels = Number(status.led?.pixels) || Number(cardLink?.card?.pixelCount) || 0;
      const message = `Hardware readback verified for ${status.cardId}${pixels ? ` · ${pixels} LEDs` : ''}. This confirms card state, not visible light output.`;
      setHardwareActionState({ status: 'ok', message });
      rememberHealth('ok', `readback verified${pixels ? `, ${pixels} LEDs` : ''}`);
    } catch (error) {
      const message = error?.message || 'Hardware readback failed. Reconnect the card and try again.';
      setHardwareActionState({ status: 'error', message });
      rememberHealth('error', message);
    }
  };
  const recoverLights = async () => {
    if (hardwareActionState.status === 'loading') return;
    setHardwareActionState({ status: 'loading', message: 'Sending safe warm-white recovery…' });
    try {
      const response = await recoverCardLightsVerified(
        { patternId: 'warm-white', brightness: 0.35, syncZones: true },
        {
          ...cardConnectionOptions(),
          timeoutMs: 3200,
          verifyReadback: { expectedCardId: cardLink?.card?.id },
        },
      );
      setHardwareActionState({
        status: 'ok',
        // On a bench card the honest headline is what did NOT change: leading
        // with "acknowledged" read as success while the thing the owner wanted
        // fixed stayed broken (ui-repair B4).
        message: benchProject
          ? 'The lights were recovered to warm white, but that is all this did: the card is still running the temporary Find-my-strips setup and will return to it after a restart. Use Clear temporary setup below to actually remove it, or install your project to replace it.'
          : `Recovery command ${response?.restarted ? 'survived restart and was' : 'was'} acknowledged with ready-state readback. Check the real LEDs; visible warm white is not confirmed automatically.`,
      });
      rememberHealth('ok', 'lights recovered to warm white');
    } catch (error) {
      const message = error?.message || 'Recovery was not verified. Keep the card powered, reconnect, and retry.';
      setHardwareActionState({ status: 'error', message });
      rememberHealth('error', message);
    }
  };
  // The non-destructive way off a stranded Find-my-strips bench project:
  // clears only the temporary setup (the card keeps its WiFi and name), then
  // the card reboots blank and the ordinary blank-card flow takes over. No
  // browser confirm dialog: the temporary setup contains nothing the owner
  // made, and the firmware itself demands the CLEAR token before acting.
  const clearTemporarySetup = async () => {
    if (hardwareActionState.status === 'loading') return;
    setHardwareActionState({ status: 'loading', message: 'Clearing the temporary Find-my-strips setup…' });
    try {
      await clearCardProject(cardConnectionOptions());
      setHardwareActionState({
        status: 'ok',
        message: 'The temporary setup was cleared. The card kept its WiFi and is restarting blank — reconnect in a few seconds, then install your project or run Find my strips.',
      });
    } catch (error) {
      setHardwareActionState({ status: 'error', message: error?.message || 'The card did not confirm the clear. Keep it powered, reconnect, and try again.' });
    }
  };
  // The adoption machine itself lives in lib/cardProjectAdoption.js — the
  // save barrier, exact re-snapshots, drift guards, resolution, and the
  // status-envelope authorization all run there. This binding supplies the
  // component's props, refs, and state setters, so the harness-injected
  // handler contract (tests/card-workspace.spec.ts) is unchanged.
  const loadMatchingCardProject = useCallback(async ({ probeOnly = false, selectionKey = '', autoIntent = '', probeSignature = '' } = {}) => {
    await guardedResolutionRun({
      context: {
        ready,
        cardLink,
        cardHost,
        currentProject,
        projectGeneration,
        activeCloudProjects,
        browserProjects,
      },
      getLatestContext: () => resolutionContextRef.current,
      getSharedCardLink: getCardLinkState,
      isCardLinkConnected,
      io: {
        readCardProjectEvidence,
        readCardStatusEnvelope,
        loadProductionJobIndex,
        loadProductionJobFromIndexEntry,
        readCloudProject,
        readBrowserProjects,
      },
      actions: {
        replaceProject,
        saveBeforeCardProjectSwitch,
        isProjectSwitchSnapshotCurrent,
        openMatchingCardProject,
        onMatchedProjectLoaded,
        onMatchedProjectVerified,
      },
      authorization: {
        clearCardEditAuthorization,
        issueCardEditAuthorization,
        issueSignedProductionCardEditAuthorization,
        clearAbandonedCardEditIntent,
        getCardEditIntent: cardEditIntent,
      },
      ui: {
        // A PROBE is Studio looking around by itself. Finding no matching
        // project is the ordinary condition of a card whose project this
        // browser has never held — it is not a failure, and reporting it as
        // one puts a red alert on the first screen the owner sees, before he
        // has touched anything. This screen already offers the two real
        // answers ("Import project file", "Start from card wiring"); let them
        // speak instead. An owner-initiated load still reports its failure in
        // full, because then he asked and is owed an answer.
        report: probeOnly
          ? state => setMatchingProjectState(state.status === 'error' ? { status: 'idle', message: '' } : state)
          : setMatchingProjectState,
        openPatterns: () => { window.location.hash = '#screen=pattern'; },
      },
      flight: {
        inFlight: projectSwitchInFlightRef,
        pendingProbe: pendingCardProjectProbeRef,
        probeSignature: cardProjectProbeRef,
      },
      requestProbe: requestCardProjectProbe,
    }, { strategy: probeOnly ? 'probe' : 'resolved', selectionKey, autoIntent, probeSignature });
  }, [
    activeCloudProjects,
    browserProjects,
    cardHost,
    cardLink,
    currentProject,
    onMatchedProjectLoaded,
    onMatchedProjectVerified,
    openMatchingCardProject,
    readCloudProject,
    readBrowserProjects,
    ready,
    replaceProject,
    projectGeneration,
    saveBeforeCardProjectSwitch,
    isProjectSwitchSnapshotCurrent,
  ]);
  useEffect(() => {
    if (!ready) return;
    const candidateSourceSignature = [
      activeCloudProjects
        .map(project => `${project?.id || ''}:${project?.revision ?? ''}:${project?.embeddedProjectId || ''}`)
        .sort()
        .join(','),
      browserProjects
        .map(record => `${record?.id || ''}:${record?.updatedAt ?? ''}:${record?.project?.id || ''}`)
        .sort()
        .join(','),
    ].join('::');
    // An intent Patterns already failed to claim must not be handed over
    // again on our own initiative — that is the loop. It stays in the URL, so
    // the offer below still opens the right thing when the owner asks for it.
    const requestedIntent = cardEditIntent();
    const autoIntent = isCardEditIntentAbandoned(requestedIntent) ? '' : requestedIntent;
    const signature = [
      normalizeCardHost(cardLink?.host || cardHost),
      cardLink?.card?.id,
      cardLink?.card?.buildId,
      cardLink?.readiness?.bootId,
      cardLink?.operationGeneration,
      cardLink?.revalidationGeneration,
      cardLink?.readiness?.projectId,
      cardLink?.readiness?.projectRevision,
      cardLink?.readiness?.projectFingerprint,
      cardLink?.readiness?.productionJobId,
      cardLink?.readiness?.productionJobDigest,
      projectGeneration,
      candidateSourceSignature,
      // Card Home stays mounted across the setup↔overview section change, so
      // an edit intent arriving on an already-probed card (the drawer's
      // "Advanced editing" handoff) must change the signature or the ref
      // would swallow the hand-over that used to ride on a remount. An
      // abandoned intent folds back to '' here, so the ping-pong breaker in
      // cardEditIntent.js still holds.
      autoIntent,
    ].join('|');
    if (cardProjectProbeRef.current === signature) return;
    void loadMatchingCardProject({ probeOnly: !autoIntent, autoIntent, probeSignature: signature });
  }, [activeCloudProjects, browserProjects, cardHost, cardLink, cardProjectProbeRevision, loadMatchingCardProject, projectGeneration, ready]);
  // F18: the run above refuses to resolve/authorize when the open project no
  // longer matches what the card reports EXACTLY — the common cause is a
  // wiring edit made in Studio since install, which correctly breaks the
  // fingerprint match that run requires before it is willing to REPLACE or
  // PUSH anything onto the card. On refusal it reports an error and routes
  // nowhere, which left the phase-1 ladder (deriving the identical "wiring
  // changed" verdict independently, from the persisted lifecycle record) as
  // the only screen reachable — asking "which copy wins" on a handoff that
  // never asked that question. An edit intent for the project ALREADY open
  // here is not a replace/push decision at all: the card is not offering a
  // different project, it is asking Studio to open a look/pattern that
  // already lives in what's open. So react to that SAME run's own refusal —
  // never re-decide whether it should have matched, `cardProjectAdoption.js`
  // stays the one authority for that — and when project ids agree, continue
  // to Patterns anyway, intent still in the URL. Every write stays gated
  // exactly as it is today, downstream, in Patterns' own live authorization;
  // nothing here grants one.
  useEffect(() => {
    if (matchingProjectState.status !== 'error') return;
    const requestedIntent = cardEditIntent();
    const autoIntent = isCardEditIntentAbandoned(requestedIntent) ? '' : requestedIntent;
    if (!autoIntent || !cardHoldsOpenProject) return;
    if (editIntentPatternRouteRef.current === autoIntent) return;
    editIntentPatternRouteRef.current = autoIntent;
    window.location.hash = '#screen=pattern';
  }, [matchingProjectState, cardHoldsOpenProject]);
  // The presentation is Home's connected-state view: it renders only when a
  // card is actually answering — a verified transport (ready, blank, bench,
  // or still confirming its evidence), an identified card mid-revalidation
  // (Studio is talking to it and double-checking), or a found card awaiting
  // pairing — the states whose evidence exists nowhere else on this page.
  // For a card that is not answering, the Setup journey above (identity row
  // + connect task) is the one verdict — repeating "connect the card" here
  // was the double verdict the merge removes. found-unpaired is the same
  // class: Setup's pair task is already the one connect action.
  const answering = verifiedTransport
    || (cardLink?.state === 'revalidating' && Boolean(cardLink?.card?.id));
  // …and a presentation the Setup journey above already states in full is not
  // rendered at all. One status, not a chorus of it.
  const showPresentation = (answering || ready) && !presentation.redundant;

  return (
    <div className="card-overview">
      {showPresentation && (
        <div className="card-overview-state is-strip" role="status">
          <span className={`card-overview-signal ${presentation.tone}`} aria-hidden="true" />
          <p data-testid="card-detected-state">{presentation.message}</p>
        </div>
      )}

      {/* One project, one Load button: when the Setup journey's saved-match
          banner above is already offering the Load for this card's project,
          this panel stands down instead of offering a second copy of the same
          adoption (both run the identical guarded machine). The probe effect
          keeps running either way, so edit-intent auto-open is unaffected. */}
      {/* Not while the card is holding the temporary Find-my-strips setup. What
          it "matches" then is discovery scaffolding, and offering to load it as
          your project — in a second orange primary button, beside the setup
          step's own — put two competing headline actions on one screen for a
          card that is mid-setup. The banner above already names that state. */}
      {/* An idle generic Load next to Setup's pull/overwrite is a second door
          for a card this browser has never held. Keep the idle Load only when
          the card names a production job — that click is the digest check. */}
      {ready && !suppressMatchingProject && !benchProject && !cardHoldsOpenProject && matchingProjectOffer && (
        <section className="card-support-panel" aria-label="Matching card project">
          <h2>Matching card project</h2>
          {/* Two sentences here restated what the identity row above already
              says about this card and its project. Say only what pressing the
              button does — and when the card is already holding the project
              open in Studio, that is a re-check, not an open. */}
          <p>
            {cardHoldsOpenProject
              ? 'Re-read the project installed on this card and confirm it still matches the one open here.'
              : 'Open the project installed on this card, so its LED count, wiring, protocol, and power limit stay aligned.'}
          </p>
          {matchingProjectState.status !== 'ambiguous' && (
            <button
              type="button"
              /* Not a second headline button when it would load the project
                 already open — "Open Patterns" is the action there, and two
                 orange buttons side by side made the screen ask twice. */
              className={cardHoldsOpenProject || yieldPrimary ? 'btn' : 'btn primary'}
              disabled={matchingProjectState.status === 'loading' || matchingProjectState.status === 'saving'}
              onClick={() => void loadMatchingCardProject({ selectionKey: matchingProjectState.selectionKey || '' })}
            >
              {matchingProjectState.status === 'saving'
                ? 'Saving current project…'
                : matchingProjectState.status === 'loading'
                ? 'Verifying project…'
                : matchingProjectState.matchLabel
                  ? `Load ${matchingProjectState.matchLabel}`
                  : 'Load matching card project'}
            </button>
          )}
          {matchingProjectState.status === 'ambiguous' && (
            <div className="card-overview-actions" aria-label="Exact matching projects">
              {matchingProjectState.matches.map(match => (
                <button
                  key={resolvedMatchKey(match)}
                  type="button"
                  className="btn"
                  onClick={() => void loadMatchingCardProject({ selectionKey: resolvedMatchKey(match) })}
                >
                  Load {describeResolvedCardProject(match)}
                </button>
              ))}
            </div>
          )}
          {matchingProjectState.message && (
            <p role={matchingProjectState.status === 'error' ? 'alert' : 'status'}>{matchingProjectState.message}</p>
          )}
        </section>
      )}

      {/*
        Gated on being able to TALK to the card, not on the card being well.
        It used to require `ready` — a fully healthy runtime — which hid this
        whole section from exactly the cards that need recovering. Worse, the
        Patterns screen's gate says "This card is not ready for pattern
        commands. Recover and verify it before sending lights." and its button
        routes here, so the one stated remedy landed on a screen where the
        remedy was invisible. The firmware accepts /api/recover-lights on a
        not-ready card deliberately; Studio was the only thing refusing.
      */}
      {/* Open when it is the answer, folded when it is not. A healthy card
          does not need three diagnostic buttons and a paragraph competing with
          its next step — but the Patterns gate routes an unwell card here and
          names Recover lights as the remedy, so a card that is answering
          without a ready runtime, or is holding the temporary setup, still
          finds this section open with no click. */}
      {/* Health stays available for a card that answers but is unwell. A blank
          factory card continues setup here; configured cards keep the
          hardware checks and recovery actions. */}
      <CardFacts
        currentProject={currentProject}
        cardLink={cardLink}
        cardHost={cardHost}
        firmwareStatus={firmwareStatus}
        arrival={arrival}
        pendingInstallationVerification={pendingInstallationVerification}
        onReviewInstalledLooks={cardLifecycle?.installedControlsReady ? cardActions?.openInstalledCardControl : null}
        countEditor={countEditor}
        onCheckColors={() => onOpenSection('settings', { tool: 'color-order', keepBack: true })}
        go={hash => { window.location.hash = hash; }}
        health={(ready || verifiedTransport) ? {
          busy: hardwareActionState.status === 'loading',
          note: factoryCardAwaitingSetup && !wiringTestActive && !blackedOut
            ? 'This factory card is answering. Finish its setup before checking the lights.'
            // A card mid-restart (a save restarts it on purpose) or being
            // re-read right after one is not a card to recover. Interruption
            // test D3, todo/plans/practice-card-interruptions.md.
            : !ready && !wiringTestActive && cardRestartingOrRereading(cardLink, lifecycleState)
            ? 'The card is restarting to apply the change. Studio is re-reading it; checks are ready once it answers.'
            : !ready && !wiringTestActive
            ? 'This card is answering but is not reporting a ready runtime. Recover lights is the check to run first — the card accepts it in this state.'
            : '',
          setup: factoryCardAwaitingSetup && !wiringTestActive && !blackedOut ? () => onOpenSection?.('setup') : null,
          verify: () => void verifyHardware(),
          // One Recover lights per page: while the lights-off notice at the
          // top of Home is offering it as the primary, this row does not.
          recover: blackedOut ? null : () => void recoverLights(),
          clear: benchProject ? () => void clearTemporarySetup() : null,
          message: hardwareActionState.message || '',
          messageRole: hardwareActionState.status === 'error' ? 'alert' : 'status',
          last: lastHealth,
        } : null}
      />
    </div>
  );
}

// The answer to "it keeps disconnecting" arriving hours after it happened.
// Studio records every connection change as it goes; this is where an owner
// reads them back and copies them into a message without opening a console.
function ConnectionLogPanel() {
  const [entries, setEntries] = useState(() => readCardLinkJournal());
  const [copied, setCopied] = useState('');
  const refresh = () => { setEntries(readCardLinkJournal()); setCopied(''); };
  const summary = summarizeCardLinkJournal(entries);
  const text = formatCardLinkJournal(entries);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied('Copied. Paste it into a message.');
    } catch {
      // Clipboard access is not guaranteed; the text is on screen either way.
      setCopied('Could not copy — select the log below and copy it by hand.');
    }
  };
  return (
    <div className="card-support-panel" data-testid="connection-log-panel">
      <h2>Connection log</h2>
      <p>
        Every time Studio&rsquo;s connection to the card changed, with the reason and how long
        it lasted. It survives a reload, keeps the most recent {CARD_LINK_JOURNAL_LIMIT} changes, and
        never leaves this browser.
      </p>
      <p data-testid="connection-log-summary">
        {entries.length === 0
          ? 'Nothing recorded yet — the connection has not changed since this browser last cleared its data.'
          : `${summary.drops} drop${summary.drops === 1 ? '' : 's'} across ${entries.length} change${entries.length === 1 ? '' : 's'}${summary.spanHours >= 0.05 ? ` over ${summary.spanHours.toFixed(1)} hours` : ''}${summary.lastReason ? ` · most recent reason: ${summary.lastReason}` : ''}`}
      </p>
      <div className="set-actions">
        <button type="button" className="btn primary" onClick={copy} disabled={!entries.length}>Copy log</button>
        <button type="button" className="btn" onClick={refresh}>Refresh</button>
        <button
          type="button"
          className="btn ghost-sm"
          disabled={!entries.length}
          onClick={() => { clearCardLinkJournal(); refresh(); }}
        >Clear</button>
      </div>
      {copied && <p data-testid="connection-log-copied">{copied}</p>}
      <textarea
        className="set-json"
        data-testid="connection-log-text"
        aria-label="Connection log"
        readOnly
        value={text}
      />
    </div>
  );
}

function RecoverySupport({ cardLifecycle, onConnectCard, onOpenConnectionCenter }) {
  if (cardLifecycle?.exactCard && cardLifecycle.installedControlsReady) {
    return (
      <section className="card-support-panel" aria-label="Reconnect and inspect">
        <p role="status">Card connected. Installed project controls are available on Card.</p>
      </section>
    );
  }
  return (
    <section className="card-support-panel" aria-label="Reconnect and inspect">
      <p>Reconnect to verify the card’s identity and inspect its current status.</p>
      <button
        type="button"
        className="btn primary"
        onClick={() => (onOpenConnectionCenter ? onOpenConnectionCenter() : onConnectCard?.())}
      >
        Reconnect card
      </button>
    </section>
  );
}

function CardSupport({ tool, cardProps, onOpenConnectionCenter, onOpenSection }) {
  switch (tool) {
    case 'technician':
      return <TechnicianFlashScreen embedded />;
    case 'guide':
      return <InstallerScreen
        embedded
        go={target => {
          if (target === 'flash') onOpenSection('install');
          else if (target === 'settings') onOpenSection('settings', { keepBack: true });
        }}
        cardLink={cardProps.cardLink}
      />;
    case 'json':
      return <SettingsScreen embedded mode="advanced" {...cardProps} />;
    case 'recovery':
      return <RecoverySupport cardLifecycle={cardProps.cardLifecycle} onConnectCard={cardProps.onConnectCard} onOpenConnectionCenter={onOpenConnectionCenter} />;
    case 'deployment':
      return <DeploymentCheckPanel />;
    case 'connection-log':
      return <ConnectionLogPanel />;
    default:
      return (
        <nav className="card-support-grid" aria-label="Support tools">
          {SUPPORT_TOOLS.map(([id, label, description]) => (
            <button
              type="button"
              key={id}
              className="btn"
              aria-label={label}
              onClick={() => id === 'workshop'
                ? onOpenSection('workshop', { keepBack: true })
                : onOpenSection('support', { tool: id, keepBack: true })}
            >
              <strong>{label}</strong><span>{description}</span>
            </button>
          ))}
        </nav>
      );
  }
}

export function CardScreen({ connected, cardHost, cardLink, cardLifecycle, onConnectCard, onOpenConnectionCenter, onOpenInstallerConnection = onOpenConnectionCenter, boardSetupEntry, onReturnToBoardSetup, onOpenProjects, onOpenSection, onReturnFromTool, onOpenSetupTask, onFirmwareRecoveryState, pairingInDialog, onVerifyFirmware, onVerificationRegion, verificationEntry, pendingInstallationVerification, firmwareStatus = null, firmwareReleaseManifest = null, onRenameProject = null, go, replaceProject, currentProject, projectGeneration, activeCloudProjects, browserProjects, readBrowserProjects, readCloudProject, openMatchingCardProject, confirmProjectReplacement, saveBeforeCardProjectSwitch, saveProjectToBrowserGuarded, isProjectSwitchSnapshotCurrent, onMatchedProjectLoaded, onMatchedProjectVerified, onStartNewProject, onSaveProject, route = { section: DEFAULT_CARD_SECTION, supportTool: '' } }) {
  const headingRef = useRef(null);
  const homeName = useCardHomeName(cardLink);
  // Where the header's connection chip mounts: SetupScreen owns the connection
  // facts, the header owns the place, so the chip is portalled into this slot.
  const [chipSlot, setChipSlot] = useState(null);
  const bodyRef = useRef(null);
  const mountedRef = useRef(false);
  // Whether the Setup journey's saved-match banner is currently offering a
  // Load for this card's project — the Matching-card-project panel below
  // suppresses its duplicate offer while it is (one project, one Load).
  const [setupLoadOffer, setSetupLoadOffer] = useState(false);
  const [countEditor, setCountEditor] = useState(null);
  const rememberedHost = readStoredCardHost() || cardHost;
  const sharedJourney = useSetupJourney({
    cardLink,
    cardLifecycle,
    project: currentProject,
    refresh: false,
    rememberedHost,
  });
  const arrival = deriveStudioArrivalReadiness({
    cardLink, cardLifecycle, setupJourney: sharedJourney, project: currentProject, firmwareStatus,
    postUpdateVerificationPending: Boolean(pendingInstallationVerification),
  });
  // The card is mid light-test. Read straight from the SHARED journey (the
  // same one the Patterns/Playlist chip and the shell's task router read),
  // so this page's panels stand down for a test that any screen can see. No
  // longer OR-ed with a Setup screen prop callback (blueprint H3) — Setup and
  // Card Home compute `wiringTestActive` from the identical journey, so
  // there is nothing the callback told this page that the journey did not
  // already carry.
  const wiringTestActive = sharedJourney.taskId === 'confirm-visible-lights';
  // Whether the Setup ladder is currently offering the page's primary action.
  // While it is, every surface below it renders secondary controls — one
  // primary per page. Derived the same way Setup derives it — a pure function
  // of the shared journey plus the commissioning flow — instead of learning it
  // a render late through the now-removed `onPrimaryActionChange` callback.
  const commissioningFlow = useCommissioningFlow();
  const ladderOwnsPrimary = deriveLadderOwnsPrimary(sharedJourney, commissioningFlow);
  // Once setup is complete the ready banner's "Open Patterns" is the page's
  // one primary, so the install control and the matching-project panel
  // render as secondary — the card already holds this project, and two
  // orange buttons on a finished card asked the owner to arbitrate.
  const homeOwnsPrimary = ladderOwnsPrimary || sharedJourney.setupComplete === true;

  // F16: card lw-b0fe81f61b44 held the open project, reported "Connected"
  // and a ready runtime, yet /api/zones held blackout:true and the strip was
  // dark — nothing on Card Home said so. `sharedJourney.blackout` is the one
  // fact both this page and Patterns read off the shared journey
  // (setupJourneyInputs.js), so this banner and the working-screen notice in
  // lw-pattern.jsx say the same thing from the same evidence.
  const cardBlackedOut = sharedJourney.blackout === true;
  const [blackoutRecoveryStatus, setBlackoutRecoveryStatus] = useState('idle');
  const [blackoutRecoveryError, setBlackoutRecoveryError] = useState('');
  const recoverCardBlackout = async () => {
    if (blackoutRecoveryStatus === 'pending') return;
    setBlackoutRecoveryStatus('pending');
    setBlackoutRecoveryError('');
    try {
      // Same request Patterns' own Recover lights sends (repairLed,
      // lw-pattern.jsx) — reused, not reinvented, and wrapped the same way so
      // a cleared blackout invalidates the shared journey evidence and this
      // banner clears itself without a click.
      //
      // F33: this was the one hardware-reaching call in the file that never
      // adopted the W1-6 fix (b6a9bfa9) — it built its own options object
      // instead of the shared `cardConnectionOptionsFor()`, so it never
      // forwarded `cardLink.transport`. On the live site (https), that meant
      // it always fell back to guessing "bridge" from the page protocol,
      // even when the link this banner was reporting Connected on was a
      // genuine direct link and no card-page bridge tab was open — the
      // request had nothing to reach and timed out. Same fix as the other
      // three, and the shared import from cardConnection.js (not
      // CardHomePanels' own `cardConnectionOptions`) because this button
      // lives in CardScreen, a different component.
      await withStudioHardwareOperation('recover-lights', () => recoverCardLightsVerified(
        { patternId: 'warm-white', brightness: 1, syncZones: true },
        { ...cardConnectionOptionsFor(cardLink, cardHost), timeoutMs: 3200, restartCard: true },
      ));
      setBlackoutRecoveryStatus('idle');
    } catch (error) {
      setBlackoutRecoveryStatus('error');
      // Fixed, short copy rather than surfacing the underlying transport
      // error's wording (e.g. "before the preview request timed out.") —
      // this banner's owner does not need the transport's own vocabulary.
      setBlackoutRecoveryError('The card did not answer. Check the connection, then try again.');
    }
  };

  useEffect(() => {
    // Focus the section heading after in-app section navigation (required
    // a11y behavior), but never on a direct page load — mount-time focus
    // steals whatever the user or a keyboard test is about to activate.
    const navigated = consumeCardSectionNavigation();
    if (!mountedRef.current) {
      mountedRef.current = true;
      if (!navigated) return undefined;
    }
    const focusBeforeFrame = document.activeElement;
    const frame = requestAnimationFrame(() => {
      const currentFocus = document.activeElement;
      // A user may have already moved to a control in this section.
      if (currentFocus !== focusBeforeFrame && bodyRef.current?.contains(currentFocus)) return;
      if (bodyRef.current) bodyRef.current.scrollTop = 0;
      headingRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [route.section, route.supportTool]);

  const cardProps = { connected, cardHost, cardLink, cardLifecycle, onConnectCard };
  const home = route.section === 'setup' || route.section === 'overview';
  const freshWorkspace = currentProject?.layout?.starterPending === true;
  const observedCard = Boolean(connected || cardLink?.card?.id || cardLink?.readiness?.cardId);
  const showPublicWorkerStart = showFreshWorkerStart({
    freshWorkspace,
    observedCard,
    journeyTaskId: sharedJourney.taskId,
    rememberedCard: Boolean(readPersistedCardIdentity()?.id || cardLink?.expectedCard?.id),
  });
  const cardRoute = typeof window !== 'undefined'
    ? new URLSearchParams(window.location.hash.slice(1))
    : new URLSearchParams();
  const installIntentOpen = cardRoute.get('next') === 'patterns';
  const installTaskOpen = cardRoute.get('task') === 'install-project';
  const editInstallWiring = () => {
    window.location.hash = `#screen=layout&mode=draw${cardRoute.get('installer') === '1' ? '&installer=1' : ''}&panel=specs`;
  };
  let content;
  const installAction = installIntentOpen ? (
    <CardInstallAction
      connected={connected}
      cardHost={cardHost}
      yieldPrimary={ladderOwnsPrimary}
      onEditInWire={editInstallWiring}
    />
  ) : null;
  if (home) content = (
    <>
      {cardBlackedOut && (
        // role="status", not "alert": card-state-matrix.spec.ts's own
        // connection-only invariant (expectUnaided) requires that connecting
        // to ANY card — including the 'blackout' fixture — raises no alert
        // before the owner does anything. The message still persists and
        // still carries the one recovery action; only its urgency framing
        // changes. A genuine failure of the recovery attempt itself (below)
        // is a real alert, raised only after the owner presses the button.
        <div className="card-blackout-banner" role="status" data-testid="card-blackout-notice">
          <p>Lights are off on the card.</p>
          <button
            type="button"
            className="btn primary"
            data-testid="recover-lights"
            disabled={blackoutRecoveryStatus === 'pending'}
            onClick={() => void recoverCardBlackout()}
          >
            {blackoutRecoveryStatus === 'pending' ? 'Sending…' : 'Recover lights'}
          </button>
          {blackoutRecoveryStatus === 'error' && blackoutRecoveryError && (
            <p role="alert">{blackoutRecoveryError}</p>
          )}
        </div>
      )}
      <FirstRunGuide onFindCard={onOpenInstallerConnection || onOpenConnectionCenter || null} />
      <SetupScreen
        {...cardProps}
        healthFirmwareStatus={firmwareStatus}
        pairingInDialog={pairingInDialog}
        onVerifyFirmware={onVerifyFirmware}
        startOwnsPrimary={showPublicWorkerStart}
        startActions={showPublicWorkerStart ? (
          <PublicWorkerStart
            onStartLayout={() => go('layout')}
            onOpenProjects={onOpenProjects}
            onSetUpCard={onOpenInstallerConnection}
          />
        ) : null}
        onOpenConnectionCenter={onOpenConnectionCenter}
        onOpenInstallerConnection={onOpenInstallerConnection}
        onRenameProject={onRenameProject}
        installDoor={!installIntentOpen && (!ladderOwnsPrimary || installTaskOpen) && !showPublicWorkerStart ? (
          // The one project writer, as the status row's third door. Hidden
          // while an install intent is in the URL: the verify row's slot owns
          // it then (installAction above), and two mounts would push twice.
          // Hidden while Still to do or the fresh-start row owns the next
          // step, unless this route explicitly names install-project: that
          // action must stay mounted through its own state transitions.
          <CardInstallAction
            compact
            connected={connected}
            cardHost={cardHost}
            yieldPrimary={ladderOwnsPrimary}
            demote={sharedJourney.setupComplete === true}
            onEditInWire={editInstallWiring}
          />
        ) : null}
        currentProject={currentProject}
        activeCloudProjects={activeCloudProjects}
        browserProjects={browserProjects}
        readBrowserProjects={readBrowserProjects}
        replaceProject={replaceProject}
        saveBeforeCardProjectSwitch={saveBeforeCardProjectSwitch}
        isProjectSwitchSnapshotCurrent={isProjectSwitchSnapshotCurrent}
        onMatchedProjectLoaded={onMatchedProjectLoaded}
        onSaveProject={onSaveProject}
        firmwareReleaseManifest={firmwareReleaseManifest}
        onLoadOfferChange={setSetupLoadOffer}
        onCountEditor={setCountEditor}
        installAction={installAction}
        chipHost={chipSlot}
      />
      <CardHomePanels
        {...cardProps}
        firmwareStatus={firmwareStatus}
        arrival={arrival}
        pendingInstallationVerification={pendingInstallationVerification}
        countEditor={countEditor}
        suppressMatchingProject={setupLoadOffer}
        yieldPrimary={homeOwnsPrimary}
        wiringTestActive={wiringTestActive}
        blackedOut={cardBlackedOut}
        onOpenConnectionCenter={onOpenConnectionCenter}
        onOpenSection={onOpenSection}
        replaceProject={replaceProject}
        currentProject={currentProject}
        projectGeneration={projectGeneration}
        activeCloudProjects={activeCloudProjects}
        browserProjects={browserProjects}
        readBrowserProjects={readBrowserProjects}
        readCloudProject={readCloudProject}
        openMatchingCardProject={openMatchingCardProject}
        confirmProjectReplacement={confirmProjectReplacement}
        saveBeforeCardProjectSwitch={saveBeforeCardProjectSwitch}
        isProjectSwitchSnapshotCurrent={isProjectSwitchSnapshotCurrent}
        onMatchedProjectLoaded={onMatchedProjectLoaded}
        onMatchedProjectVerified={onMatchedProjectVerified}
        onStartNewProject={onStartNewProject}
      />
    </>
  );
  else if (route.section === 'settings') content = <SettingsScreen embedded mode="card" {...cardProps} />;
  else if (route.section === 'support') content = (
    <CardSupport tool={route.supportTool} cardProps={cardProps} onOpenConnectionCenter={onOpenConnectionCenter} onOpenSection={onOpenSection} />
  );
  else if (route.section === 'install') content = (
    <AutomaticInstallScreen
      key={verificationEntry}
      onVerificationRegion={onVerificationRegion}
      embedded
      updateIntent={cardRoute.get('intent') === 'update-card'}
      cardLink={cardLink}
      cardLifecycle={cardLifecycle}
      onFirmwareRecoveryState={onFirmwareRecoveryState}
      onConnectCard={onConnectCard}
      persistCurrentProjectToBrowser={saveProjectToBrowserGuarded}
      onCommissioningComplete={() => onOpenSection('overview')}
      onReturnToConnection={() => {
        onOpenSection('overview');
        onOpenConnectionCenter();
      }}
    />
  );
  else if (route.section === 'boards') content = (
    <BoardManager
      {...cardProps}
      {...boardSetupEntry}
      connected={connected || Boolean(boardSetupEntry && cardLink?.cardBlank &&
        ['connected-direct', 'connected-bridge'].includes(cardLink?.state))}
      onOpenConnectionCenter={onOpenConnectionCenter}
      onBoardUsed={boardSetupEntry ? onReturnToBoardSetup : undefined}
      onCancelEdit={boardSetupEntry ? onReturnToBoardSetup : undefined}
    />
  );
  else if (route.section === 'workshop') content = <ProductionScreen embedded cardHost={cardHost} cardLink={cardLink} onConnectCard={onConnectCard} />;
  else content = <SettingsScreen embedded mode="preferences" {...cardProps} />;

  const workshop = route.section === 'workshop';
  // The title is the card's name (its own, else a label, else "Card 1b44"),
  // never the project's: every project is "Untitled Project" until renamed.
  const cardName = homeName.title || cardLink?.card?.name || cardLink?.readiness?.cardId || cardLink?.host || cardHost || '';
  const heading = home
    ? (showPublicWorkerStart ? 'Start Lightweaver' : (cardName || 'Lightweaver card'))
    : SUPPORT_TOOLS.find(([id]) => id === route.supportTool)?.[1] || SECTION_HEADINGS[route.section];
  const fromHash = window.history.state?.cardToolFrom;
  const fromRoute = fromHash ? cardRouteFromHash(fromHash) : null;
  const backToSupport = fromRoute?.section === 'support'
    || (!fromRoute && route.supportTool && route.supportTool !== 'recovery');
  const showToolBack = route.section === 'settings' || route.section === 'support' || workshop;
  const toolsHeader = showToolBack && !workshop;
  const toolBackLabel = route.section === 'settings' && fromRoute?.supportTool === 'guide'
    ? 'Back to install guide'
    : backToSupport ? 'Back to Support' : workshop ? 'Back to Hardware' : 'Back to Card';
  const toolBackSection = backToSupport ? 'support' : workshop ? 'overview' : 'setup';
  return (
    <div className="screen card-workspace-screen">
      <div className="card-workspace">
        <main ref={bodyRef} className={`card-workspace-body${home ? ' lw-setup-body' : ''}`}>
          <header className={`card-workspace-header${toolsHeader ? ' card-workspace-tools-header' : ''}${route.section === 'boards' ? ' lw-board-page-header' : ''}${home ? ' is-home' : ''}`}>
            {/* Home has no kicker: the status module beneath the heading is
                the card's own name-plate now, and "Lightweaver hardware" above
                a 34px "Your Lightweaver" was two lines of orientation before
                a single fact. Workshop keeps its mode label. */}
            {workshop && <span className="card-workspace-kicker">Manufacturing mode</span>}
            <h1 ref={headingRef} tabIndex={-1} data-testid="card-workspace-heading" data-home={home ? 'true' : undefined}>{heading}</h1>
            {home && !showPublicWorkerStart && homeName.title && homeName.project && (
              <span className="card-workspace-playing" data-testid="card-workspace-playing">Playing: {homeName.project}</span>
            )}
            {home && <span className="card-workspace-chip" ref={setChipSlot} />}
            {home && (
              <nav className="card-tools-nav" aria-label="Card tools">
                <button type="button" className="lw-icon-btn" aria-label="Recovery" title="Recovery" onClick={() => onOpenSection('support', { tool: 'recovery', keepBack: true })}><IconRecovery /></button>
                <button type="button" className="lw-icon-btn" aria-label="Hardware" title="Hardware" onClick={() => onOpenSection('settings', { keepBack: true })}><IconHardware /></button>
                <button type="button" className="lw-icon-btn" aria-label="Support" title="Support" onClick={() => onOpenSection('support', { keepBack: true })}><IconSupport /></button>
                <BoardManagerEntry
                  cardId={['connected-direct', 'connected-bridge'].includes(cardLink?.state) ? cardLink.card?.id : ''}
                  onOpen={() => onOpenSection('boards')}
                />
              </nav>
            )}
            {showToolBack && (
              <button type="button" className="btn" onClick={() => onReturnFromTool(toolBackSection)}>{toolBackLabel}</button>
            )}
            {route.section === 'boards' && (
              <button type="button" className="btn" onClick={boardSetupEntry ? onReturnToBoardSetup : () => onOpenSection('overview')}>
                {boardSetupEntry ? 'Back to Connect' : 'Back to Card'}
              </button>
            )}
          </header>
          {content}
        </main>
      </div>
    </div>
  );
}
