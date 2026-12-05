/* Studio shell (app.jsx), converted from the v3 mockup to an ES module and
   wired to the real ProjectProvider. The shell chrome (TopBar/Rail/StatusBar)
   keeps the mockup markup; data/handlers are threaded in from project state. */
import { readFirstRunGuideDone } from '../lib/firstRunGuide.js';
import { cardNeedsTouch } from '../lib/cardNeedsTouch.js';
import { lightsDirector } from '../lib/lightsDirector.js';
import { confirmedBoardProfile } from '../lib/boardLedPins.js';
import React, { Component, lazy, Suspense, useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import { FirstInstallCheckSheet } from '../components/card/FirstInstallCheckSheet.jsx';
import { cardChangedSinceSeen } from '../lib/patternGate.js';
import { ProjectProvider, useProject } from '../state/ProjectContext.jsx';
import { CloudLibraryProvider, useCloudLibrary } from '../state/CloudLibraryContext.jsx';
import { useCardStatus } from '../hooks/useCardStatus.js';
import { CardConnectionCenter } from '../components/card/CardConnectionCenter.jsx';
import { CardControlDrawer } from '../components/card/CardControlDrawer.jsx';
import { cardEditIntentForPattern } from '../lib/cardCustomerControlContract.js';
import { CardStatusControl } from '../components/card/CardStatusControl.jsx';
import { useSetupJourney } from '../hooks/useSetupJourney.js';
import { useFirmwareReleaseIdentity } from '../hooks/useFirmwareReleaseIdentity.js';
import { ProjectSaveDialog } from '../components/projects/TopBarProjectDialogs.jsx';
import { ShareLanding } from '../components/projects/ShareLanding.jsx';
import { readPendingShareToken } from '../lib/projectShareLanding.js';
import { OPEN_PROJECTS_PANEL_EVENT, ProjectsPanel } from '../components/projects/ProjectsPanel.jsx';
import { clearStudioGoogleSignInReturn, studioGoogleSignInOutcome, studioGoogleSignInSaveProject } from '../lib/studioPasswordlessClient.js';
import { NoticeLayer } from '../components/NoticeLayer.jsx';
import { dismissNoticeKey, publishNotice } from '../lib/noticeLayer.js';
import { getCardBridgeState, releaseCardBridge, releaseInheritedBridgeWindowName } from '../lib/cardBridge.js';
import { bootstrapCardHostFromLocation, canPushDirectlyToCard, readStoredCardHost } from '../lib/cardConnection.js';
import { pairDiscoveredCard } from '../lib/cardPairing.js';
import {
  bootstrapBridgeCallback,
  clearStoredBridgeResult,
  createBridgeResultChannel,
  isBridgeCallbackLocation,
  launchBridgeOperation,
  readStoredBridgeResult,
} from '../lib/bridgeLaunch.js';
import { classifyFooterFirmwareStatus, resolveFooterFirmwareInstalled } from '../lib/footerFirmwareStatus.js';
import { getInstallFirmwareEvidence, settleInstallFirmwareVerification, subscribeInstallFirmwareEvidence } from '../lib/installFirmwareEvidence.js';
import {
  connectCardLink,
  disconnectCardLink,
  getCardLinkState,
  isCardLinkConnected,
  isCardLinkUserDisconnected,
  isCardTransportConnected,
  noteCardCheckHold,
  noteCardCheckRelease,
  reportCardStatusEnvelope,
  reportDirectCardStatus,
  resumeCardLink,
  subscribeCardLink,
} from '../lib/cardLink.js';
import { exportProjectToFile, importProjectFromPickedFile } from '../lib/projectTransfer.js';
import { projectCopyKind } from '../lib/projectCopyLabel.js';
import {
  associateProjectLibraryRecordGuarded,
  clearProjectLibraryAssociationGuarded,
  isProjectLibrarySaveBlocked,
  listProjectLibraryRecords,
  readActiveProjectLibraryRecordId,
  readProjectLibraryRecordSnapshot,
  readProjectLifecycleRecord,
  readPreferredStartupProject,
  saveCurrentProjectToLibraryGuarded,
  setProjectLibrarySaveBlocked,
  writeActiveProjectLibraryRecordId,
} from '../lib/projectStorage.js';
import { PROJECT_AUTOSAVE_BACKUP_KEY, PROJECT_AUTOSAVE_KEY } from '../lib/indexedDbProjectRepository.js';
import {
  adoptBrowserRecordAssociation,
  adoptCloudProjectAssociation,
  adoptUnassociatedWorkspace,
  clearAllProjectAssociations,
  createImportAssociationCleanup,
  retryAssociationHandoff,
} from '../lib/projectAssociation.js';
import { runProjectSwitchSaveBarrier } from '../lib/projectSwitchSaveBarrier.js';
import { CardActionsProvider, useCardActions } from './CardActionsProvider.jsx';
import { CardProjectChip } from './CardProjectChip.jsx';
import { CardPickup } from './CardPickup.jsx';
import { formatBrowserProjectSaveLabel } from '../lib/studioActionStatus.js';
import {
  CARD_COMMISSIONING_CHANGED_EVENT,
  beginCardCommissioning,
  commissioningShouldSuppressConnectOverlay,
  inspectCardCommissioning,
  writeCardCommissioning,
} from '../lib/cardCommissioningFlow.js';
import {
  readTestStrip,
  runtimePackageForCardOperation,
  startTestStripSession,
  stopTestStripSession,
  writeTestStrip,
  TEST_STRIP_CHANGED_EVENT,
} from '../lib/testStrip.js';
import { LayoutScreen } from './lw-layout.jsx';
import { markCardSectionNavigation } from './cardWorkspaceRoute.js';
import {
  bareRouteFor,
  canonicalStudioHash,
  cardRouteFromHash,
  createStudioRouteStore,
  DEFAULT_CARD_SECTION,
  FIRST_RUN_CARD_SECTION,
  isCardSection,
  normalizeStudioView,
  studioViewFromHash,
  roomForView,
  STUDIO_ROOMS,
  studioTabFromHash,
} from '../lib/studioRoute.js';
import { canonicalProjectFileName, PROJECT_IMPORT_ACCEPT } from '../lib/projectFiles.js';
import { clearScreenFailure, rememberScreenFailure } from '../lib/screenRecoveryDiagnostics.js';
import { createStudioFreshnessMonitor } from '../lib/studioFreshness.js';
import { beginStudioHardwareOperation, STUDIO_HARDWARE_OPERATION_EVENT, withStudioHardwareOperation } from '../lib/studioHardwareOperation.js';
import { getRunningStudioRelease } from '../lib/studioRelease.js';
import { footerVersionReport, studioBuildLabel } from '../lib/footerVersionReport.js';
import { bootstrapStudioCardConnection } from '../lib/studioCardBootstrap.js';
import { CONNECTED_CARD_LINK_STATES, setupTaskRoute } from '../lib/setupJourney.js';
import { assembleSetupJourney } from '../lib/setupJourneyInputs.js';
import { getCardJourneyEvidence } from '../lib/cardJourneyEvidence.js';
import { OPEN_CONNECT_PANEL_EVENT, hasResumablePreservingUsbUpdate, openCardFlow } from '../lib/cardFlowEntry.js';
import { rememberCardReturnIntent } from '../lib/cardReturnIntent.js';
import {
  dismissCardUpdate, readDismissedCardUpdate, requestCardUpdateAutostart,
} from '../lib/cardUpdatePrompt.js';
import { deriveCardLifecycle } from '../lib/cardLifecycle.js';
import { chooseCardResumePlace, rememberCardResumePlace } from '../lib/cardResumePlace.js';
import { deriveCardSessionView } from '../lib/cardSessionView.js';
import { cardSurfaceForLifecycle } from '../lib/cardActionAuthority.js';
import { activeLightTestPhase, getLightTestActivity, subscribeLightTestActivity } from '../lib/lightTestActivity.js';
import { reconcileCardProjectFingerprint } from '../lib/cardProjectResolver.js';
import { connectedCardCapabilities, connectedCardConfigLimitBytes, connectedCardEvidence, studioFingerprintForCard, studioFingerprintsForCard } from '../lib/cardCapabilityEvidence.js';
import { applyTypedLedCountToCard } from '../lib/applyLedCountToCard.js';
import { cardSaveProjectFromSnapshot } from '../lib/cardSaveProject.js';
import { cardSaveOutcome } from '../lib/cardSaveOutcome.js';
import { resolveShapeMapForProject } from '../lib/shapePatternNative.js';
import { prepareCardDeployment, waitForCardDeploymentVerification } from '../lib/cardDeployment.js';
import { prepareCardStoragePayload } from '../lib/cardStoragePayload.js';
import { syncRuntimePackageToCard } from '../lib/cardSectionSync.js';
import { CARD_READ_RETRY, readCardProjectEvidence, withCardReadRetry } from '../lib/cardPushClient.js';
import { createCardProjectRepository } from '../lib/cardProjectRepository.js';
import { currentInstallation, structurallyInstalledRecord } from '../lib/projectLifecycle.js';
import {
  clearFirmwareUpdateSessionIfMatches,
  correlateFirmwareUpdateRecovery,
  readFirmwareUpdateSession,
  subscribeToUsbFirmwareRecovery,
} from '../lib/cardFirmwareUpdater.js';
import { persistCardIdentity, readPersistedCardIdentity } from '../lib/cardIdentity.js';
import {
  pendingVerificationForCard,
  readPendingInstallationVerification,
  recordPendingInstallationVerification,
} from '../lib/studioPendingInstallationVerification.js';
import { getActiveCardTransportAuthority, reacquireCardTransportAuthority, revokeActiveCardTransportAuthority } from '../lib/cardTransport.js';
import { sha256Canonical, validateProjectEnvelope } from '../lib/projectRepository.js';
import {
  prepareExpressionSceneDelivery,
  prepareProjectPlaybackDelivery,
  runExpressionSceneDelivery,
} from '../lib/sceneExpressionDelivery.js';
import {
  createSceneDeliveryOperations,
  readSceneDeliveryCardEvidence,
  sceneDeliveryFailureMessage,
} from '../scene-expression/sceneExpressionInstall.js';
import { createSceneExpressionPreviewSession } from '../scene-expression/sceneExpressionPreviewSession.js';
import {
  compareSceneExpressionPreviewSourceMapping,
  compareSceneExpressionPreviewTopology,
} from '../scene-expression/sceneExpressionPreviewTopology.js';
import { prepareCompOverlaysForSave, showCompSaveNotice } from './compOverlaySave.js';

const MapperScreen = __LIGHTWEAVER_BUILD_TARGET__ === 'card-local'
  ? () => <p>Open the public Studio to use Mapper.</p>
  : lazy(() => import('../mapper/MapperScreen.jsx'));
const PatternScreen = lazy(() => import('./lw-pattern.jsx').then(module => ({ default: module.PatternScreen })));
const PatternLabScreen = lazy(() => import('../pattern-lab/PatternLabScreen.jsx'));
const LookDesignScreen = lazy(() => import('./lw-look-design.jsx'));
const PlaylistScreen = lazy(() => import('./lw-playlist.jsx').then(module => ({ default: module.PlaylistScreen })));
const ShowScreen = lazy(() => import('./lw-show.jsx').then(module => ({ default: module.ShowScreen })));
const CardScreen = lazy(() => import('./lw-card.jsx').then(module => ({ default: module.CardScreen })));
const CardSetupOverlay = lazy(() => import('../components/card/CardSetupOverlay.jsx'));

// One rail entry owns the card. It lands on Card Home — the merged guided
// setup + card status page (see SECTION_LABELS in lw-card.jsx); the rail
// label names the thing (the card), not one of the jobs done to it.
const STUDIO_SCREENS = [
  { id: 'card', label: 'Card', Component: CardScreen },
  { id: 'layout', label: 'Layout', Component: LayoutScreen },
  { id: 'pattern', label: 'Patterns', Component: PatternScreen },
  { id: 'pattern-lab', label: 'Lab', Component: PatternLabScreen },
  { id: 'playlist', label: 'Playlist', Component: PlaylistScreen },
  { id: 'show', label: 'Show', Component: ShowScreen },
];
// Routable, but deliberately not in the rail:
// - discovery — strip discovery is where a blank card is SENT, not a place
//   the owner browses to. Entrances: connection center, Layout/Wire, card
//   overview, Setup lights phase.
// (pattern-lab used to live here too, as a depth door off Patterns. It is in
//  the rail now: it is where looks are MADE, and burying the making of them
//  behind a button on another screen meant most people never found it.)
const SCREEN_KEYS = [...STUDIO_SCREENS.map(screen => screen.id), 'discovery', 'pattern-lab', 'look-design', 'mapper'];
// Screens that actually render a light preview the short-strip control changes.
const PREVIEW_SCREENS = new Set(['layout', 'pattern', 'pattern-lab', 'playlist', 'show']);
// Transports that are on their way to an answer, not out of ideas. A card
// reboots on purpose during a wiring light test; through all of it the footer
// used to report its firmware as unknown.
const CARD_LINK_SETTLING_STATES = new Set(['connecting', 'reconnecting', 'reconnecting-bridge', 'revalidating']);
const SCREEN_BY_ID = {
  ...Object.fromEntries(STUDIO_SCREENS.map(screen => [screen.id, screen.Component])),
  'pattern-lab': PatternLabScreen,
  'look-design': LookDesignScreen,
  mapper: MapperScreen,
};
const PROTECTED_COMMISSIONING_STAGES = new Set(['install-safely', 'set-up-card', 'check-lights']);
const SCREEN_RECOVERY_KEY = 'lw_screen_recovery_v1';

function readCommissioningProtection() {
  return PROTECTED_COMMISSIONING_STAGES.has(inspectCardCommissioning().flow?.stage);
}

bootstrapCardHostFromLocation();

function readScreenRecoveryAttempt() {
  try {
    const value = JSON.parse(window.sessionStorage.getItem(SCREEN_RECOVERY_KEY) || 'null');
    if (value && typeof value.route === 'string' && Number.isFinite(value.at)) return value;
  } catch {
    // Fall through to navigation state when browser storage is unavailable.
  }
  const value = window.history.state?.[SCREEN_RECOVERY_KEY];
  return value && typeof value.route === 'string' && Number.isFinite(value.at) ? value : null;
}

function rememberScreenRecoveryAttempt() {
  const value = { route: window.location.hash, at: Date.now() };
  try {
    window.sessionStorage.setItem(SCREEN_RECOVERY_KEY, JSON.stringify(value));
  } catch {
    // Navigation state below still prevents a reload loop.
  }
  try {
    window.history.replaceState({ ...(window.history.state || {}), [SCREEN_RECOVERY_KEY]: value }, '');
  } catch {
    // The normal session storage path above is enough in supported browsers.
  }
}

function clearScreenRecoveryAttempt() {
  try {
    window.sessionStorage.removeItem(SCREEN_RECOVERY_KEY);
  } catch {
    // Nothing else is required when storage is unavailable.
  }
  try {
    const nextState = { ...(window.history.state || {}) };
    delete nextState[SCREEN_RECOVERY_KEY];
    window.history.replaceState(nextState, '');
  } catch {
    // Nothing else is required when navigation state is unavailable.
  }
}

function shouldRecoverScreenAutomatically() {
  const previous = readScreenRecoveryAttempt();
  return !previous || previous.route !== window.location.hash;
}

function ScreenReady() {
  useEffect(() => {
    clearScreenRecoveryAttempt();
    clearScreenFailure();
  }, []);
  return null;
}

class ScreenErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null, recovering: false, saveBlocked: false, failure: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error('Lightweaver screen failed safely', error, info);
    if (shouldRecoverScreenAutomatically()) {
      if (this.props.onBeforeReload?.() === false) {
        const failure = rememberScreenFailure({ error, route: window.location.hash, phase: 'save-blocked' });
        this.setState({ saveBlocked: true, failure });
        return;
      }
      rememberScreenFailure({ error, route: window.location.hash, phase: 'auto-reload' });
      rememberScreenRecoveryAttempt();
      this.setState({ recovering: true }, () => window.location.reload());
      return;
    }
    // The automatic reload already happened for this route — keep a bounded,
    // sanitized record (support code + route + error name only) for the
    // fallback screen and for support conversations.
    const failure = rememberScreenFailure({ error, route: window.location.hash, phase: 'post-reload' });
    this.setState({ failure });
  }

  retryScreen = () => {
    if (this.props.onBeforeReload?.() === false) {
      this.setState({ saveBlocked: true });
      return;
    }
    rememberScreenRecoveryAttempt();
    window.location.reload();
  };

  openLayout = () => {
    clearScreenRecoveryAttempt();
    this.props.onRecover();
  };

  render() {
    if (!this.state.error) return this.props.children;
    if (this.state.recovering) {
      return (
        <div className="screen screen-recovery" role="status" aria-live="polite">
          <div className="screen-recovery-card">
            <span className="screen-recovery-kicker">Lightweaver recovery</span>
            <h1>Restoring your workspace…</h1>
            <p>Lightweaver is reopening this part of your project automatically.</p>
          </div>
        </div>
      );
    }
    return (
      <div className="screen screen-recovery" role="status" aria-live="polite" data-testid="screen-error-fallback">
        <div className="screen-recovery-card">
          <span className="screen-recovery-kicker">Workspace recovery</span>
          <h1>Let’s get you back to your work</h1>
          <p>{this.state.saveBlocked
            ? 'Your project is still open here. Lightweaver did not reload because it could not make a safety copy.'
            : 'Your project is safe. Lightweaver tried reopening this section and needs you to choose what happens next.'}</p>
          <div className="screen-recovery-actions">
            <button type="button" className="btn primary" onClick={this.retryScreen}>Try this screen again</button>
            <button type="button" className="btn" onClick={this.openLayout}>Open Layout</button>
          </div>
          {this.state.failure && (
            <p className="screen-recovery-code" data-testid="screen-recovery-support-code">
              Support code {this.state.failure.code} · {this.state.failure.route || 'unknown screen'} · {this.state.failure.errorName}
            </p>
          )}
          <p className="screen-recovery-help">If this keeps happening, open Layout first and review the item you last changed. Share the support code if you contact support.</p>
        </div>
      </div>
    );
  }
}

// Where a bare URL lands. The card is the front door every time Studio opens
// without a deep link: the owner needs to see that this card is connected and
// current before they start moving through Layout. Deep links are untouched —
// #screen=layout still opens Layout. Only the empty-hash fallback moves.
function defaultView() {
  return 'card';
}
function viewOptions() {
  return { screenKeys: SCREEN_KEYS, fallbackView: defaultView() };
}

// Writing the card route into the hash before React mounts keeps every
// downstream route decision reading from one place — the URL — instead of
// special-casing an empty hash in the view state, the card route and the
// hash-sync effect.
//
// Which section of Card Home a bare hash lands on is decided from the
// journey (`bareRouteFor`), not a completion flag: a returning owner whose
// saved project is already complete for the card Studio remembers should see
// the overview, not be walked back through the setup ladder just because
// Studio reopened. Reading `lw_autosave_v3` / `lw_project_lifecycle_v1` /
// `lw_card_identity_v1` here — the same synchronous localStorage reads
// ProjectContext.jsx and cardIdentity.js make at their own boot — keeps this
// a pure function of the same evidence the journey later re-derives from a
// live connection; nothing here is a second store of that verdict.
function bootstrapFirstRunSetupRoute() {
  try {
    if (window.location.hash) return;
    const rememberedCard = readPersistedCardIdentity();
    const startupCopy = readPreferredStartupProject(PROJECT_AUTOSAVE_KEY, PROJECT_AUTOSAVE_BACKUP_KEY);
    const savedProjectRaw = startupCopy.payload;
    const lifecycleRecord = startupCopy.restoredFrom === 'library' ? null : readProjectLifecycleRecord();
    const savedProject = savedProjectRaw
      ? { layout: savedProjectRaw.layout, installation: lifecycleRecord?.installation || null }
      : null;
    window.history.replaceState(
      null,
      '',
      `${window.location.pathname}${window.location.search}${bareRouteFor({ savedProject, rememberedCard })}`,
    );
  } catch {
    // No hash rewrite is possible without history; the ordinary fallback
    // route still applies.
  }
}
const originalStudioEntryHash = typeof window === 'undefined' ? '' : window.location.hash;
bootstrapFirstRunSetupRoute();

/* ---------- tiny icon set (stroked, 1.6) ---------- */
const I = {
  setup: <svg viewBox="0 0 24 24"><path d="M5 6h14M5 12h14M5 18h14"/><circle cx="9" cy="6" r="2.2"/><circle cx="15" cy="12" r="2.2"/><circle cx="11" cy="18" r="2.2"/></svg>,
  layout: <svg viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M9 9v12"/></svg>,
  pattern: <svg viewBox="0 0 24 24"><path d="M4 12c2-5 6-5 8 0s6 5 8 0"/><path d="M4 17c2-3 6-3 8 0s6 3 8 0"/></svg>,
  'pattern-lab': <svg viewBox="0 0 24 24"><path d="M9 3h6M10 3v5l-5 9a2 2 0 0 0 1.8 3h10.4a2 2 0 0 0 1.8-3l-5-9V3"/><path d="M7.8 15h8.4M9.4 12h5.2"/></svg>,
  show: <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3.2"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2 2M16.4 16.4l2 2M18.4 5.6l-2 2M7.6 16.4l-2 2"/></svg>,
  flash: <svg viewBox="0 0 24 24"><path d="M13 3 5 13h6l-1 8 8-10h-6z"/></svg>,
  settings: <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M19.1 4.9 17 7M7 17l-2.1 2.1"/></svg>,
  playlist: <svg viewBox="0 0 24 24"><path d="M4 7h11M4 12h11M4 17h7"/><circle cx="18" cy="16" r="2.4"/><path d="M20.4 16V9l-3 1"/></svg>,
  installer: <svg viewBox="0 0 24 24"><path d="M3 13l2.5-7.5A1 1 0 0 1 6.5 5h11a1 1 0 0 1 1 .7L21 13v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z"/><path d="M3 13h5l1.5 2.2h5L16 13h5"/></svg>,
  production: <svg viewBox="0 0 24 24"><path d="M4 7h16v12H4zM8 7V4h8v3"/><path d="M8 12h8M12 10v4"/></svg>,
  card: <svg viewBox="0 0 24 24"><rect x="4" y="5" width="16" height="14" rx="2"/><path d="M8 9h8M8 13h5M2 9h2M2 15h2M20 9h2M20 15h2"/></svg>,
  newProject: <svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>,
  importProject: <svg viewBox="0 0 24 24"><path d="M4 7h6l2 2h8v10H4z"/><path d="M12 11v6M9 14l3 3 3-3"/></svg>,
  preferences: <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1"/></svg>,
  exportProject: <svg viewBox="0 0 24 24"><path d="M12 16V5M8 9l4-4 4 4"/><path d="M5 19h14"/></svg>,
  saveProject: <svg viewBox="0 0 24 24"><path d="M5 3h11l3 3v15H5z"/><path d="M8 3v6h7V3M8 15h8v6H8z"/></svg>,
};

/* ---------- Top bar (wired to real project state via props) ---------- */
function TopBar({ projectName, lifecycleLabel, onlineStatus, hasUnsavedChanges, onRenameProject, onLoad, onPreferences, showProject = true }) {
  // In-place project rename: click the breadcrumb name → input; Enter/blur
  // commit through the SAME state path as the Preferences editor
  // (setProjectName); Escape cancels. The blur that follows an Enter/Escape
  // must not double-commit, so key handling marks the edit settled first.
  const [nameDraft, setNameDraft] = useState(null);
  const nameSettledRef = useRef(false);
  const startRename = () => { nameSettledRef.current = false; setNameDraft(projectName); };
  const commitRename = () => {
    if (nameSettledRef.current) return;
    nameSettledRef.current = true;
    // Close the editor before renaming so a throwing rename handler can
    // never strand the breadcrumb in a stuck edit state.
    const next = (nameDraft || '').trim();
    setNameDraft(null);
    if (next && next !== projectName) onRenameProject?.(next);
  };
  const cancelRename = () => {
    nameSettledRef.current = true;
    setNameDraft(null);
  };
  const action = ({ label, title, icon, primary = false, tooltipAlign, testId, onClick }) => (
    <button
      type="button"
      className={`${primary ? 'btn primary' : 'link-btn'} top-action`}
      aria-label={label}
      title={title}
      data-tooltip={label}
      data-tooltip-align={tooltipAlign}
      data-testid={testId}
      onClick={onClick}
    >
      <span className="top-action-icon" aria-hidden="true">{icon}</span>
      <span className="top-action-label">{label}</span>
    </button>
  );
  return (
    <header className="topbar">
      <div className="brand" role="img" aria-label="Lightweaver"><span className="glyph" /><span className="name">Lightweaver</span></div>
      {/* Card Home names and renames the project in its own status row, so
          the crumb would say it twice there; every other screen keeps it. */}
      <nav className="crumb">{showProject && <>
        <span>Projects</span><span className="sep">/</span>
        {nameDraft !== null ? (
          <input
            className="proj proj-edit"
            data-testid="project-name-input"
            aria-label="Project name"
            value={nameDraft}
            autoFocus
            onFocus={e => e.target.select()}
            onChange={e => setNameDraft(e.target.value)}
            onBlur={commitRename}
            onKeyDown={e => {
              if (e.key === 'Enter') { e.preventDefault(); commitRename(); }
              else if (e.key === 'Escape') { e.preventDefault(); cancelRename(); }
            }}
          />
        ) : (
          <button
            type="button"
            className="proj proj-name"
            data-testid="project-name-edit"
            title="Rename project"
            onClick={startRename}
          >{projectName}</button>
        )}
        {hasUnsavedChanges && !onlineStatus && (
          <span className="proj-dirty" data-testid="project-dirty-dot" role="img" aria-label="Unsaved changes" title="Unsaved changes" />
        )}
        {!onlineStatus && lifecycleLabel && (
          <span className="proj-status" data-testid="project-lifecycle-label">{lifecycleLabel}</span>
        )}
      </>}{onlineStatus && (
        <span className="proj-status proj-online-status" data-testid="project-online-status" role="status"
          data-state={onlineStatus.status}>{onlineStatus.label}</span>
      )}</nav>
      <div className="top-right">
        {/* One Projects button: new, open, save and export all live in its panel. */}
        {action({ label: 'Projects', title: 'New, open, save and export projects', icon: I.importProject, testId: 'topbar-projects', onClick: onLoad })}
        {action({ label: 'Preferences', title: 'Open Studio preferences', icon: I.preferences, tooltipAlign: 'end', onClick: onPreferences })}
      </div>
    </header>
  );
}

/* ---------- Left rail: four rooms ---------- */
const ROOM_ICONS = { card: I.card, layout: I.layout, looks: I.pattern, play: I.playlist };
function Rail({ view, navigate, openCard }) {
  const currentRoom = roomForView(view)?.id;
  const item = ({ id, label, home }) => {
    const active = currentRoom === id;
    return (
      <button key={id} aria-label={label} aria-current={active ? 'page' : undefined} className={"rail-item" + (active ? " active" : "")} onClick={() => id === 'card' ? openCard(FIRST_RUN_CARD_SECTION) : navigate(home)}>
        <span className="ico">{ROOM_ICONS[id]}</span><span className="lbl">{label}</span>
      </button>
    );
  };
  return (
    <aside className="rail">
      {STUDIO_ROOMS.map(item)}
      <div className="spring" />
      {/* Workshop entry for manufacturing workers who type the bare domain.
          Kept at the bottom, visually secondary, and NOT part of the normal
          artwork journey — it opens Batch production directly. */}
      <button
        aria-label="Workshop — Batch production"
        className="rail-item rail-workshop"
        title="Batch production for manufacturing workers"
        onClick={() => openCard('workshop')}
      >
        <span className="ico">{I.production}</span><span className="lbl">Workshop</span>
      </button>
    </aside>
  );
}

/* ---------- Room panes: the room's opened views, one shown at a time ---------- */
function RoomPanes({ views, activeView, children }) {
  return views.map(paneView => {
    const active = paneView === activeView;
    return (
      <div key={paneView} className="room-pane" data-room-pane={paneView} hidden={!active} inert={active ? undefined : ''}>
        {children(paneView, active)}
      </div>
    );
  });
}

/* ---------- Room header: the tabs of a room that holds more than one job ---------- */
// Each tab is a route (view + optional tab key), so switching tabs moves the
// URL and the screen follows, exactly like the rail.
const ROOM_TABS = {
  looks: [
    { id: 'choose', label: 'Choose', view: 'pattern', tab: '' },
    { id: 'stacks', label: 'Stacks', view: 'pattern', tab: 'stacks' },
    { id: 'design', label: 'Design', view: 'look-design', tab: '' },
    { id: 'lab', label: 'Lab', view: 'pattern-lab', tab: '' },
  ],
  play: [
    { id: 'playlist', label: 'Playlist', view: 'playlist', tab: '' },
    { id: 'scenes', label: 'Scenes', view: 'show', tab: 'scenes' },
    { id: 'live-sound', label: 'Live sound', view: 'show', tab: '' },
  ],
};
function RoomHeader({ room, view, tab, onSelect }) {
  const tabs = ROOM_TABS[room.id] || [];
  return (
    <div className="room-header" data-testid={`room-header-${room.id}`}>
      <div className="room-tabs" role="tablist" aria-label={`${room.label} tabs`}>
        {tabs.map(item => {
          const selected = item.view === view && item.tab === tab;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={selected}
              data-testid={`room-tab-${item.id}`}
              className={`room-tab${selected ? ' on' : ''}`}
              onClick={() => { if (!selected) onSelect(item.view, item.tab); }}
            >{item.label}</button>
          );
        })}
      </div>
      <div className="room-slots">
        <div className="room-slot room-slot-status" data-room-slot="status" />
        <div className="room-slot room-slot-secondary" data-room-slot="secondary" />
        <div className="room-slot room-slot-primary" data-room-slot="primary" />
      </div>
    </div>
  );
}

/* ---------- Status / Card bar (wired to the card-link state machine) ---------- */
/* One compact status control opens the shared Connection Center. Transport and
   host diagnostics stay out of routine chrome. */
/* The beacon shows the build NUMBER, not the commit hash. The number is the
   repository's commit count, which is the same number GitHub prints as
   "N Commits" — so the owner can read GitHub, read this, and know whether the
   site is running the newest code without decoding anything. That comparison
   is the whole question the beacon exists to answer. The exact revision stays
   in the hover title for anyone who needs to match it to a commit. */
function freshnessPresentation(runningRelease, freshness, { local = false } = {}) {
  const running = `Build ${runningRelease.buildNumber} · revision ${runningRelease.sourceRevision}.`;
  if (local) return { dot: 'on', title: `Local Studio from this computer, not the live site. ${running}` };
  if (freshness.status === 'current') return { dot: 'on', title: `Studio is current. ${running}` };
  if (freshness.status === 'update-ready') {
    const target = `Build ${freshness.buildNumber} · revision ${freshness.buildId}.`;
    // F39: this tab reloads itself the moment it is idle — no card
    // operation, no dialog open, no edit in the last few seconds. Before 60
    // seconds of never finding that moment, the wording still names what it
    // is waiting on; after 60 seconds it stops explaining why and just says
    // what happens next.
    const waiting = freshness.reason === 'idle-wait'
      ? 'New Studio ready, reload when you pause.'
      : `Reloads automatically once idle. Reason: ${freshness.reason || 'operation-active'}.`;
    return { dot: 'warn', title: `Studio ${running} Update ready: ${target} ${waiting}` };
  }
  if (freshness.status === 'unknown') return { dot: 'warn', title: `Studio freshness could not be verified. Running ${running} Reason: ${freshness.reason || 'unknown'}.` };
  return { dot: 'off', title: `Checking the current production Studio build. Running ${running}` };
}

// A dev server (npm run dev) answers its own release marker, so "current"
// there proves nothing about led.mandalacodes.com. The Playwright server is a
// dev server too, but it stands in for production, so it keeps the real states.
const STUDIO_RUNS_LOCAL = Boolean(import.meta.env?.DEV) && !import.meta.env?.VITE_LW_TEST_SERVER;

// "Card firmware" shortens to "Card" on a phone (CSS hides the word), so the
// build number itself is never what the ellipsis eats.
function firmwareLabelParts(label) {
  const match = /^Card firmware (.*)$/.exec(label || '');
  if (!match) return label;
  return <span className="sb-fw-text">Card<span className="sb-fw-word"> firmware</span> {match[1]}</span>;
}

function CopyVersionsButton({ getReport }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  const label = copied ? 'Copied versions' : 'Copy Studio and card versions for a report';
  return (
    <button
      type="button"
      className={`sb-copy-versions${copied ? ' is-copied' : ''}`}
      data-testid="copy-versions"
      title={label}
      aria-label={label}
      onClick={async () => {
        const report = getReport();
        try {
          await navigator.clipboard.writeText(report);
        } catch {
          // No clipboard permission (an old browser, an insecure origin): the
          // line still goes somewhere a person can select it.
          window.prompt?.('Copy this line', report);
        }
        setCopied(true);
      }}
    >
      {copied ? (
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 6.5l2.2 2.2L9.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
      ) : (
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><rect x="3.5" y="3.5" width="6.5" height="6.5" rx="1" fill="none" stroke="currentColor" strokeWidth="1.1" /><path d="M2 8V2.8C2 2.36 2.36 2 2.8 2H8" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" /></svg>
      )}
    </button>
  );
}

function FirmwareStatusControl({ status, installedBuildId, releaseBuildId, releaseError, onOpenFirmwareUpdate }) {
  const details = [
    status.label,
    installedBuildId ? `Installed revision ${installedBuildId}.` : 'No installed card revision is connected.',
    releaseBuildId ? `Signed release revision ${releaseBuildId}.` : `Signed release unavailable: ${releaseError || 'unknown'}.`,
  ].join(' ');
  const common = {
    className: `sb-firmware is-${status.state}`,
    'data-testid': 'footer-firmware-status',
    'data-state': status.state,
    title: details,
    'aria-label': details,
    role: status.actionable ? undefined : 'status',
  };
  return status.actionable
    ? <button type="button" {...common} onClick={onOpenFirmwareUpdate}>{firmwareLabelParts(status.label)}</button>
    : <span {...common}>{firmwareLabelParts(status.label)}</span>;
}

function OfflineStatusControl({ state, onActivate }) {
  if (!state || state.status === 'disabled') return null;
  if (state.status === 'update-waiting') {
    // The label carries the refusal. "Update ready" that silently declines to
    // update is the same to an owner as a broken button; naming the one thing
    // standing in the way turns a dead click into an instruction.
    const blocked = {
      'card-operation-active': {
        label: 'Update after this card step',
        title: 'A Studio update is ready. It will not interrupt the card operation running now — finish or stop it, then press this again.',
      },
      'unsaved-project-transition': {
        label: 'Save, then update',
        title: 'A Studio update is ready. Updating reloads Studio, so save the project first (Save project, top right), then press this again.',
      },
      'no-update-waiting': {
        label: 'No update waiting',
        title: 'Studio is already running the newest build it has downloaded.',
      },
    }[state.reason];
    return (
      <button
        type="button"
        className={`sb-firmware sb-offline is-update-available${blocked ? ' is-blocked' : ''}`}
        data-testid="offline-update-status"
        data-blocked-reason={state.reason || ''}
        title={blocked?.title || 'A newer Studio has been downloaded. This reloads the page into it. It does not touch the card.'}
        onClick={onActivate}
      >
        {blocked?.label || 'Reload for the newest Studio'}
      </button>
    );
  }
  // Only the states that are actually happening to the owner are shown. "Ready
  // offline", "Offline unavailable" and "Preparing offline…" are internals of
  // the browser cache: not questions anyone asked, not actions anyone can take,
  // and sitting in the footer beside the card's firmware line they read as
  // something wrong with the card.
  const label = state.status === 'reloading' ? 'Reopening Studio…'
    : state.status === 'activating' ? 'Applying update…'
      : '';
  if (!label) return null;
  return <span className={`sb-firmware sb-offline is-${state.status}`} data-testid="offline-update-status" role="status">{label}</span>;
}

function StatusBar({ link, lifecycle, footerSurface, atFirmwareVerification, connectionCenterOpen, cardControlOpen, onOpenCardControl, firmwareStatus, firmwareRelease, firmwareReleaseError, onOpenFirmwareUpdate, offlineUpdateState, onActivateOfflineUpdate, testStrip, onToggleTestStrip, onTestStripLengthChange, showTestStrip = true, runningStudioRelease, freshness, cardSavePending = false, cardBlackedOut = false, cardHost = '', ownEditPending = false, restoringCardConnection = false, cardSummary = {} }) {
  // F32: the chip's own recovery — the same request Card Home's banner and
  // the Patterns toolbar button already send, reused through the shell's
  // CardActionsProvider (`recoverLights` wraps
  // lib/cardRecoverLights.recoverCardLightsVerified) instead of a third
  // implementation living here. `useCardActions` reads the nearest
  // provider up the TREE, not the text position of this function, and
  // StatusBar always renders inside <CardActionsProvider> (app.jsx's Shell).
  const cardActions = useCardActions();
  const session = deriveCardSessionView({ link, lifecycle });
  // A draft this browser never saved to the card is kept separately, so the
  // chip says Connected rather than inviting an overwrite. An edit to the
  // project this browser DID save there (a typed LED count, a playlist
  // change) is the owner's own pending save: the chip keeps "Save to card".
  const displayLifecycle = session.capabilities.installedControl && !ownEditPending ? { ...lifecycle, label: 'Connected' } : lifecycle;
  const transportConnected = isCardTransportConnected(link);
  const installedBuildId = (transportConnected ? link.card?.buildId : '') || getInstallFirmwareEvidence()?.buildId || '';
  const [recoveryPending, setRecoveryPending] = useState(false);
  const recoverLights = useCallback(async () => {
    if (recoveryPending || !cardActions) return;
    setRecoveryPending(true);
    try {
      await withStudioHardwareOperation('recover-lights', () => cardActions.recoverLights(
        { patternId: 'warm-white', brightness: 1, syncZones: true },
        { host: link?.host || cardHost, transport: link?.transport, timeoutMs: 3200, restartCard: true },
      ));
    } catch {
      // The chip has no room to write out an error; Card Home's own banner
      // and the Patterns toolbar button still carry the detailed retry path
      // (wire discovery, "still dark") if this first automatic frame is not
      // enough.
    } finally {
      setRecoveryPending(false);
    }
  }, [recoveryPending, cardActions, link?.host, cardHost]);

  return (
    <footer className="status-bar">
      <div className="sb-card">
        <CardStatusControl
          link={link}
          lifecycle={displayLifecycle}
          onOpen={onOpenCardControl}
          open={connectionCenterOpen || cardControlOpen}
          surface={footerSurface}
          atFirmwareVerification={atFirmwareVerification}
          savePending={cardSavePending}
          restoringConnection={restoringCardConnection}
          blackout={cardBlackedOut}
          onRecoverLights={recoverLights}
          recoveryPending={recoveryPending}
        />
        <CardProjectChip firmwareStatus={firmwareStatus} {...cardSummary} />
      </div>

      <span className="sb-spring" aria-hidden="true" />

      <OfflineStatusControl state={offlineUpdateState} onActivate={onActivateOfflineUpdate} />

      <FirmwareStatusControl
        status={footerSurface === 'verify-firmware' ? { ...firmwareStatus, actionable: false } : firmwareStatus}
        installedBuildId={installedBuildId}
        releaseBuildId={firmwareRelease?.buildId}
        releaseError={firmwareReleaseError}
        onOpenFirmwareUpdate={onOpenFirmwareUpdate}
      />

      {(() => {
        const presentation = freshnessPresentation(runningStudioRelease, freshness, { local: STUDIO_RUNS_LOCAL });
        return (
          <div
            className={`sb-freshness is-${freshness.status}`}
            data-testid="studio-freshness"
            title={presentation.title}
            aria-label={presentation.title}
            tabIndex={0}
          >
            <span className={`sb-dot ${presentation.dot}`} aria-hidden="true" />
            <span>{studioBuildLabel(runningStudioRelease, freshness, { local: STUDIO_RUNS_LOCAL })}</span>
            <CopyVersionsButton
              getReport={() => footerVersionReport({
                release: runningStudioRelease,
                freshness,
                local: STUDIO_RUNS_LOCAL,
                connected: transportConnected,
                cardId: link?.card?.id || link?.readiness?.cardId || '',
                connectionLabel: [displayLifecycle?.label, transportConnected && link?.transport ? `via ${({ bridge: 'Wi-Fi bridge', direct: 'Wi-Fi' })[link.transport] || link.transport}` : ''].filter(Boolean).join(', '),
                firmwareStatus,
                installedBuildId,
                origin: typeof window !== 'undefined' ? window.location.origin : '',
              })}
            />
          </div>
        );
      })()}


      {/* Only where it does something. This previews a design on a short bench
          strip, so on the Card and setup screens — which show no preview at all
          — pressing it changed nothing anyone could see, next to a label that
          sounds like it tests the actual strip on the wall. */}
      {showTestStrip && (
      <div className={`sb-teststrip${testStrip.enabled ? ' is-active' : ''}`} data-testid="test-strip-control">
        <button
          type="button"
          className={"sb-ts-toggle" + (testStrip.enabled ? " on" : "")}
          onClick={() => onToggleTestStrip(!testStrip.enabled)}
          aria-pressed={testStrip.enabled}
          aria-label={testStrip.enabled ? 'Stop previewing on a short strip' : 'Preview on a short strip'}
          title="Preview this design as if the strip were short, without changing the saved design"
        >
          {testStrip.enabled ? `Previewing ${testStrip.length} LEDs` : 'Preview short strip'}
        </button>
        {testStrip.enabled && (
          <>
            <input
              className="sb-ts-input"
              type="number"
              min={1}
              max={2000}
              value={testStrip.length}
              onChange={(e) => onTestStripLengthChange(e.target.value)}
              aria-label="Test strip LED count"
            />
          </>
        )}
      </div>
      )}
    </footer>
  );
}

// The Lightweaver mark, its two strokes lighting in turn. Same drawing as the
// page's own startup loader in index.html, so opening reads as one moment.
function StudioLoader({ label }) {
  return (
    <div className="lw-loader" role="status" aria-live="polite">
      <svg viewBox="96 112 320 256" aria-hidden="true"><path d="M104 360 214 120h62L166 360z" /><path d="M266 360 352 172h56l-86 188z" /></svg>
      <span className="lw-loader-label">{label}</span>
    </div>
  );
}

/* ---------- Shell (inside ProjectProvider, real data wired in) ---------- */

function applyStoredStudioTheme() {
  try {
    const saved = JSON.parse(localStorage.getItem('lw_tweaks_v2') || '{}');
    document.documentElement.dataset.theme = saved.theme === 'daylight' ? 'daylight' : 'studio';
  } catch {
    document.documentElement.dataset.theme = 'studio';
  }
}

const DISABLED_OFFLINE_UPDATE_STATE = Object.freeze({ status: 'disabled', registration: null });
// F39: how long a project snapshot has to sit unchanged before a superseded
// Studio tab treats it as "no edit in progress" and reloads.
const STUDIO_FRESHNESS_EDIT_IDLE_MS = 5_000;
const subscribeDisabledOfflineUpdate = () => () => {};

// Every value this project's installation fingerprint may legitimately take for
// the connected card (cardProjectFingerprintVariants). Scene playback projects
// hash their whole content, which no card capability changes.
function studioInstallationFingerprints(project, link) {
  return project?.expressionScenes?.playbackSceneId
    ? [sha256Canonical(project)]
    : studioFingerprintsForCard(project, link);
}

function firmwareRecoveryStateFromSession(session) {
  if (!session) return null;
  if (session.phase === 'rolled-back') return { phase: 'rolled-back' };
  if (['transfer-interrupted', 'commit-rejected'].includes(session.phase)) return { phase: 'blocked', reason: session.phase };
  if (['preflight', 'sending', 'verifying'].includes(session.phase)) return { phase: session.phase };
  return { phase: 'restarting' };
}

function Shell({ offlineUpdateController = null }) {
  const [bridgeBooting, setBridgeBooting] = useState(() => isBridgeCallbackLocation());
  const [bridgeResult, setBridgeResult] = useState(readStoredBridgeResult);
  const bridgeResultAcceptedRef = useRef(Boolean(bridgeResult));
  // The URL is the only place the current screen is recorded. `view` and
  // `cardRoute` are read out of it, never stored beside it — see
  // ../lib/studioRoute.js for why the second copy had to go.
  const initialResumeHash = useRef(originalStudioEntryHash);
  const resumeEntryHash = useRef(canonicalStudioHash(window.location.hash, studioViewFromHash(window.location.hash, viewOptions())));
  const resumeAttempted = useRef(false);
  const resumeUserNavigated = useRef(false);
  const routeStore = useMemo(() => createStudioRouteStore(window), []);
  const routeHash = useSyncExternalStore(routeStore.subscribe, routeStore.read, routeStore.read);
  const view = useMemo(() => studioViewFromHash(routeHash, viewOptions()), [routeHash]);
  const cardRoute = useMemo(() => cardRouteFromHash(routeHash), [routeHash]);
  // The lights follow the screen in front: a stream that belongs to another
  // screen parks until its screen is back, and a pattern click on this one shows.
  useLayoutEffect(() => { lightsDirector.setFrontScreen(view); }, [view]);
  const cardSetupReturnHashRef = useRef('#screen=layout');
  const cardSetupHashRef = useRef('#screen=discovery');
  const cardSetupOpenerRef = useRef(null);
  const takeCardSetupOpener = useCallback(hash => {
    const opener = cardSetupOpenerRef.current;
    cardSetupOpenerRef.current = null;
    return opener?.href === hash ? opener : null;
  }, []);
  const rememberCardSetupOpener = event => {
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    const origin = event.target.closest('a[href^="#screen=discovery"]');
    if (!origin) return;
    cardSetupOpenerRef.current = {
      origin,
      href: origin.getAttribute('href'),
      context: origin.closest('[data-testid="fact-outputs"], main'),
    };
  };
  // A minimized light check remains mounted while the owner visits another
  // Studio screen. Its in-memory counting and card lease must not restart.
  const [cardSetupPersistent, setCardSetupPersistent] = useState(false);
  useEffect(() => {
    if (view === 'discovery') cardSetupHashRef.current = routeHash;
    else cardSetupReturnHashRef.current = routeHash || '#screen=layout';
  }, [routeHash, view]);
  const [installActive, setInstallActive] = useState(false);
  const [hardwareOperationActive, setHardwareOperationActive] = useState(false);
  const [commissioningActive, setCommissioningActive] = useState(readCommissioningProtection);
  const installActiveRef = useRef(false);
  const hardwareOperationActiveRef = useRef(false);
  const commissioningActiveRef = useRef(commissioningActive);
  const installRouteRef = useRef('#screen=card&section=install');
  const [connectionCenterOpen, setConnectionCenterOpen] = useState(false);
  const [updatePromptDismissed, setUpdatePromptDismissed] = useState({ cardId: '', build: null });
  const [restoringCardConnection, setRestoringCardConnection] = useState(() => Boolean(readPersistedCardIdentity()?.id));
  const [boardSetupEntry, setBoardSetupEntry] = useState(null);
  const [cardSavePending, setCardSavePending] = useState(false);
  const cardSaveRef = useRef(false);
  const expressionDeliveryRef = useRef(null);
  const expressionPreviewRef = useRef(null);
  const expressionPreviewContextRef = useRef('');
  const [showSceneEditorOpen, setShowSceneEditorOpen] = useState(false);
  const [pendingExpressionInstallCommit, setPendingExpressionInstallCommit] = useState(null);
  // The connect intent the panel was opened FOR (openCardFlow's connect-panel
  // event detail). '' for every other way in — footer chip, bridge results —
  // so the panel only pre-selects a flow when a resolver actually asked for it.
  const [connectPanelIntent, setConnectPanelIntent] = useState('');
  const [cardControlOpen, setCardControlOpen] = useState(false);
  // Every navigation in the shell goes through here: it moves the URL, and the
  // screen follows because it is derived from the URL. Nothing sets the screen
  // on its own, so nothing can leave the two disagreeing.
  const navigateToView = useCallback(nextView => {
    const target = normalizeStudioView(nextView, viewOptions());
    const current = routeStore.read();
    const next = canonicalStudioHash(current, target);
    // A different screen is a step Back can return to (studioRoute push).
    if (studioViewFromHash(current, viewOptions()) !== target) routeStore.push(next);
    else routeStore.replace(next);
  }, [routeStore]);
  const {
    projectName, setProjectName, serializeProject, flushProjectAutosave, replaceProject, replaceWithNewProject, requestReplacementConfirmation,
    projectLifecycle, projectLifecycleLabel, markProjectPersisted, markProjectEdited, markProjectInstalled, isProjectLifecycleMarkerCurrent,
    projectHasUnsavedChanges, reverifyProjectInstallation, setExpressionScenes, readProjectLifecycle,
    compiledWiring, sectionTargets, starterPending, setStandaloneController, commitProjectStateWithoutEdit,
  } = useProject();
  const offlineUpdateState = useSyncExternalStore(
    offlineUpdateController?.subscribe || subscribeDisabledOfflineUpdate,
    offlineUpdateController?.getState || (() => DISABLED_OFFLINE_UPDATE_STATE),
    offlineUpdateController?.getState || (() => DISABLED_OFFLINE_UPDATE_STATE),
  );
  const projectUnsavedRef = useRef(projectHasUnsavedChanges);
  projectUnsavedRef.current = projectHasUnsavedChanges;
  useEffect(() => {
    offlineUpdateController?.setGuards?.({
      hasActiveMutation: () => installActiveRef.current || hardwareOperationActiveRef.current || commissioningActiveRef.current,
      hasUnsavedTransition: () => projectUnsavedRef.current,
    });
  }, [offlineUpdateController]);
  const runningStudioReleaseRef = useRef(null);
  if (!runningStudioReleaseRef.current) runningStudioReleaseRef.current = getRunningStudioRelease();
  const [freshness, setFreshness] = useState(() => ({
    status: 'checking',
    buildId: runningStudioReleaseRef.current.buildId,
    buildNumber: runningStudioReleaseRef.current.buildNumber,
    reason: '',
  }));
  const firmwareReleaseIdentity = useFirmwareReleaseIdentity(
    `${freshness.buildId}:${freshness.buildNumber}`,
  );
  const freshnessMonitorRef = useRef(null);
  const flushProjectAutosaveRef = useRef(flushProjectAutosave);
  flushProjectAutosaveRef.current = flushProjectAutosave;
  // F39: the freshness monitor's isEditIdle() reads these — a snapshot
  // changing is "an edit just happened", and STUDIO_FRESHNESS_EDIT_IDLE_MS
  // (5s) has to pass with no further change before a superseded tab reloads.
  const serializeProjectRef = useRef(serializeProject);
  serializeProjectRef.current = serializeProject;
  const lastProjectSnapshotRef = useRef('');
  const lastProjectEditAtRef = useRef(0);
  const cloudLibrary = useCloudLibrary();
  const browserAssociationRef = useRef(null);
  const latestProjectSaveStateRef = useRef(null);
  latestProjectSaveStateRef.current = {
    project: serializeProject(),
    marker: {
      generation: projectLifecycle.generation,
      revision: projectLifecycle.editedRevision,
    },
    remoteId: cloudLibrary.activeRemoteProject?.id || '',
  };
  const [googleOutcome, setGoogleOutcome] = useState(studioGoogleSignInOutcome);
  const [googleSaveProjectId] = useState(() => googleOutcome ? studioGoogleSignInSaveProject() : '');
  const [projectsView, setProjectsView] = useState(() => googleOutcome ? 'online' : 'device');
  // A visitor returning from Google with a share link is taken to their copy, not the Projects panel.
  const [projectsPanelOpen, setProjectsPanelOpen] = useState(() => Boolean(googleOutcome && !googleSaveProjectId && !readPendingShareToken()));
  useEffect(() => {
    if (!googleOutcome || !studioGoogleSignInOutcome()) return;
    const returnHash = clearStudioGoogleSignInReturn();
    resumeUserNavigated.current = true;
    routeStore.replace(returnHash);
  }, [googleOutcome, routeStore]);
  const [saveDialogMode, setSaveDialogMode] = useState(() => googleSaveProjectId ? 'google-return' : null);
  const [projectAssociationSaveBlocked, setProjectAssociationSaveBlockedState] = useState(isProjectLibrarySaveBlocked);
  const setProjectAssociationSaveBlocked = useCallback(blocked => {
    setProjectLibrarySaveBlocked(blocked);
    setProjectAssociationSaveBlockedState(blocked === true);
  }, []);
  const cloudLibraryRef = useRef(cloudLibrary);
  cloudLibraryRef.current = cloudLibrary;
  // The io bundle every association transition runs through — see
  // lib/projectAssociation.js for the transition set and its fail-closed
  // contract. Stable identity: every handle reads fresh state through refs.
  const associationIo = useMemo(() => ({
    writeActiveRecordId: writeActiveProjectLibraryRecordId,
    readActiveRecordId: readActiveProjectLibraryRecordId,
    associateRecordGuarded: associateProjectLibraryRecordGuarded,
    clearRecordAssociationGuarded: clearProjectLibraryAssociationGuarded,
    detachCloudProject: () => cloudLibraryRef.current.detachProject(),
    setBrowserAssociationSnapshot: snapshot => { browserAssociationRef.current = snapshot; },
    setSaveBlocked: blocked => setProjectAssociationSaveBlocked(blocked),
  }), [setProjectAssociationSaveBlocked]);
  const currentProjectId = latestProjectSaveStateRef.current.project.id;
  useEffect(() => {
    if (browserAssociationRef.current || cloudLibrary.activeRemoteProject?.id) return;
    const activeRecordId = readActiveProjectLibraryRecordId();
    const activeSnapshot = activeRecordId
      ? readProjectLibraryRecordSnapshot(activeRecordId)
      : null;
    if (activeSnapshot?.record?.project?.id === currentProjectId) {
      browserAssociationRef.current = activeSnapshot;
    }
  }, [cloudLibrary.activeRemoteProject?.id, currentProjectId, projectLifecycle.generation]);
  useEffect(() => {
    if (!cloudLibrary.activeRemoteProject?.id) return;
    adoptCloudProjectAssociation(associationIo);
  }, [associationIo, cloudLibrary.activeRemoteProject?.id]);
  // A library row mutation (rename/duplicate/delete in the Projects panel) may
  // have changed or removed the record the in-memory association snapshot
  // describes; refresh it so the next guarded save compares against reality.
  const refreshBrowserAssociationSnapshot = useCallback(() => {
    const current = browserAssociationRef.current;
    if (!current?.recordId) return;
    try {
      const snapshot = readProjectLibraryRecordSnapshot(current.recordId);
      browserAssociationRef.current = snapshot.record ? snapshot : null;
    } catch {
      // Keep the stale snapshot; the guarded save fails closed against it.
    }
  }, []);
  const [workspaceEvent, setWorkspaceEvent] = useState(null);
  const [dismissedPersistentKey, setDismissedPersistentKey] = useState('');
  const workspaceEventIdRef = useRef(0);
  const fileInputRef = useRef(null);
  const projectFileOpeningRef = useRef(false);
  const [projectFileOpening, setProjectFileOpening] = useState(false);
  const showWorkspaceEvent = useCallback((message, options = {}) => {
    workspaceEventIdRef.current += 1;
    setWorkspaceEvent({ id: workspaceEventIdRef.current, message, kind: options.kind || 'success', persistent: options.persistent === true, review: options.review === true, source: options.source || '' });
  }, []);
  useEffect(() => {
    const channel = createBridgeResultChannel({
      onResult: result => {
        bridgeResultAcceptedRef.current = true;
        setBridgeResult(result);
        navigateToView('layout');
        setConnectionCenterOpen(true);
      },
    });
    let active = true;
    void bootstrapBridgeCallback({ publish: result => channel.publish(result) }).then(outcome => {
      if (!active) return;
      if (outcome.kind === 'failure') setBridgeResult(outcome);
      if (outcome.kind === 'handoff' && !bridgeResultAcceptedRef.current) setBridgeResult(outcome);
      if (outcome.kind !== 'none') {
        navigateToView('layout');
        setConnectionCenterOpen(true);
      }
      setBridgeBooting(false);
    });
    if (bridgeResultAcceptedRef.current) {
      // A callback location already reads as Layout, and bootstrapBridgeCallback
      // is still reading it — the route is canonicalized above once it resolves.
      if (!isBridgeCallbackLocation()) navigateToView('layout');
      setConnectionCenterOpen(true);
    }
    return () => { active = false; channel.close(); };
  }, []);
  useEffect(() => {
    const syncCommissioning = () => {
      const active = readCommissioningProtection();
      commissioningActiveRef.current = active;
      void freshnessMonitorRef.current?.setOperationActive(
        installActiveRef.current || hardwareOperationActiveRef.current || active,
      );
      setCommissioningActive(active);
    };
    window.addEventListener(CARD_COMMISSIONING_CHANGED_EVENT, syncCommissioning);
    window.addEventListener('storage', syncCommissioning);
    syncCommissioning();
    return () => {
      window.removeEventListener(CARD_COMMISSIONING_CHANGED_EVENT, syncCommissioning);
      window.removeEventListener('storage', syncCommissioning);
    };
  }, []);
  useEffect(() => {
    const onHardwareOperationActive = event => {
      const active = event.detail?.active === true;
      hardwareOperationActiveRef.current = active;
      void freshnessMonitorRef.current?.setOperationActive(
        installActiveRef.current || active || commissioningActiveRef.current,
      );
      setHardwareOperationActive(active);
    };
    window.addEventListener(STUDIO_HARDWARE_OPERATION_EVENT, onHardwareOperationActive);
    return () => window.removeEventListener(STUDIO_HARDWARE_OPERATION_EVENT, onHardwareOperationActive);
  }, []);
  useEffect(() => {
    // F39: "idle" for the purpose of an automatic reload — no dialog on
    // screen, and no project edit in roughly the last 5 seconds. Polled by
    // studioFreshness's own idle-watch loop rather than driven by events, so
    // it needs no wiring beyond these two reads.
    const hasOpenDialog = () => {
      const nodes = document.querySelectorAll('[role="dialog"]');
      for (const node of nodes) {
        if (node.hidden) continue;
        const style = window.getComputedStyle?.(node);
        if (style && (style.display === 'none' || style.visibility === 'hidden')) continue;
        if (node.getClientRects?.().length === 0) continue;
        return true;
      }
      return false;
    };
    const isEditIdle = () => {
      // serializeProject() returns a fresh object every call — comparing by
      // reference would never converge (every tick looks like a new edit).
      // Stringify so the comparison is by content.
      let snapshot = '';
      try { snapshot = JSON.stringify(serializeProjectRef.current()); } catch { snapshot = ''; }
      const at = Date.now();
      if (snapshot !== lastProjectSnapshotRef.current) {
        lastProjectSnapshotRef.current = snapshot;
        lastProjectEditAtRef.current = at;
        return false;
      }
      return (at - lastProjectEditAtRef.current) >= STUDIO_FRESHNESS_EDIT_IDLE_MS;
    };
    const monitor = createStudioFreshnessMonitor({
      release: runningStudioReleaseRef.current,
      fetchImpl: window.fetch.bind(window),
      flushAutosave: () => flushProjectAutosaveRef.current(),
      hasOpenDialog,
      isEditIdle,
      reload: () => {
        const testReload = window.__LW_STUDIO_RELOAD_FOR_TEST__;
        if (typeof testReload === 'function') { testReload(); return; }
        // F39: tell a waiting service worker to take over before reloading —
        // activateUpdate() posts SKIP_WAITING and reloads itself once the new
        // worker actually controls the page. If there is nothing waiting (or
        // its own guards refuse), fall through to a plain reload; the fresh
        // release marker we just verified still lands via the network-first
        // navigation fetch either way.
        const activated = offlineUpdateController?.getState?.().registration?.waiting
          ? offlineUpdateController.activateUpdate()
          : false;
        if (activated) return;
        window.location.reload();
      },
      storage: window.sessionStorage,
      locationOrigin: window.location.origin,
      navigatorRef: window.navigator,
      documentRef: window.document,
      windowRef: window,
    });
    freshnessMonitorRef.current = monitor;
    void monitor.setOperationActive(
      installActiveRef.current || hardwareOperationActiveRef.current || commissioningActiveRef.current,
    );
    const unsubscribe = monitor.subscribe(setFreshness);
    setFreshness(monitor.getState());
    void monitor.start();
    return () => {
      unsubscribe();
      monitor.stop();
      if (freshnessMonitorRef.current === monitor) freshnessMonitorRef.current = null;
    };
  }, []);
  useEffect(() => {
    const busy = installActive || hardwareOperationActive || commissioningActive;
    void freshnessMonitorRef.current?.setOperationActive(busy);
  }, [commissioningActive, hardwareOperationActive, installActive]);
  useEffect(() => {
    applyStoredStudioTheme();
    window.addEventListener('lw-preview-settings', applyStoredStudioTheme);
    return () => window.removeEventListener('lw-preview-settings', applyStoredStudioTheme);
  }, []);
  useEffect(() => {
    const onInstallActive = event => {
      const active = event.detail?.active === true;
      installActiveRef.current = active;
      void freshnessMonitorRef.current?.setOperationActive(
        active || hardwareOperationActiveRef.current || commissioningActiveRef.current,
      );
      if (active) {
        const params = new URLSearchParams(window.location.hash.slice(1));
        const legacyInstall = params.get('screen') === 'flash' && params.get('mode') === 'install';
        const canonicalInstall = params.get('screen') === 'card' && params.get('section') === 'install';
        installRouteRef.current = legacyInstall || canonicalInstall ? window.location.hash : '#screen=card&section=install';
        if (!legacyInstall && !canonicalInstall) routeStore.replace(installRouteRef.current);
      }
      setInstallActive(active);
    };
    window.addEventListener('lw-install-active', onInstallActive);
    return () => window.removeEventListener('lw-install-active', onInstallActive);
  }, []);
  const openCardSection = useCallback((section = DEFAULT_CARD_SECTION, { tool, keepBack = false } = {}) => {
    if (installActiveRef.current) return;
    // The rail can select the Card route already on screen. Record the
    // choice even when there is no URL change for the resume effect to see.
    resumeUserNavigated.current = true;
    const currentHash = routeStore.read();
    const params = new URLSearchParams(currentHash.slice(1));
    const fromOtherScreen = studioViewFromHash(currentHash, viewOptions()) !== 'card';
    params.set('screen', 'card');
    params.set('section', isCardSection(section) ? section : DEFAULT_CARD_SECTION);
    params.delete('mode');
    params.delete('task');
    params.delete('intent');
    params.delete('tool');
    if (tool) params.set('tool', tool);
    const nextHash = `#${params.toString()}`;
    flushProjectAutosave();
    if (currentHash === nextHash) return;
    markCardSectionNavigation();
    if (keepBack) routeStore.push(nextHash, { cardToolFrom: currentHash });
    else if (fromOtherScreen) routeStore.push(nextHash);
    else routeStore.replace(nextHash);
  }, [flushProjectAutosave, routeStore]);
  const returnFromCardTool = useCallback((fallbackSection) => {
    if (installActiveRef.current) return;
    if (window.history.state?.cardToolFrom) {
      flushProjectAutosave();
      window.history.back();
    } else {
      openCardSection(fallbackSection);
    }
  }, [flushProjectAutosave, openCardSection]);
  const navigateStudio = useCallback((nextView) => {
    if (installActiveRef.current) return;
    const requested = String(nextView || '').toLowerCase();
    if (requested === 'flash') { openCardSection('support', { tool: 'technician' }); return; }
    if (requested === 'installer') { openCardSection('support', { tool: 'guide' }); return; }
    if (requested === 'production') { openCardSection('workshop'); return; }
    if (requested === 'settings') { openCardSection('preferences'); return; }
    if (requested === 'setup') { openCardSection('setup'); return; }
    if (requested === 'card') { openCardSection(); return; }
    flushProjectAutosave();
    navigateToView(requested);
  }, [flushProjectAutosave, navigateToView, openCardSection]);
  // A room tab is a route: the same screen with a different `tab`, or the
  // room's other screen. Same screen → replace (Back skips tab flips); another
  // screen → push, like a rail move. Blocked while a card write holds the route.
  const navigateRoomTab = useCallback((nextView, nextTab = '') => {
    if (installActiveRef.current) return;
    const target = normalizeStudioView(nextView, viewOptions());
    const current = routeStore.read();
    const sameView = studioViewFromHash(current, viewOptions()) === target;
    const params = new URLSearchParams(sameView ? current.replace(/^#/, '') : '');
    params.set('screen', target);
    if (nextTab) params.set('tab', nextTab); else params.delete('tab');
    const next = canonicalStudioHash(`#${params.toString()}`, target);
    if (sameView) routeStore.replace(next);
    else { flushProjectAutosave(); routeStore.push(next); }
  }, [flushProjectAutosave, routeStore]);
  const roomTab = studioTabFromHash(routeHash, view);
  const onRoomTabChange = useCallback(nextTab => navigateRoomTab(view, nextTab), [navigateRoomTab, view]);

  const closeCardSetup = useCallback(() => {
    setCardSetupPersistent(false);
    if (studioViewFromHash(routeStore.read(), viewOptions()) === 'discovery') {
      routeStore.replace(cardSetupReturnHashRef.current || '#screen=layout');
    }
  }, [routeStore]);

  // A direct replacement URL is the entrance to one check. Once consumed,
  // keep the current discovery screen and its Back entry, but clear the
  // old pin so reloading opens the card's current configured outputs.
  const clearCardSetupReplacement = useCallback(() => {
    const current = new URLSearchParams(routeStore.read().slice(1));
    const onDiscovery = current.get('screen') === 'discovery';
    const params = onDiscovery ? current : new URLSearchParams(cardSetupHashRef.current.slice(1));
    if (!params.has('replace')) return;
    params.delete('replace');
    params.delete('pin');
    const next = `#${params.toString()}`;
    cardSetupHashRef.current = next;
    if (onDiscovery) routeStore.replace(next);
  }, [routeStore]);

  const completeCardSetup = useCallback(() => {
    flushProjectAutosave();
    setCardSetupPersistent(false);
    const guided = new URLSearchParams(cardSetupHashRef.current.slice(1)).get('installer') === '1';
    routeStore.replace(guided ? '#screen=layout&mode=draw&installer=1' : '#screen=layout&mode=draw');
  }, [flushProjectAutosave, routeStore]);

  // The light check's one primary: straight to the card write the owner came
  // for. Same route Card Home's "Save and open Patterns" opens (lw-setup.jsx
  // openPatterns), so the install path is shared, not duplicated.
  const saveCardSetupToCard = useCallback(() => {
    flushProjectAutosave();
    setCardSetupPersistent(false);
    const guided = new URLSearchParams(cardSetupHashRef.current.slice(1)).get('installer') === '1';
    routeStore.replace(`#screen=card&section=setup&task=install-project&next=patterns${guided ? '&installer=1' : ''}`);
  }, [flushProjectAutosave, routeStore]);

  const disconnectCardSetup = useCallback(async () => {
    const requireIdleCard = () => {
      if (installActiveRef.current || hardwareOperationActiveRef.current || commissioningActiveRef.current || cardSaveRef.current) {
        throw new Error('Finish the current card operation before disconnecting.');
      }
    };
    requireIdleCard();
    if (getCardLinkState().transport !== 'direct') {
      const authority = getActiveCardTransportAuthority();
      const requireSameConnection = (bridgeReleased = false) => {
        requireIdleCard();
        const current = getCardLinkState();
        const currentAuthority = getActiveCardTransportAuthority();
        if ((current.transport === 'direct' && current.state !== 'disconnected')
          || (currentAuthority && currentAuthority !== authority)
          || (bridgeReleased && getCardBridgeState().open)) {
          throw new Error('The card connection changed while Studio was disconnecting. Check this card and try again.');
        }
      };
      await releaseCardBridge('disconnected', { beforeDetach: requireSameConnection });
      requireSameConnection(true);
    }
    revokeActiveCardTransportAuthority();
    disconnectCardLink();
    closeCardSetup();
  }, [closeCardSetup]);

  // The one place the route is reconciled. It reads the live URL and derives
  // the screen from that same string — deliberately NOT from the rendered
  // `view`, which is a snapshot of the route as it was when this render began
  // and may already be a navigation behind. Reading both ends from one place
  // is what makes this idempotent and unable to resurrect a screen the owner
  // has left. Layout's `mode` deep link (#screen=layout&mode=draw) survives it,
  // so jumps like the Playlist "Adjust LED count" button still land on Wire.
  // Old `#screen=layout&mode=wire` is a Card install entrance, not a Layout mode.
  useEffect(() => {
    if (bridgeBooting) return;
    // An install owns the route until it finishes: a route change mid-write
    // would swap the screen out from under the card being flashed.
    if (installActiveRef.current) {
      routeStore.replace(installRouteRef.current);
      return;
    }
    const current = routeStore.read();
    routeStore.replace(canonicalStudioHash(current, studioViewFromHash(current, viewOptions())));
  }, [routeHash, bridgeBooting, installActive, routeStore]);

  useEffect(() => {
    if (!workspaceEvent || workspaceEvent.persistent) return undefined;
    const id = workspaceEvent.id;
    const t = setTimeout(() => setWorkspaceEvent(current => current?.id === id ? null : current), 2200);
    return () => clearTimeout(t);
  }, [workspaceEvent]);
  // Recovery is told once, by the persistent lifecycle badge
  // (`lifecycleLabel={projectLifecycleLabel}` below) — a toast repeating the
  // same words used to fire alongside it and say the same thing twice.
  useEffect(() => {
    if (workspaceEvent?.source === 'cloud-save-waiting' && cloudLibrary.syncState.status === 'saved') {
      setWorkspaceEvent(null);
    }
  }, [cloudLibrary.syncState.status, workspaceEvent?.source]);

  // real card status — every screen and the footer read the cardLink state
  // machine. A reload first restores an existing bridge, then safely retries
  // the exact persisted card over local HTTP when no bridge is available.
  const directCardControl = typeof window === 'undefined' ? false : canPushDirectlyToCard(window.location.protocol);
  const cardStatus = useCardStatus({ enabled: directCardControl });
  const cardLink = useSyncExternalStore(subscribeCardLink, getCardLinkState, getCardLinkState);
  const [firmwareRecoveryState, setFirmwareRecoveryState] = useState(() => firmwareRecoveryStateFromSession(readFirmwareUpdateSession()));
  useEffect(() => subscribeToUsbFirmwareRecovery(() => {
    const session = readFirmwareUpdateSession();
    if (!session || session.mode === 'usb') setFirmwareRecoveryState(firmwareRecoveryStateFromSession(session));
  }), []);
  const [lastUpdateVerification, setLastUpdateVerification] = useState(null);
  const retainFirmwareRecoveryState = useCallback(next => {
    if (!next) return;
    if (next.phase === 'reconnected') {
      const pending = recordPendingInstallationVerification(next);
      if (pending) setLastUpdateVerification(pending);
      setFirmwareRecoveryState(null);
      return;
    }
    setFirmwareRecoveryState(current => {
      return current === next ? current : next;
    });
  }, []);
  const pendingInstallationVerification = useMemo(() => {
    const cardId = cardLink.readiness?.cardId;
    const pending = lastUpdateVerification?.record.cardId === cardId
      ? lastUpdateVerification
      : readPendingInstallationVerification(cardId);
    return pendingVerificationForCard(pending, cardLink);
  }, [cardLink, lastUpdateVerification]);
  useEffect(() => {
    const session = readFirmwareUpdateSession();
    const readiness = cardLink.readiness;
    if (!session || session.usbRecoveryId || !readiness?.cardId) return;
    const correlation = correlateFirmwareUpdateRecovery(
      session,
      readiness.firmwareUpdate || {},
      readiness,
    );
    if (correlation.ok && correlation.terminal) {
      // Studio performed this update, and the card has just come back on
      // exactly the build Studio installed — same card id, a new boot id, the
      // expected firmware version and build, and an unchanged project. That is
      // the whole of what the correlation proves, and it is proof, not trust.
      //
      // Without recording it, the stored identity keeps the build the card had
      // BEFORE the update, so the link classifies the card it just updated as
      // 'unexpected-firmware-build' and refuses it. The owner's only way back
      // was "Trust updated card", buried in the Connection Center — asked to
      // vouch for a change Studio made itself.
      //
      // Deliberately narrow: this only ever fires from a correlated session
      // Studio opened. A build change Studio did not perform still has no
      // session to correlate against, so it still requires the deliberate
      // click, and nothing here relaxes that.
      const previous = readPersistedCardIdentity() || {};
      persistCardIdentity({
        ...previous,
        id: readiness.cardId || previous.id,
        firmwareVersion: readiness.firmwareVersion || previous.firmwareVersion,
        buildId: readiness.buildId || previous.buildId,
        buildNumber: readiness.buildNumber || previous.buildNumber,
      });
      retainFirmwareRecoveryState({ phase: 'reconnected', session, readiness, updateStatus: readiness.firmwareUpdate });
      clearFirmwareUpdateSessionIfMatches(session);
      return;
    }
    if (correlation.terminal && correlation.phase === 'rolled-back') {
      setFirmwareRecoveryState({ phase: 'rolled-back', reason: correlation.reason });
      return;
    }
    if (['wrong-card', 'target-mismatch', 'project-changed'].includes(correlation.reason)) {
      setFirmwareRecoveryState(current => current?.phase === 'blocked' && current.reason === correlation.reason
        ? current
        : { phase: 'blocked', reason: correlation.reason });
    }
  }, [cardLink.readiness, retainFirmwareRecoveryState]);
  // A reload restores the installation record unverified (it is a memory, not
  // proof). When the exact card that is connected right now still reports the
  // same project id, revision, and fingerprint the record names, that IS the
  // proof, so the record is promoted back to verified and the card lifecycle can
  // reach `ready` again without a pointless re-install. The match is checked in
  // `reverifyInstallation`, which refuses anything short of an exact three-way
  // agreement — this effect only supplies the live evidence.
  useEffect(() => {
    const readiness = cardLink.readiness;
    if (!CONNECTED_CARD_LINK_STATES.includes(cardLink.state) || !readiness) return;
    reverifyProjectInstallation({
      cardId: cardLink.card?.id || readiness.cardId,
      projectId: readiness.projectId,
      projectRevision: readiness.projectRevision,
      projectFingerprint: readiness.projectFingerprint,
      studioProjectId: serializeProject().id,
      studioProjectFingerprint: studioInstallationFingerprints(serializeProject(), cardLink),
    });
  }, [
    cardLink.state,
    cardLink.card?.id,
    cardLink.readiness,
    projectLifecycle.installation,
    reverifyProjectInstallation,
    serializeProject,
  ]);
  // What the connected card can hold shapes the fingerprint of a project with
  // several arrangements (zone sets), so the memo below depends on it.
  const lifecycleCardCapabilitiesKey = JSON.stringify(connectedCardCapabilities(cardLink) || null);
  const lifecycleCardFingerprint = String(cardLink.readiness?.projectFingerprint || '');
  const lifecycleProject = useMemo(() => {
    const project = serializeProject();
    const structureVariants = studioInstallationFingerprints(project, cardLink);
    const installation = currentInstallation(projectLifecycle);
    // A card-adopted project is bound by its installation record, not by a
    // fingerprint it cannot recompute — so the record stands in for as long as
    // the structure it named is unchanged, not only until the first look edit.
    const verified = structurallyInstalledRecord(projectLifecycle, structureVariants)
      || (installation?.verified === true ? installation : null);
    // Keep the last verified Studio structure as the content-sync baseline
    // after an edit. The edit deliberately revokes `verified` for project
    // identity authority, but it must not erase what this tab last proved was
    // on the card; otherwise every playlist/content change falls through to
    // project-mismatch instead of the direct Save-to-card path.
    const syncedStudioFingerprint = projectLifecycle.installation?.verified === true
      ? projectLifecycle.installation.studioFingerprint
      : '';
    // The variant the record (or the card) already holds, so a project written
    // before capabilities were passed along does not read as edited now.
    const structureFingerprint = reconcileCardProjectFingerprint(structureVariants, syncedStudioFingerprint, lifecycleCardFingerprint);
    return {
      ...project,
      revision: Number.isSafeInteger(verified?.projectRevision)
        ? verified.projectRevision
        : projectLifecycle.editedRevision,
      fingerprint: verified?.projectFingerprint || structureFingerprint,
      liveFingerprint: structureFingerprint,
      syncedFingerprint: syncedStudioFingerprint || structureFingerprint,
      // A verified record whose card-side fingerprint is empty was bound to a
      // card flashed before fingerprint reporting. The lifecycle needs to know
      // that, or it reports a permanent mismatch against the card's own
      // honest empty answer.
      legacyFingerprintBinding: Boolean(verified) && verified.projectFingerprint === '',
    };
  }, [
    projectLifecycle.editedRevision,
    projectLifecycle.generation,
    projectLifecycle.installation?.projectFingerprint,
    projectLifecycle.installation?.projectRevision,
    projectLifecycle.installation?.studioFingerprint,
    projectLifecycle.installation?.verified,
    projectLifecycle.installedRevision,
    lifecycleCardCapabilitiesKey,
    lifecycleCardFingerprint,
    serializeProject,
  ]);
  // FS3: Studio's own light test in progress (never written to the card link).
  const lightTestActivity = useSyncExternalStore(subscribeLightTestActivity, getLightTestActivity, getLightTestActivity);
  const lightTestPhase = activeLightTestPhase(lightTestActivity);
  const cardLifecycle = useMemo(() => deriveCardLifecycle({
    link: cardLink,
    project: lifecycleProject,
    update: firmwareRecoveryState,
    lightTestPhase,
  }), [cardLink, firmwareRecoveryState, lifecycleProject, lightTestPhase]);
  useEffect(() => {
    if (routeHash !== initialResumeHash.current && routeHash !== resumeEntryHash.current) resumeUserNavigated.current = true;
    if (!cardLifecycle.installedControlsReady) return;
    const cardId = cardLink.card?.id;
    if (!resumeAttempted.current) {
      resumeAttempted.current = true;
      const remembered = !resumeUserNavigated.current && chooseCardResumePlace({
        initialHash: initialResumeHash.current,
        currentHash: routeStore.read(), entryHash: resumeEntryHash.current,
        cardId, identityVerified: cardLifecycle.exactCard,
      });
      if (remembered && remembered !== routeStore.read()) { routeStore.replace(remembered); return; }
    }
    rememberCardResumePlace(cardId, routeHash);
  }, [cardLifecycle.installedControlsReady, cardLifecycle.exactCard, cardLink.card?.id, routeHash, routeStore]);
  // F32: the footer chip is on every screen, so it reads the blackout fact
  // off the same shared journey Card Home's banner and the Patterns toolbar
  // already read (useSetupJourney.js) instead of adding a fourth place that
  // samples /api/zones. `refresh: false` — whichever screen is actually
  // mounted (Card Home or Patterns) already freshens this; the footer only
  // subscribes to the shared evidence store, it does not poll the card.
  const footerJourney = useSetupJourney({
    cardLink,
    cardLifecycle,
    project: serializeProject(),
    refresh: false,
  });
  const cardBlackedOut = footerJourney.blackout === true;
  useEffect(() => {
    // F28 — the card page's "Edit in Studio" handoff can leave THIS tab
    // itself carrying the shared card-bridge window name (see
    // releaseInheritedBridgeWindowName in cardBridge.js). Release it here,
    // before the bootstrap below (or anything else this session does) can
    // ever call window.open(url, CARD_BRIDGE_WINDOW_NAME) and silently
    // navigate this very tab in place.
    releaseInheritedBridgeWindowName();
    let active = true;
    const finishRestoring = () => { if (active) setRestoringCardConnection(false); };
    void bootstrapStudioCardConnection().then(finishRestoring, finishRestoring);
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (!directCardControl) return;
    reportDirectCardStatus({
      connected: cardStatus.connected,
      // "checking" here means searching-while-not-connected: a disconnected
      // re-probe shows "Looking for the card…" again, while a routine poll on
      // a live link (connected=true) can never demote it — the reducer also
      // guards established links against a direct 'connecting' event.
      checking: cardStatus.checking && !cardStatus.connected,
      host: cardStatus.host,
      status: cardStatus.status,
      detectedStatus: cardStatus.detectedStatus,
      reason: cardStatus.reason,
      allowAdopt: cardStatus.allowAdopt,
    });
  }, [
    directCardControl,
    cardStatus.connected,
    cardStatus.checking,
    cardStatus.host,
    cardStatus.status,
    cardStatus.detectedStatus,
    cardStatus.reason,
    cardStatus.allowAdopt,
  ]);
  const connected = isCardLinkConnected(cardLink);
  // The project lifecycle remembers a verified installation, including while
  // the card is offline. A different card's fresh status can contradict that
  // history even when the link rejects it as wrong-card and disconnects.
  const projectHeaderLifecycleLabel = projectLifecycleLabel === 'Installed on card'
    && (cardLink.reason === 'wrong-card' || (connected && cardLifecycle.exactProject !== true))
    ? 'Not verified on this card' : projectLifecycleLabel;
  const expressionInstallationReceipt = useMemo(() => {
    const project = serializeProject();
    const installation = currentInstallation(projectLifecycle);
    const activeCardId = String(cardLink.card?.id || cardLink.readiness?.cardId || '').trim();
    const studioFingerprints = studioInstallationFingerprints(project, cardLink);
    const studioFingerprint = reconcileCardProjectFingerprint(studioFingerprints, installation?.studioFingerprint);
    return Object.freeze({
      cardId: installation?.cardId || '',
      playbackSceneId: project.expressionScenes?.playbackSceneId || null,
      studioFingerprint,
      verified: Boolean(
        connected
        && cardLifecycle.state === 'ready'
        && installation?.verified === true
        && activeCardId
        && activeCardId === installation.cardId
        && studioFingerprints.includes(installation.studioFingerprint)
      ),
    });
  }, [cardLifecycle.state, cardLink.card?.id, cardLink.readiness?.cardId, lifecycleCardCapabilitiesKey, connected, projectLifecycle, serializeProject]);
  const expressionPreviewContextKey = useMemo(() => sha256Canonical({
    project: serializeProject(),
    generation: projectLifecycle.generation,
    revision: projectLifecycle.editedRevision,
    cardId: cardLink.card?.id || cardLink.readiness?.cardId || '',
    connected,
  }), [cardLink.card?.id, cardLink.readiness?.cardId, connected, projectLifecycle.editedRevision, projectLifecycle.generation, serializeProject]);
  expressionPreviewContextRef.current = expressionPreviewContextKey;
  // Firmware is a READ of what the card already reported, so it is answered
  // from the transport, not from command readiness — a factory-blank card
  // names its build on the first status and must not be labelled "firmware
  // unknown" while it does so. USB Find Card is the same kind of read when
  // Wi-Fi is down: the install panel already named this firmware.
  const usbInspectedFirmware = useSyncExternalStore(
    subscribeInstallFirmwareEvidence,
    getInstallFirmwareEvidence,
    getInstallFirmwareEvidence,
  );
  useEffect(() => {
    if (!isCardTransportConnected(cardLink) || !cardLink?.card) return;
    settleInstallFirmwareVerification({
      ...cardLink.card,
      bootId: cardLink.readiness?.bootId,
    });
  }, [cardLink]);
  const firmwareStatus = useMemo(() => classifyFooterFirmwareStatus(
    resolveFooterFirmwareInstalled({
      transportConnected: isCardTransportConnected(cardLink),
      connectedCard: cardLink.card,
      usbInspectedFirmware,
    }),
    firmwareReleaseIdentity.state === 'verified' ? firmwareReleaseIdentity.manifest : null,
    { checking: CARD_LINK_SETTLING_STATES.has(cardLink?.state) || usbInspectedFirmware?.verification === 'restarting' },
  ), [cardLink, firmwareReleaseIdentity.manifest, firmwareReleaseIdentity.state, usbInspectedFirmware]);
  const openSetupTask = useCallback(taskId => {
    if (installActiveRef.current) return;
    markCardSectionNavigation();
    flushProjectAutosave();
    // The same evidence Card Home and the working-screen chip decide from. This
    // used to call deriveSetupJourney with a reduced subset, so the task the
    // shell routed to could name a different step than the screen it landed on.
    const journey = assembleSetupJourney({
      cardLink,
      cardLifecycle,
      commissioningFlow: inspectCardCommissioning().flow,
      project: serializeProject(),
      evidence: getCardJourneyEvidence(),
    });
    const session = readFirmwareUpdateSession();
    const rememberedCardId = cardLink.expectedCard?.id || readPersistedCardIdentity()?.id;
    const uncertainUsbRecovery = session?.mode === 'usb' && ['sending', 'verification-unknown'].includes(session.phase)
      && (!rememberedCardId || rememberedCardId === session.cardId);
    const nextTask = taskId || (uncertainUsbRecovery ? 'update-firmware' : journey.taskId);
    if (nextTask === 'update-firmware') {
      rememberCardReturnIntent({
        hash: routeStore.read(),
        cardId: session?.cardId || cardLink.card?.id || cardLink.readiness?.cardId,
      });
    }
    routeStore.replace(setupTaskRoute(nextTask));
  }, [cardLifecycle, cardLink, flushProjectAutosave, routeStore, serializeProject]);
  const openConnectionCenter = useCallback(() => {
    setConnectPanelIntent('');
    setConnectionCenterOpen(true);
  }, []);
  const openInstallerConnection = useCallback(() => {
    connectCloseArmedRef.current = false;
    setCardControlOpen(false);
    setConnectPanelIntent('installer');
    setConnectionCenterOpen(true);
  }, []);
  const closeConnectionCenter = useCallback(() => {
    setConnectPanelIntent('');
    setConnectionCenterOpen(false);
  }, []);
  // Intent-completion close (phase 5). "Established" for this purpose is a
  // verified command-ready link OR a lifecycle already past the connection
  // question (ready, or confirming — a verified transport whose remaining
  // evidence is not the Connect panel's job).
  const bridgeStatusConfirmed = cardLink.transport !== 'bridge'
    || (Boolean(cardLink.validatedBootId)
      && cardLink.readiness?.bootId === cardLink.validatedBootId
      && cardLink.readiness?.cardId === cardLink.card?.id);
  const cardLinkEstablished = bridgeStatusConfirmed && (connected
    || (isCardTransportConnected(cardLink) && cardLink?.cardBlank === true)
    || cardLifecycle?.state === 'ready'
    || cardLifecycle?.state === 'confirming');
  const cardLinkEstablishedRef = useRef(cardLinkEstablished);
  cardLinkEstablishedRef.current = cardLinkEstablished;
  const connectCloseArmedRef = useRef(false);
  // Screens ask for the Connection Center by dispatching the connect-panel
  // event (via openCardFlow in lib/cardFlowEntry.js) instead of DOM-clicking
  // the footer chip's test id. This takes the same path openCardControl takes
  // for a not-ready card: the control drawer closes so the panel is the one
  // card surface showing.
  useEffect(() => {
    const openPanel = event => {
      if (commissioningShouldSuppressConnectOverlay(inspectCardCommissioning().flow)) {
        setCardControlOpen(false);
        setConnectionCenterOpen(false);
        return;
      }
      setCardControlOpen(false);
      setConnectPanelIntent(String(event?.detail?.connectIntent || ''));
      setConnectionCenterOpen(true);
      // A panel opened FOR connecting (the event always carries a connect
      // intent) closes itself when the link becomes established while open,
      // so the owner lands back where they asked from instead of on a "Done"
      // resting state. Opened while already established, it stays a normal
      // inspectable panel — nothing to complete, nothing to auto-close.
      connectCloseArmedRef.current = !cardLinkEstablishedRef.current;
    };
    window.addEventListener(OPEN_CONNECT_PANEL_EVENT, openPanel);
    return () => window.removeEventListener(OPEN_CONNECT_PANEL_EVENT, openPanel);
  }, []);
  useEffect(() => {
    if (!connectionCenterOpen) {
      connectCloseArmedRef.current = false;
      // The intent belongs to one opening. Clearing it on close keeps a later
      // footer-chip or drawer open from replaying a stale pre-selection.
      setConnectPanelIntent('');
      return;
    }
    // Only a transition observed while open completes the intent. A pair or
    // take-over mid-flight has not established the link yet, so nothing
    // closes under it; the close fires when its verification lands.
    if (connectCloseArmedRef.current && cardLinkEstablished) {
      const cardId = cardLink.card?.id || cardLink.readiness?.cardId || '';
      connectCloseArmedRef.current = false;
      if (/^lw-[a-f0-9]{12}$/.test(cardId) && !confirmedBoardProfile(cardId)) return;
      setConnectionCenterOpen(false);
    }
  }, [connectionCenterOpen, cardLinkEstablished, cardLink.card?.id, cardLink.readiness?.cardId]);
  useEffect(() => {
    if (cardRoute.section !== 'boards') setBoardSetupEntry(null);
  }, [cardRoute.section]);
  const returnToBoardSetup = () => {
    setBoardSetupEntry(null);
    openCardSection('overview');
    openInstallerConnection();
  };
  const saveLedCountToCard = useCallback(async () => {
    if (cardSaveRef.current) return;
    const host = cardLink.host || cardStatus.host;
    if (!host) return;
    cardSaveRef.current = true;
    setCardSavePending(true);
    dismissNoticeKey('led-count-save-error');
    try {
      await withStudioHardwareOperation('save-led-count', async () => {
        const snapshot = serializeProject();
        const studioFingerprint = studioFingerprintForCard(snapshot, cardLink);
        const result = await applyTypedLedCountToCard({
          host,
          transport: cardLink.transport,
          project: {
            projectId: snapshot.id,
            projectName: snapshot.name,
            projectRevision: projectLifecycle.editedRevision,
            projectFingerprint: studioFingerprint,
            strips: snapshot.layout?.strips || [],
            patchBoard: snapshot.layout?.patchBoard,
            wiring: snapshot.layout?.wiring,
            standaloneController: snapshot.devices?.standaloneController,
            // The fingerprint above was built for this card's capabilities, so
            // the config it labels must be too.
            cardCapabilities: connectedCardCapabilities(cardLink),
          },
        });
        if (result.reason === 'requires-light-test' || result.reason === 'staged-candidate') {
          flushProjectAutosave();
          openCardFlow('install-project', { startProjectInstall: true });
          return;
        }
        if (!result.applied) return;
        const config = result.runtimePackage?.config || {};
        markProjectInstalled({
          generation: projectLifecycle.generation,
          revision: projectLifecycle.editedRevision,
          cardId: cardLink.card?.id || cardLink.readiness?.cardId,
          projectRevision: config.projectRevision,
          projectFingerprint: config.projectFingerprint,
          studioFingerprint,
          verified: true,
        });
      });
    } catch (error) {
      publishNotice({
        key: 'led-count-save-error',
        testId: 'led-count-save-error',
        tone: 'error',
        title: 'Could not save the LED count',
        body: error?.message || 'Check the card connection and try again.',
        source: 'save-led-count',
      });
    } finally {
      cardSaveRef.current = false;
      setCardSavePending(false);
    }
  }, [
    cardLink.card?.id,
    cardLink.host,
    cardLink.transport,
    cardLink.readiness?.cardId,
    cardStatus.host,
    flushProjectAutosave,
    markProjectInstalled,
    projectLifecycle.editedRevision,
    projectLifecycle.generation,
    serializeProject,
  ]);
  const saveProjectToCard = useCallback(async () => {
    if (cardSaveRef.current) return;
    const playbackSceneId = serializeProject()?.expressionScenes?.playbackSceneId;
    if (playbackSceneId) {
      return expressionDeliveryRef.current?.({ sceneId: playbackSceneId, saveBrowserFirst: false, projectPlayback: true });
    }
    const host = cardLink.host || cardStatus.host;
    if (!host) return;
    cardSaveRef.current = true;
    setCardSavePending(true);
    dismissNoticeKey('card-save-error');
    try {
      await withStudioHardwareOperation('save-project', async () => {
        const snapshot = serializeProject();
        const studioFingerprint = studioFingerprintForCard(snapshot, cardLink);
        // A comp with an overlay plays on the card as a recording (v3/compOverlaySave.js).
        const compSave = await prepareCompOverlaysForSave({ snapshot, compiledWiring, sectionTargets, cardLink, host });
        // The recording is kept for the next save; keeping it is not an edit.
        if (compSave?.recorded.length) commitProjectStateWithoutEdit(() => setStandaloneController(current => ({ ...current, sequenceAssets: compSave.storedController.sequenceAssets })));
        const cardSnapshot = compSave?.cardController
          ? { ...snapshot, devices: { ...snapshot.devices, standaloneController: compSave.cardController } }
          : snapshot;
        // The same project input Layout's Save to card builds
        // (lib/cardSaveProject.js), so both write identical sections and the
        // install is never marked verified for a config Layout would not send.
        const shapeMap = await resolveShapeMapForProject({
          standaloneController: cardSnapshot.devices?.standaloneController,
          strips: snapshot.layout?.strips || [],
          compiledWiring,
        });
        const prepared = prepareCardDeployment(cardSaveProjectFromSnapshot(cardSnapshot, {
          compiledWiring,
          projectRevision: projectLifecycle.editedRevision,
          projectFingerprint: studioFingerprint,
          shapeMap,
        }), connectedCardEvidence(cardLink));
        prepareCardStoragePayload(prepared.runtimePackage, { maxBytes: connectedCardConfigLimitBytes(cardLink) });
        const packageForCard = runtimePackageForCardOperation(prepared.runtimePackage, { operation: 'save' });
        // A slow or briefly quiet card is asked again (F-C1), and the footer
        // does not call it gone while this save is checking it.
        noteCardCheckHold();
        const before = await withCardReadRetry(() => readCardProjectEvidence({ host, transport: cardLink.transport, timeoutMs: CARD_READ_RETRY.timeoutMs }))
          .finally(() => noteCardCheckRelease());
        await syncRuntimePackageToCard({
          host,
          transport: cardLink.transport,
          runtimePackage: packageForCard,
          allowProjectChange: true,
          mediaInstall: packageForCard.mediaAssets?.length ? {
            project: {
              strips: snapshot.layout?.strips || [],
              patchBoard: snapshot.layout?.patchBoard,
              wiring: snapshot.layout?.wiring,
              compiledWiring,
              groupings: snapshot.layout?.groupings ?? null,
              layoutLayerGroups: snapshot.layout?.layerGroups || [],
              symmetry: snapshot.layout?.symmetry || null, sidesMirrored: snapshot.pattern?.sidesMirrored !== false,
              sectionFamilies: snapshot.layout?.sectionFamilies || [],
              palette: snapshot.pattern?.palette || [],
              hidden: snapshot.layout?.hidden || {},
              bpm: snapshot.pattern?.bpm,
              gammaEnabled: snapshot.pattern?.gammaEnabled,
              gammaValue: snapshot.pattern?.gammaValue,
              symSettings: snapshot.pattern?.symSettings,
              sectionTargets,
            },
            confirmPairing: () => window.confirm('Touch a physical control on the Lightweaver card, then choose Continue to save recorded media to this exact card.'),
          } : null,
        });
        const exactPrepared = { ...prepared, cardId: before.cardId };
        const verification = await waitForCardDeploymentVerification(
          exactPrepared,
          { readEvidence: () => readCardProjectEvidence({ host, transport: cardLink.transport }) },
        );
        markProjectInstalled({
          generation: projectLifecycle.generation,
          revision: projectLifecycle.editedRevision,
          cardId: verification.cardId || before.cardId,
          projectRevision: exactPrepared.config.projectRevision,
          projectFingerprint: exactPrepared.config.projectFingerprint,
          studioFingerprint,
          verified: true,
        });
        if (compSave?.sentences.length) showCompSaveNotice(compSave.sentences);
      });
    } catch (error) {
      // Never silent. A change the card keeps for its light test opens that
      // test with one sentence; anything else says what went wrong. The chip
      // stays on Save to card until a later write succeeds.
      const outcome = cardSaveOutcome(error);
      publishNotice(outcome.notice);
      if (outcome.needsLightTest) {
        flushProjectAutosave();
        openCardFlow('install-project', { startProjectInstall: true });
      }
    } finally {
      cardSaveRef.current = false;
      setCardSavePending(false);
    }
  }, [
    cardLink.host,
    cardStatus.host,
    cardLink,
    flushProjectAutosave,
    compiledWiring,
    markProjectInstalled,
    projectLifecycle.editedRevision,
    projectLifecycle.generation,
    serializeProject,
    sectionTargets,
    setStandaloneController,
    commitProjectStateWithoutEdit,
  ]);
  // The card holds what this browser last saved to it, and the owner has since
  // edited that same project. Only then does the footer offer Save to card
  // over the installed-controls drawer.
  const ownEditPending = (cardLifecycle.state === 'length-mismatch' || cardLifecycle.state === 'content-mismatch')
    && Boolean(projectLifecycle.installation?.cardId)
    && projectLifecycle.installation.cardId === (cardLink.card?.id || cardLink.readiness?.cardId)
    // Another window changed the card since this browser saved it: that is
    // the stale-save conflict, owned by the save banner, never a footer write.
    && !cardChangedSinceSeen(projectLifecycle.installation, cardLink.readiness);
  const openInstalledCardControl = useCallback(() => {
    setConnectionCenterOpen(false);
    setCardControlOpen(true);
  }, []);
  const [verificationRegion, setVerificationRegion] = useState(null);
  const [verificationEntry, setVerificationEntry] = useState(0);
  const focusVerification = useRef(false);
  useEffect(() => {
    if (verificationRegion && focusVerification.current) {
      verificationRegion.focus();
      focusVerification.current = false;
    }
    if (view !== 'card' || cardRoute.section !== 'install') focusVerification.current = false;
  }, [cardRoute.section, verificationRegion, view]);
  const savedUpdate = readFirmwareUpdateSession();
  const rememberedCardId = cardLink.expectedCard?.id || readPersistedCardIdentity()?.id;
  const observedCardId = cardLink.readiness?.cardId || cardLink.card?.id;
  const verifyFirmware = !installActive && !['wrong-card', 'target-mismatch', 'update-rolled-back'].includes(cardLifecycle.state)
    && cardLink.reason !== 'wrong-card' && ['sending', 'verification-unknown'].includes(savedUpdate?.phase)
    && (!observedCardId || observedCardId === savedUpdate.cardId)
    && hasResumablePreservingUsbUpdate({
      session: savedUpdate,
      cardId: rememberedCardId || observedCardId,
      releaseManifest: firmwareReleaseIdentity.state === 'verified' ? firmwareReleaseIdentity.manifest : null,
    });
  let footerSurface = cardSurfaceForLifecycle(cardLifecycle);
  if (verifyFirmware) footerSurface = 'verify-firmware';
  else if (ownEditPending) footerSurface = cardLifecycle.state === 'length-mismatch' ? 'length-save' : 'content-save';
  else if (cardLifecycle.state === 'found-unpaired' && cardLink.discoveredCard?.id) footerSurface = 'pair';
  else if (footerSurface === 'connection-center' && commissioningShouldSuppressConnectOverlay(inspectCardCommissioning().flow)) footerSurface = 'setup';

  if (footerSurface === 'setup' && footerJourney.taskId === 'recover-operation' && cardLifecycle.state === 'attention-required') footerSurface = 'review-recovery';

  const openCardControl = useCallback(() => {
    const surface = footerSurface;
    const route = new URLSearchParams(window.location.hash.slice(1));
    if ((surface === 'length-save' || surface === 'content-save')
        && route.get('screen') === 'layout' && route.get('installer') === '1') {
      flushProjectAutosave();
      openCardFlow('install-project', { startProjectInstall: true, installerSetup: true });
      return;
    }
    if (surface === 'length-save') {
      if (serializeProject()?.expressionScenes?.playbackSceneId) void saveProjectToCard();
      else void saveLedCountToCard();
      return;
    }
    if (surface === 'content-save') {
      void saveProjectToCard();
      return;
    }
    // "Found — pair" does what it says (simpler-journeys C5): pairing a card
    // already found is the whole job, the same pairDiscoveredCard the dialog's
    // Connect calls. Only a failure opens the dialog, which then explains it.
    if (surface === 'pair') {
      setCardControlOpen(false);
      void pairDiscoveredCard(cardLink).then(
        result => { if (!result?.ok) setConnectionCenterOpen(true); },
        () => setConnectionCenterOpen(true),
      );
      return;
    }
    if (surface === 'card-control') openInstalledCardControl();
    else if (['setup', 'review-recovery', 'verify-firmware'].includes(surface)) {
      if (surface === 'verify-firmware') {
        focusVerification.current = true;
        setVerificationEntry(entry => entry + 1);
      }
      setCardControlOpen(false);
      setConnectionCenterOpen(false);
      openSetupTask(surface === 'verify-firmware' ? 'update-firmware' : undefined);
    } else {
      setCardControlOpen(false);
      setConnectionCenterOpen(true);
    }
  }, [footerSurface, cardLink, flushProjectAutosave, openInstalledCardControl, openSetupTask, saveLedCountToCard, saveProjectToCard, serializeProject]);
  const closeCardControl = useCallback(() => setCardControlOpen(false), []);
  const reconnectFromCardControl = useCallback(() => {
    setCardControlOpen(false);
    setConnectionCenterOpen(true);
  }, []);
  const manageCardsFromCardControl = useCallback(() => {
    reconnectFromCardControl();
    setConnectPanelIntent('manage-cards');
  }, [reconnectFromCardControl]);
  const summaryCardId = cardLink.card?.id || cardLink.readiness?.cardId || '';
  const openAdvancedPattern = useCallback(pattern => {
    const intent = cardEditIntentForPattern(pattern);
    if (!intent) return;
    const { key: intentKey, id } = intent;
    const url = new URL(window.location.href);
    const alternateKey = intentKey === 'editLook' ? 'editPattern' : 'editLook';
    url.searchParams.delete(alternateKey);
    url.searchParams.set(intentKey, id);
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    setCardControlOpen(false);
    openCardSection('overview');
  }, [openCardSection]);
  const clearBridgeResult = useCallback(outcome => {
    clearStoredBridgeResult();
    bridgeResultAcceptedRef.current = false;
    setBridgeResult(outcome === 'complete' ? { kind: 'complete' } : null);
  }, []);
  const onConnectCard = useCallback((host = '', { background = false } = {}) => {
    if (directCardControl) {
      if (background && isCardLinkUserDisconnected()) return null;
      if (!background) resumeCardLink();
      return cardStatus.connect?.(host);
    }
    return connectCardLink(host, { background });
  }, [directCardControl, cardStatus.connect]);

  const isProjectSwitchSnapshotCurrent = useCallback(captured => {
    const latest = latestProjectSaveStateRef.current;
    return latest?.project?.id === captured?.project?.id
      && latest.marker.generation === captured?.marker?.generation
      && latest.marker.revision === captured?.marker?.revision
      && latest.remoteId === captured?.remoteId;
  }, []);

  const saveProjectToBrowserGuarded = useCallback(async project => {
    if (flushProjectAutosave() !== true) {
      return { ok: false, reason: 'browser-recovery-failed' };
    }
    const expectedAssociationSnapshot = browserAssociationRef.current;
    const result = await saveCurrentProjectToLibraryGuarded(project, expectedAssociationSnapshot
      ? { expectedAssociationSnapshot }
      : {});
    if (result?.ok) browserAssociationRef.current = result.associationSnapshot;
    return result;
  }, [flushProjectAutosave]);

  const saveBeforeCardProjectSwitch = useCallback(async () => {
    const snapshot = latestProjectSaveStateRef.current;
    return runProjectSwitchSaveBarrier({
      snapshot,
      flushBrowserRecovery: () => flushProjectAutosave(),
      saveAuthoritative: async captured => {
        if (projectAssociationSaveBlocked) {
          return { ok: false, reason: 'association-handoff-failed' };
        }
        if (captured.remoteId) {
          const result = await cloudLibrary.saveNow({
            expectedRemoteId: captured.remoteId,
            expectedMarker: captured.marker,
          });
          return result?.ok ? { ok: true, destination: 'cloud' } : result;
        }
        try {
          const result = await saveProjectToBrowserGuarded(captured.project);
          if (!result?.ok) return result;
          if (result.record?.project?.id !== captured.project.id) {
            return { ok: false, reason: 'browser-library-mismatch' };
          }
          markProjectPersisted('browser', captured.marker);
          return { ok: true, destination: 'browser' };
        } catch {
          return { ok: false, reason: 'browser-library-failed' };
        }
      },
      isSnapshotCurrent: isProjectSwitchSnapshotCurrent,
    });
  }, [cloudLibrary, flushProjectAutosave, isProjectSwitchSnapshotCurrent, markProjectPersisted, projectAssociationSaveBlocked, saveProjectToBrowserGuarded]);

  // Test strip mode (src/lib/testStrip.js) — a bench/session-only override,
  // never part of the saved project. Read fresh at mount, then kept in sync
  // with any other write (e.g. another tab) via its changed event.
  const [testStrip, setTestStripState] = useState(readTestStrip);
  useEffect(() => {
    const sync = () => setTestStripState(readTestStrip());
    window.addEventListener(TEST_STRIP_CHANGED_EVENT, sync);
    return () => window.removeEventListener(TEST_STRIP_CHANGED_EVENT, sync);
  }, []);
  const onToggleTestStrip = useCallback((enabled) => {
    if (enabled) {
      setTestStripState(startTestStripSession({ length: readTestStrip().length }));
      return;
    }
    void stopTestStripSession({ host: readStoredCardHost(), transport: getCardLinkState().transport })
      .catch(() => {
        // The override is already disabled. A candidate that cannot be proven
        // as ours is deliberately left for the card's normal safety flow.
      });
    setTestStripState(readTestStrip());
  }, []);
  const onTestStripLengthChange = useCallback((rawLength) => {
    const length = Number(rawLength);
    setTestStripState(writeTestStrip({ enabled: readTestStrip().enabled, length }));
  }, []);

  // real project actions
  const onSave = useCallback(async (destination) => {
    if (projectAssociationSaveBlocked) {
      showWorkspaceEvent('Saving is blocked because Studio could not establish a safe destination for this project. Open another project or restore browser storage before retrying.', { kind: 'error', persistent: true, review: true });
      return { ok: false, reason: 'association-save-blocked' };
    }
    if (destination === 'choose') {
      setSaveDialogMode('choose');
      return { ok: false, reason: 'destination-required' };
    }
    if (destination === 'online' || (destination !== 'browser'
      && cloudLibrary.session.status === 'authenticated' && cloudLibrary.activeRemoteProject)) {
      const result = await cloudLibrary.saveNow({ expectedRemoteId: latestProjectSaveStateRef.current.remoteId });
      if (result.ok) showWorkspaceEvent('Saved online');
      else if (result.reason === 'queued' || Number(result.error?.status) >= 500) {
        showWorkspaceEvent('Save queued — waiting to retry online.', { kind: 'offline', persistent: true, review: true, source: 'cloud-save-waiting' });
      } else if (result.reason === 'stale-session' || [401, 403].includes(Number(result.error?.status))) {
        showWorkspaceEvent('Your session changed. Sign in again from Projects.', { kind: 'error', persistent: true, review: true, source: 'cloud-save-session' });
      }
      else if (['workspace-changed', 'unassociated'].includes(result.reason)) {
        showWorkspaceEvent(result.error?.message || 'Could not save online. Open Projects to review the sync status.', {
          kind: 'error', persistent: true, review: true, source: 'cloud-save',
        });
      }
      return result;
    }
    if (destination !== 'browser' && cloudLibrary.session.status === 'authenticated' && cloudLibrary.session.role !== 'customer') {
      setSaveDialogMode('online');
      return { ok: false, reason: 'destination-required' };
    }
    try {
      const { project, marker } = latestProjectSaveStateRef.current;
      const result = await saveProjectToBrowserGuarded(project);
      if (!result?.ok) {
        const error = new Error(result?.reason === 'browser-conflict'
          ? 'Another tab saved a newer browser copy. Reopen that copy before saving again.'
          : 'Studio could not verify this browser save. Export a backup, then try again.');
        error.reason = result?.reason;
        throw error;
      }
      if (isProjectLifecycleMarkerCurrent(marker)) markProjectPersisted('browser', marker);
      showWorkspaceEvent(formatBrowserProjectSaveLabel(result.record));
      return result;
    } catch (error) {
      showWorkspaceEvent(error?.message || 'Browser save failed', { kind: 'error', persistent: true, review: true });
      return { ok: false, reason: error?.reason || 'browser-save-failed', error };
    }
  }, [cloudLibrary, isProjectLifecycleMarkerCurrent, markProjectPersisted, projectAssociationSaveBlocked, saveProjectToBrowserGuarded, showWorkspaceEvent]);

  const stopExpressionScenePreview = useCallback(async (reason = 'user') => {
    const active = expressionPreviewRef.current;
    if (!active) return { restored: true };
    expressionPreviewRef.current = null;
    try {
      return await active.session.stop(reason);
    } finally {
      active.releaseOperation();
    }
  }, []);

  const startExpressionScenePreview = useCallback(async ({ frame, sceneId, onStateChange } = {}) => {
    if (expressionPreviewRef.current || cardSaveRef.current || hardwareOperationActiveRef.current) {
      return { ok: false, reason: 'busy', message: 'Another card operation is already running.' };
    }
    if (!Array.isArray(frame) || !frame.length) {
      return { ok: false, reason: 'invalid-preview-frame', message: 'Wait for an exact rendered frame before trying it on the lights.' };
    }
    const host = cardLink.host || cardStatus.host;
    const authority = getActiveCardTransportAuthority(host);
    if (!host || !authority || authority.revoked) {
      return { ok: false, reason: 'disconnected', message: 'Connect this exact card before trying the scene on its lights.' };
    }
    const contextKey = expressionPreviewContextRef.current;
    const snapshot = serializeProject();
    if (!snapshot.expressionScenes?.scenes?.some(scene => scene.id === sceneId)) {
      return { ok: false, reason: 'scene-source-mismatch', message: 'The current scene source changed before preview could start.' };
    }
    let evidence;
    try {
      evidence = await readSceneDeliveryCardEvidence({ host, transport: cardLink.transport, cardLink, connected });
    } catch (error) {
      return { ok: false, reason: error?.reason || 'preflight-unavailable', message: 'The card state could not be captured exactly. Physical preview was not started.', error };
    }
    const exactCardId = String(evidence.cardId || '').trim();
    const exactBuildId = String(evidence.buildId || '').trim();
    const status = evidence.status || {};
    const exactIdentity = exactCardId
      && exactBuildId
      && exactCardId === String(status.cardId || '').trim()
      && exactCardId === String(evidence.wiringStatus?.cardId || '').trim()
      && exactBuildId === String(status.buildId || '').trim()
      && exactBuildId === String(evidence.wiringStatus?.buildId || '').trim();
    const ready = evidence.cardAccess === 'ready'
      && status.runtimePhase === 'ready'
      && ['knownGoodProject', 'commandReady', 'playbackReady', 'outputReady'].every(flag => status[flag] === true)
      && evidence.wiringStatus?.hasCandidate !== true
      && String(evidence.wiringStatus?.state || '').toLowerCase() === 'known-good';
    if (!exactIdentity || !ready) {
      return { ok: false, reason: exactIdentity ? 'card-not-ready' : 'card-identity-changed', message: 'The exact connected card and its verified wiring must be ready before physical preview can start.' };
    }
    if (String(status.projectId || status.piece?.id || '').trim() !== String(snapshot.id || '').trim()) {
      return { ok: false, reason: 'project-mismatch', message: 'Install this project on the connected card before trying its scene on the lights.' };
    }
    let desiredConfig;
    try {
      desiredConfig = prepareCardDeployment({
        projectId: snapshot.id,
        projectName: snapshot.name,
        projectRevision: projectLifecycle.editedRevision,
        projectFingerprint: status.projectFingerprint || undefined,
        strips: snapshot.layout?.strips || [],
        patchBoard: snapshot.layout?.patchBoard,
        wiring: snapshot.layout?.wiring,
        symmetry: snapshot.layout?.symmetry || null, sidesMirrored: snapshot.pattern?.sidesMirrored !== false,
        standaloneController: snapshot.devices?.standaloneController,
      }, { capabilities: status.capabilities ?? connectedCardCapabilities(cardLink) }).config;
    } catch (error) {
      return { ok: false, reason: 'wiring-identity-unavailable', message: 'This Layout could not be compiled exactly. Install the Layout changes first.', error };
    }
    const topology = compareSceneExpressionPreviewTopology({ cardStatus: status, desiredConfig });
    if (!topology.ok) return topology;
    if (!authority.ownerCapability) {
      return {
        ok: false,
        reason: 'owner-capability-required',
        message: 'Reconnect as the card owner so Studio can verify its saved Layout, then try again.',
      };
    }
    let installedEnvelope;
    try {
      installedEnvelope = validateProjectEnvelope(
        await createCardProjectRepository({ authority }).read(snapshot.id),
      );
    } catch (error) {
      const sourceError = new Error('Studio could not verify the saved Layout on this card. Reconnect as the card owner, then install the Layout changes first.', { cause: error });
      sourceError.reason = error?.reason || error?.code || 'installed-source-unavailable';
      return {
        ok: false,
        reason: sourceError.reason,
        message: sourceError.message,
        error: sourceError,
      };
    }
    if (String(installedEnvelope.contentHash || '').toLowerCase() !== String(status.projectFingerprint || '').toLowerCase()) {
      return {
        ok: false,
        reason: 'installed-source-fingerprint-mismatch',
        message: 'The card source and installed runtime do not identify the same Layout. Install the Layout changes first.',
      };
    }
    const sourceMapping = compareSceneExpressionPreviewSourceMapping({
      installedProject: installedEnvelope.project,
      draftProject: snapshot,
    });
    if (!sourceMapping.ok) return sourceMapping;
    if (expressionPreviewContextRef.current !== contextKey || getActiveCardTransportAuthority(host) !== authority) {
      return { ok: false, reason: 'preview-context-changed', message: 'The project or card changed while physical preview was preparing.' };
    }
    let zones;
    try {
      zones = await authority.request('/api/zones');
    } catch (error) {
      return { ok: false, reason: error?.reason || 'card-snapshot-unavailable', message: 'The card playback snapshot could not be captured exactly. Physical preview was not started.', error };
    }
    if (expressionPreviewContextRef.current !== contextKey || getActiveCardTransportAuthority(host) !== authority) {
      return { ok: false, reason: 'preview-context-changed', message: 'The project or card changed while physical preview was preparing.' };
    }
    const releaseOperation = beginStudioHardwareOperation('scene-rehearsal');
    let active = null;
    const session = createSceneExpressionPreviewSession({
      expectedCardId: exactCardId,
      host,
      transport: cardLink.transport,
      authority,
      readSnapshot: async () => ({ status, zones: Array.isArray(zones) ? zones : zones?.zones }),
      validateCurrent: () => expressionPreviewContextRef.current === contextKey
        && !authority.revoked
        && getActiveCardTransportAuthority(host) === authority,
      onStateChange: next => {
        onStateChange?.(next);
        if (active && ['error', 'superseded'].includes(next?.state)) {
          if (expressionPreviewRef.current === active) expressionPreviewRef.current = null;
          active.releaseOperation();
        }
      },
    });
    try {
      await session.start(frame);
    } catch (error) {
      releaseOperation();
      return { ok: false, reason: error?.reason || 'preview-start-failed', message: error?.message || 'Physical preview could not start.', error };
    }
    active = { session, releaseOperation, contextKey };
    expressionPreviewRef.current = active;
    return {
      ok: true,
      controller: {
        push: pixels => expressionPreviewRef.current === active && session.push(pixels),
        stop: async reason => {
          if (expressionPreviewRef.current === active) return stopExpressionScenePreview(reason);
          const result = await session.stop(reason);
          active.releaseOperation();
          return result;
        },
        status: () => session.status(),
      },
    };
  }, [cardLink, cardStatus.host, connected, projectLifecycle.editedRevision, serializeProject, stopExpressionScenePreview]);

  useEffect(() => {
    const editorHostActive = view === 'pattern-lab' || (view === 'show' && showSceneEditorOpen);
    if (!editorHostActive && expressionPreviewRef.current) void stopExpressionScenePreview('navigation');
  }, [showSceneEditorOpen, stopExpressionScenePreview, view]);

  const installExpressionScene = useCallback(async ({ sceneId, saveBrowserFirst = false, projectPlayback = false, onProgress } = {}) => {
    if (expressionPreviewRef.current) {
      const stopped = await stopExpressionScenePreview('install');
      if (stopped?.restored !== true && stopped?.ownershipTransferred !== true) {
        return { ok: false, reason: 'preview-restore-unverified', message: 'The previous card playback was not verified, so installation did not start.' };
      }
    }
    if (cardSaveRef.current) return { ok: false, reason: 'busy', message: 'Another card save is already running.' };
    if (saveBrowserFirst) {
      const browserSave = await onSave();
      if (!browserSave?.ok) return { ...browserSave, message: 'Save this project in Studio before installing the scene.' };
    }
    const host = cardLink.host || cardStatus.host;
    const authority = getActiveCardTransportAuthority(host);
    if (!host || !authority) {
      openConnectionCenter();
      return { ok: false, reason: 'disconnected', message: sceneDeliveryFailureMessage('disconnected') };
    }
    const snapshot = serializeProject();
    const marker = {
      generation: projectLifecycle.generation,
      revision: projectLifecycle.editedRevision,
    };
    const sourceHash = sha256Canonical(snapshot);
    const requestedSceneId = String(sceneId || snapshot.expressionScenes?.playbackSceneId || '');
    const playbackChanges = snapshot.expressionScenes?.playbackSceneId !== requestedSceneId;
    const targetRevision = marker.revision + (playbackChanges ? 1 : 0);
    let cardEvidence;
    let plan;
    try {
      cardEvidence = await readSceneDeliveryCardEvidence({
        host,
        transport: cardLink.transport,
        cardLink,
        connected,
      });
      const options = {
        revision: targetRevision,
        expectedHead: cardLink.readiness?.projectHead || null,
        cardEvidence,
      };
      plan = projectPlayback
        ? prepareProjectPlaybackDelivery(snapshot, options)
        : prepareExpressionSceneDelivery(snapshot, { ...options, sceneId: requestedSceneId });
    } catch (error) {
      const reason = error?.reason || 'preflight-unavailable';
      return { ok: false, reason, message: sceneDeliveryFailureMessage(reason), error };
    }
    if (!plan.ok) return { ...plan, message: sceneDeliveryFailureMessage(plan.reason) };

    const replacement = plan.replacementSummary;
    const replacementCopy = replacement
      ? `This installs ${replacement.nextStepCount} scene step${replacement.nextStepCount === 1 ? '' : 's'} as the card playlist. Your ${replacement.previousLookCount} saved library look${replacement.previousLookCount === 1 ? '' : 's'} ${replacement.previousLookCount === 1 ? 'remains' : 'remain'} in the editable project.`
      : 'This installs the current project playback on the card.';
    const confirmed = window.confirm(
      cardNeedsTouch({ readiness: cardLink.readiness, evidence: cardEvidence })
        ? `${replacementCopy}\n\nTouch a physical control on the Lightweaver card now. Then choose Continue to request a short-lived save permission from that exact card.`
        : `${replacementCopy}\n\nChoose Continue to save to this card.`,
    );
    if (!confirmed) return { ok: false, reason: 'cancelled', message: sceneDeliveryFailureMessage('cancelled'), replacementSummary: replacement };

    cardSaveRef.current = true;
    setCardSavePending(true);
    try {
      const acquireAuthority = async ({ expectedCardId }) => {
        const current = getActiveCardTransportAuthority(host);
        if (current && !current.revoked && current.cardId === expectedCardId) return current;
        return reacquireCardTransportAuthority({
          host,
          expectedCardId,
          transport: cardLink.transport,
        });
      };
      const operations = createSceneDeliveryOperations({
        authority,
        host,
        transport: cardLink.transport,
        cardLink,
        connected,
        acquireAuthority,
        onProgress,
      });
      const result = await runExpressionSceneDelivery(plan, operations);
      if (result.ok && result.state === 'on-card' && result.verification?.status) {
        reportCardStatusEnvelope({
          host,
          status: result.verification.status,
          transport: cardLink.transport,
        });
      }
      const stillCurrent = isProjectLifecycleMarkerCurrent(marker)
        && sha256Canonical(serializeProject()) === sourceHash;
      if (result.ok && result.state === 'on-card' && stillCurrent) {
        if (playbackChanges) {
          setPendingExpressionInstallCommit({
            marker,
            targetRevision,
            planHash: plan.envelope.contentHash,
            cardId: plan.cardId,
            projectRevision: plan.prepared.config.projectRevision,
            projectFingerprint: plan.prepared.config.projectFingerprint,
          });
          setExpressionScenes(current => ({ ...current, playbackSceneId: requestedSceneId }));
        } else {
          markProjectPersisted('card', marker);
          markProjectInstalled({
            ...marker,
            cardId: plan.cardId,
            projectRevision: plan.prepared.config.projectRevision,
            projectFingerprint: plan.prepared.config.projectFingerprint,
            studioFingerprint: plan.envelope.contentHash,
            verified: true,
          });
        }
      }
      return {
        ...result,
        message: result.ok ? 'Scene source and playback were verified on the card.' : sceneDeliveryFailureMessage(result.reason, result.state),
        replacementSummary: replacement,
        installedSceneId: requestedSceneId,
        installedSourceHash: plan.envelope.contentHash,
        currentDraftRetained: !stillCurrent,
      };
    } finally {
      cardSaveRef.current = false;
      setCardSavePending(false);
    }
  }, [
    cardLink,
    cardStatus.host,
    connected,
    isProjectLifecycleMarkerCurrent,
    markProjectInstalled,
    markProjectPersisted,
    onSave,
    openConnectionCenter,
    projectLifecycle.editedRevision,
    projectLifecycle.generation,
    serializeProject,
    setExpressionScenes,
    stopExpressionScenePreview,
  ]);
  expressionDeliveryRef.current = installExpressionScene;

  useEffect(() => {
    const pending = pendingExpressionInstallCommit;
    if (!pending) return;
    if (projectLifecycle.generation !== pending.marker.generation
      || projectLifecycle.editedRevision > pending.targetRevision) {
      setPendingExpressionInstallCommit(null);
      return;
    }
    if (projectLifecycle.editedRevision !== pending.targetRevision) return;
    const current = serializeProject();
    if (sha256Canonical(current) !== pending.planHash) {
      setPendingExpressionInstallCommit(null);
      return;
    }
    const marker = { generation: pending.marker.generation, revision: pending.targetRevision };
    markProjectPersisted('card', marker);
    markProjectInstalled({
      ...marker,
      cardId: pending.cardId,
      projectRevision: pending.projectRevision,
      projectFingerprint: pending.projectFingerprint,
      studioFingerprint: pending.planHash,
      verified: true,
    });
    setPendingExpressionInstallCommit(null);
  }, [
    markProjectInstalled,
    markProjectPersisted,
    pendingExpressionInstallCommit,
    projectLifecycle.editedRevision,
    projectLifecycle.generation,
    serializeProject,
  ]);

  const onLaunchBridge = useCallback(async operation => {
    await launchBridgeOperation(operation, {
      persistProject: async () => {
        const result = await saveProjectToBrowserGuarded(serializeProject());
        if (!result?.ok) {
          const error = new Error('Studio could not safely save this project in the browser before opening the Bridge.');
          error.reason = result?.reason;
          throw error;
        }
        const record = result.record;
        markProjectPersisted('browser');
        if (operation === 'install-current-release' || operation === 'recover-current-release') {
          const commissioningSaved = await writeCardCommissioning(beginCardCommissioning({
            source: 'native-bridge',
            operation,
            strategy: 'clean-recovery',
            projectRecord: record,
            projectRevision: projectLifecycle.editedRevision,
            projectGeneration: projectLifecycle.generation,
          }));
          if (commissioningSaved !== true) {
            const error = new Error('Studio saved the project, but could not save the card recovery state. Check browser storage, then try opening Bridge again. Bridge was not opened.');
            error.reason = 'commissioning-save-failed';
            throw error;
          }
        }
      },
      navigate: url => {
        const testNavigate = window.__LW_BRIDGE_NAVIGATE_FOR_TEST__;
        if (typeof testNavigate === 'function') testNavigate(url);
        else window.location.assign(url);
      },
    });
  }, [markProjectPersisted, projectLifecycle.editedRevision, projectLifecycle.generation, saveProjectToBrowserGuarded, serializeProject]);
  const onDownload = useCallback(async () => {
    const { project, marker } = latestProjectSaveStateRef.current;
    const partialCardCopy = projectCopyKind(project) === 'card-partial';
    try {
      const ok = await exportProjectToFile({ serializeProject: () => project, projectName: project.name });
      if (!ok) {
        showWorkspaceEvent('No backup file was saved.', { kind: 'info' });
        return;
      }
      if (isProjectLifecycleMarkerCurrent(marker)) markProjectPersisted('file', marker);
      const filename = canonicalProjectFileName(project.name);
      showWorkspaceEvent(partialCardCopy
        ? `Partial card copy saved: ${filename} (no artwork)`
        : `Backup ready: ${filename}`);
    } catch (error) {
      const reason = error?.message || 'Try saving again.';
      showWorkspaceEvent(`Could not save the project backup. ${reason}`, { kind: 'error', persistent: true });
    }
  }, [isProjectLifecycleMarkerCurrent, markProjectPersisted, showWorkspaceEvent]);
  // A signed-in owner's work lives in the online library, so Open lands there.
  const cloudSignedIn = cloudLibrary.session.status === 'authenticated';
  const onLoad = useCallback(() => {
    setProjectsView(cloudSignedIn ? 'online' : 'device');
    setProjectsPanelOpen(true);
  }, [cloudSignedIn]);
  const openOnlineProjects = useCallback(() => {
    setProjectsView('online');
    setProjectsPanelOpen(true);
  }, []);
  // Preferences' "Manage projects" button (and any other surface) opens the
  // panel through this event, the same pattern as the Connect panel.
  useEffect(() => {
    window.addEventListener(OPEN_PROJECTS_PANEL_EVENT, onLoad);
    return () => window.removeEventListener(OPEN_PROJECTS_PANEL_EVENT, onLoad);
  }, [onLoad]);
  // Retry for the association save block: re-run the exact handoff the current
  // workspace needs; success lifts the block (the banner disappears).
  const retryAssociationSaveBlock = useCallback(async () => {
    const result = await retryAssociationHandoff({
      hasActiveCloudProject: Boolean(cloudLibraryRef.current.activeRemoteProject?.id),
      io: associationIo,
    });
    if (result.ok) showWorkspaceEvent('Saving works again. Save the project to keep this work.');
  }, [associationIo, showWorkspaceEvent]);
  const onMatchedCardProjectLoaded = useCallback(async ({ source, recordId, recordSnapshot, expectedMarker }) => {
    const markerPresent = Number.isSafeInteger(expectedMarker?.generation)
      && Number.isSafeInteger(expectedMarker?.revision);
    if (source === 'browser' && !markerPresent) {
      return { ok: false, reason: 'lifecycle-marker-required' };
    }
    const associationIsCurrent = () => !markerPresent || isProjectLifecycleMarkerCurrent(expectedMarker);
    // Every destination change runs through lib/projectAssociation.js — the
    // one audited set of mutual-exclusion transitions (cloud clears the
    // browser pointer, browser detaches cloud, failures block saving).
    if (source === 'cloud') {
      if (!associationIsCurrent()) return { ok: false, reason: 'superseded' };
      return adoptCloudProjectAssociation(associationIo);
    }
    if (!['browser', 'production', 'unassociated'].includes(source)) return { ok: true };
    if (source === 'browser') {
      return adoptBrowserRecordAssociation({
        recordId,
        recordSnapshot,
        isMarkerCurrent: associationIsCurrent,
        io: {
          ...associationIo,
          markProjectPersisted: () => markProjectPersisted('browser', expectedMarker),
          markProjectEdited,
        },
      });
    }
    return adoptUnassociatedWorkspace({ isMarkerCurrent: associationIsCurrent, io: associationIo });
  }, [associationIo, isProjectLifecycleMarkerCurrent, markProjectEdited, markProjectPersisted]);
  const onMatchedCardProjectVerified = useCallback(({ evidence, expectedMarker }) => {
    if (!Number.isSafeInteger(expectedMarker?.generation)
      || !Number.isSafeInteger(expectedMarker?.revision)
      || !evidence?.cardId
      || !Number.isSafeInteger(evidence?.projectRevision)
      || evidence.projectRevision < 0
      || !/^[a-f0-9]{16,64}$/.test(String(evidence?.projectFingerprint || ''))) {
      return { ok: false, reason: 'exact-installation-evidence-required' };
    }
    // Bind the normalized Studio snapshot that actually replaced the project.
    // A signed production restore can gain current schema defaults; its live
    // structure need not hash to the card's installed package fingerprint.
    const snapshot = latestProjectSaveStateRef.current;
    if (!isProjectLifecycleMarkerCurrent(expectedMarker)
      || snapshot?.marker?.generation !== expectedMarker.generation
      || snapshot?.marker?.revision !== expectedMarker.revision) {
      return { ok: false, reason: 'superseded' };
    }
    const next = markProjectInstalled({
      generation: expectedMarker.generation,
      revision: expectedMarker.revision,
      cardId: evidence.cardId,
      projectRevision: evidence.projectRevision,
      projectFingerprint: evidence.projectFingerprint,
      studioFingerprint: studioFingerprintForCard(snapshot.project, undefined, evidence.projectFingerprint),
      verified: true,
    });
    return next?.installedRevision === expectedMarker.revision
      && next?.installation?.verified === true
      ? { ok: true }
      : { ok: false, reason: 'superseded' };
  }, [isProjectLifecycleMarkerCurrent, markProjectInstalled]);
  const openBrowserProject = useCallback(async project => {
    const recordId = String(project?.id || '');
    const recordSnapshot = readProjectLibraryRecordSnapshot(recordId);
    if (!recordSnapshot.record || recordSnapshot.record.project?.id !== project?.project?.id) {
      return { ok: false, reason: 'browser-conflict' };
    }
    const replacement = await replaceProject(recordSnapshot.record.project);
    if (!replacement.ok) return replacement;
    const association = await onMatchedCardProjectLoaded({
      source: 'browser',
      recordId,
      recordSnapshot,
      expectedMarker: replacement.marker,
    });
    return association.ok ? replacement : { ...association, replacementCommitted: true };
  }, [onMatchedCardProjectLoaded, replaceProject]);
  const onImport = useCallback(() => {
    if (!projectFileOpeningRef.current) fileInputRef.current?.click();
  }, []);
  const onNew = useCallback(async () => {
    const result = await replaceWithNewProject();
    if (result.ok) clearAllProjectAssociations(associationIo);
    return result;
  }, [associationIo, replaceWithNewProject]);
  const onStartNewProject = useCallback(async () => {
    const result = await onNew();
    if (result?.ok) navigateStudio('layout');
    return result;
  }, [navigateStudio, onNew]);
  // THE association cleanup a project-file import performs after a committed
  // replacement — lib/projectTransfer.js owns the order; these are the app's
  // handles on the three association stores. Shared with every import surface
  // through the CardActionsProvider (importProjectFile), so Setup, Layout, and
  // Preferences imports run exactly this sequence too.
  const projectImportCleanup = useMemo(
    () => createImportAssociationCleanup(associationIo),
    [associationIo],
  );
  const onFile = useCallback(async (event) => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    if (!file) return;
    input.value = '';
    if (projectFileOpeningRef.current) return;
    projectFileOpeningRef.current = true;
    setProjectFileOpening(true);
    try {
      const result = await importProjectFromPickedFile(file, { replaceProject, ...projectImportCleanup });
      if (result.ok) {
        setProjectsPanelOpen(false);
        if (result.missingRecordingNotice) {
          showWorkspaceEvent(result.missingRecordingNotice, { kind: 'info', persistent: true });
        } else {
          showWorkspaceEvent(`Opened ${result.project?.name || 'project'} from file`);
        }
      } else if (result.reason === 'invalid') {
        showWorkspaceEvent('Could not open this project file. Choose a compatible Lightweaver project backup.', { kind: 'error', persistent: true });
      }
    } catch (error) {
      const reason = error instanceof SyntaxError ? 'Choose a valid Lightweaver project backup.' : error?.message || 'Try opening the file again.';
      showWorkspaceEvent(`Could not open this project file. ${reason}`, { kind: 'error', persistent: true });
    } finally {
      projectFileOpeningRef.current = false;
      setProjectFileOpening(false);
    }
  }, [projectImportCleanup, replaceProject, showWorkspaceEvent]);

  const cardSetupOpen = view === 'discovery' || cardSetupPersistent;
  const underlyingView = view === 'discovery'
    ? studioViewFromHash(cardSetupReturnHashRef.current, viewOptions())
    : view;
  const underlyingCardRoute = view === 'discovery'
    ? cardRouteFromHash(cardSetupReturnHashRef.current)
    : cardRoute;
  const Screen = SCREEN_BY_ID[underlyingView];
  // Looks and Play hold more than one job, so they get a tab row above the
  // screen. Card and Layout keep their own full-height screens.
  const currentRoom = roomForView(underlyingView);
  const roomHasTabs = Boolean(currentRoom && ROOM_TABS[currentRoom.id]);
  const wrapRoom = content => (roomHasTabs ? (
    <div className="room-shell" data-room={currentRoom.id}>
      <RoomHeader room={currentRoom} view={underlyingView} tab={underlyingView === view ? roomTab : ''} onSelect={navigateRoomTab} />
      <div className="room-body">{content}</div>
    </div>
  ) : content);
  // Every view of the current room that has been opened since the owner
  // entered the room stays mounted, so a tab switch keeps Lab's undo and
  // drafts and Show's sound. Leaving the room unmounts them all (RoomPanes is
  // keyed by room), exactly as a screen change did before the rooms.
  const roomKey = currentRoom?.id || underlyingView;
  const [roomVisits, setRoomVisits] = useState({ room: roomKey, views: [underlyingView] });
  const paneViews = roomVisits.room === roomKey
    ? (roomVisits.views.includes(underlyingView) ? roomVisits.views : [...roomVisits.views, underlyingView])
    : [underlyingView];
  useEffect(() => {
    setRoomVisits(current => (current.room === roomKey && current.views.includes(underlyingView)
      ? current
      : { room: roomKey, views: current.room === roomKey ? [...current.views, underlyingView] : [underlyingView] }));
  }, [roomKey, underlyingView]);
  const screenProps = {
    connected: connected,
    cardHost: cardLink.host || cardStatus.host,
    cardLink: cardLink,
    cardLifecycle: cardLifecycle,
    onConnectCard: onConnectCard,
    onOpenConnectionCenter: openConnectionCenter,
    onOpenInstallerConnection: openInstallerConnection,
    boardSetupEntry: boardSetupEntry,
    onReturnToBoardSetup: returnToBoardSetup,
    onOpenProjects: onLoad,
    go: navigateStudio,
    onOpenSection: openCardSection,
    onReturnFromTool: returnFromCardTool,
    onOpenSetupTask: openSetupTask,
    onFirmwareRecoveryState: retainFirmwareRecoveryState,
    pairingInDialog: connectionCenterOpen && footerSurface === 'pair',
    onVerifyFirmware: verifyFirmware ? openCardControl : undefined,
    onVerificationRegion: setVerificationRegion,
    verificationEntry: verificationEntry,
    pendingInstallationVerification: pendingInstallationVerification,
    firmwareStatus: firmwareStatus,
    firmwareReleaseManifest: firmwareReleaseIdentity.state === 'verified' ? firmwareReleaseIdentity.manifest : null,
    onRenameProject: setProjectName,
    replaceProject: replaceProject,
    currentProject: serializeProject(),
    projectGeneration: projectLifecycle.generation,
    activeCloudProjects: cloudLibrary.activeProjects,
    browserProjects: cloudLibrary.browserProjects,
    readBrowserProjects: listProjectLibraryRecords,
    readCloudProject: cloudLibrary.readCardProjectCandidate,
    openMatchingCardProject: cloudLibrary.openMatchingCardProject,
    confirmProjectReplacement: requestReplacementConfirmation,
    saveBeforeCardProjectSwitch: saveBeforeCardProjectSwitch,
    saveProjectToBrowserGuarded: saveProjectToBrowserGuarded,
    isProjectSwitchSnapshotCurrent: isProjectSwitchSnapshotCurrent,
    onMatchedProjectLoaded: onMatchedCardProjectLoaded,
    onMatchedProjectVerified: onMatchedCardProjectVerified,
    onStartNewProject: onStartNewProject,
    onSaveProject: onSave,
    onInstallExpressionScene: installExpressionScene,
    expressionInstallationReceipt: expressionInstallationReceipt,
    onStartExpressionScenePreview: startExpressionScenePreview,
    onStopExpressionScenePreview: stopExpressionScenePreview,
    onExpressionSceneEditorOpenChange: setShowSceneEditorOpen,
    expressionPreviewContextKey: expressionPreviewContextKey,
    route: underlyingCardRoute,
  };
  let persistentNotice = null;
  if (cloudLibrary.activeRemoteProject && cloudLibrary.syncState.conflict) {
    persistentNotice = {
      key: `conflict:${cloudLibrary.activeRemoteProject.id}:${cloudLibrary.syncState.conflict.error?.requestId || 'active'}`,
      kind: 'conflict',
      source: 'cloud-sync',
      message: 'Online conflict — choose which revision to keep.',
      persistent: true,
      review: true,
    };
  } else if (cloudLibrary.activeRemoteProject && cloudLibrary.syncState.status === 'error') {
    const syncError = cloudLibrary.syncState.error;
    persistentNotice = {
      key: `error:${cloudLibrary.activeRemoteProject.id}:${syncError?.code || syncError?.message || 'active'}`,
      kind: 'error',
      source: 'cloud-sync',
      message: (['payload_too_large', 'project_media_unavailable'].includes(syncError?.code) && syncError.message)
        || 'Online save needs attention.',
      persistent: true,
      review: true,
    };
  } else if (cloudLibrary.activeRemoteProject && !cloudLibrary.syncState.online) {
    persistentNotice = {
      key: `offline:${cloudLibrary.activeRemoteProject.id}`,
      kind: 'offline',
      message: 'Offline — browser recovery continues until the online project can sync.',
      persistent: true,
      review: false,
    };
  }
  useEffect(() => {
    if (!persistentNotice) setDismissedPersistentKey('');
  }, [persistentNotice?.key]);
  const visiblePersistentNotice = persistentNotice?.key === dismissedPersistentKey ? null : persistentNotice;
  const visibleWorkspaceNotice = visiblePersistentNotice || workspaceEvent;

  // ── Workspace events into the notice layer ──────────────────────────────
  // These used to be two fixed-position `<aside>`s, the second pinned under
  // the first with a hardcoded `top: 122px`. The layer stacks them properly,
  // and — the point of the whole change — they are no longer the ONLY two
  // messages in Studio that decline to shove the interface down.
  //
  // The lifecycle stays exactly where it was (workspaceEvent state, the
  // 2200ms timer, dismissedPersistentKey). This only changes where the
  // message is drawn, so every existing test assertion still holds.
  const workspaceNoticeTone = (kind) => {
    if (kind === 'conflict' || kind === 'error') return 'error';
    if (kind === 'offline') return 'warning';
    if (kind === 'success') return 'success';
    return 'info';
  };
  useEffect(() => {
    if (!visibleWorkspaceNotice) {
      dismissNoticeKey('workspace-event');
      return;
    }
    publishNotice({
      key: 'workspace-event',
      testId: 'workspace-notice',
      tone: workspaceNoticeTone(visibleWorkspaceNotice.kind),
      // Kept verbatim: specs assert on this text with toContainText.
      title: visibleWorkspaceNotice.message,
      source: visibleWorkspaceNotice.source || 'workspace',
      action: visibleWorkspaceNotice.review
        ? { label: 'Review', onSelect: visibleWorkspaceNotice.source?.startsWith('cloud-') ? openOnlineProjects : () => openCardSection('preferences') }
        : null,
      onDismiss: () => {
        if (visiblePersistentNotice) setDismissedPersistentKey(visiblePersistentNotice.key);
        else setWorkspaceEvent(null);
      },
    });
  }, [
    visibleWorkspaceNotice?.id,
    visibleWorkspaceNotice?.key,
    visibleWorkspaceNotice?.message,
    visibleWorkspaceNotice?.kind,
    visibleWorkspaceNotice?.review,
    visibleWorkspaceNotice?.source,
    visiblePersistentNotice?.key,
    openOnlineProjects,
    openCardSection,
  ]);

  useEffect(() => {
    if (!projectAssociationSaveBlocked) {
      dismissNoticeKey('association-save-blocked');
      return;
    }
    publishNotice({
      key: 'association-save-blocked',
      testId: 'association-save-blocked',
      tone: 'error',
      title: 'Saving is paused — Studio could not establish a safe place to keep this project.',
      source: 'association-save',
      // No ×: this notice IS the only sign that work is not being kept.
      dismissible: false,
      action: { label: 'Retry', onSelect: () => { void retryAssociationSaveBlock(); } },
    });
  }, [projectAssociationSaveBlocked, retryAssociationSaveBlock]);

  return (
    // Mounted ONCE, unconditionally, above the screen switch: the provider's
    // component identity must never change across renders (remount-reset-guard
    // history — THINKING.md 2026-08-07). Its `deps` object is rebuilt per
    // render, but the provider reads it through a ref, so the context VALUE
    // identity stays stable too.
    <CardActionsProvider
      deps={{
        cardLink,
        cardHost: cardLink.host || cardStatus.host,
        serializeProject,
        projectGeneration: projectLifecycle.generation,
        activeCloudProjects: cloudLibrary.activeProjects,
        browserProjects: cloudLibrary.browserProjects,
        readBrowserProjects: listProjectLibraryRecords,
        readCloudProject: cloudLibrary.readCardProjectCandidate,
        replaceProject,
        projectImportCleanup,
        saveBeforeCardProjectSwitch,
        isProjectSwitchSnapshotCurrent,
        openMatchingCardProject: cloudLibrary.openMatchingCardProject,
        openLibraryProject: cloudLibrary.openProject,
        refreshCloudProjects: cloudLibrary.refreshProjects,
        markProjectInstalled,
        readProjectLifecycle,
        onMatchedProjectLoaded: onMatchedCardProjectLoaded,
        onMatchedProjectVerified: onMatchedCardProjectVerified,
        openInstalledCardControl,
        cardLifecycle,
        saveProjectToCard,
      }}
    >
    <div className="app" onClickCapture={rememberCardSetupOpener}>
      <TopBar
        projectName={projectName || 'Untitled'}
        // Card Home already displays the project name in its status row.
        showProject={!(underlyingView === 'card' && ['setup', 'overview'].includes(underlyingCardRoute?.section))}
        lifecycleLabel={projectHeaderLifecycleLabel}
        onlineStatus={cloudLibrary.activeRemoteProject ? cloudLibrary.syncState : null}
        hasUnsavedChanges={projectHasUnsavedChanges}
        onRenameProject={setProjectName}
        onLoad={onLoad}
        onPreferences={() => openCardSection('preferences')}
      />
      <Rail view={underlyingView} navigate={navigateStudio} openCard={openCardSection} />
      <CardPickup cardLink={cardLink} active={underlyingView !== 'card' && cloudLibrary.session.status !== 'loading'} />

      {wrapRoom(
        <RoomPanes key={currentRoom?.id || underlyingView} views={paneViews} activeView={underlyingView}>
          {(paneView, active) => {
            const PaneScreen = SCREEN_BY_ID[paneView];
            return (
              <ScreenErrorBoundary key={paneView} onBeforeReload={flushProjectAutosave} onRecover={() => navigateStudio('layout')}>
                <Suspense fallback={<div className="screen route-loading"><StudioLoader label="Loading Studio screen…" /></div>}>
                  {PaneScreen ? <>
                    <PaneScreen
                      {...screenProps}
                      active={active}
                      roomTab={active && underlyingView === view ? roomTab : ''}
                      onRoomTabChange={active && underlyingView === view ? onRoomTabChange : undefined}
                    />
                    {active && <ScreenReady />}
                  </> : null}
                </Suspense>
              </ScreenErrorBoundary>
            );
          }}
        </RoomPanes>
      )}

      <FirstInstallCheckSheet cardHost={cardLink.host || cardStatus.host} />
      {cardSetupOpen && (
        <Suspense fallback={<div className="card-setup-backdrop"><div className="card-setup-loading" role="status">Opening the light check…</div></div>}>
          <CardSetupOverlay
            cardHost={cardLink.host || cardStatus.host}
            cardLink={cardLink}
            discoveryHash={view === 'discovery' ? routeHash : cardSetupHashRef.current}
            takeOpener={takeCardSetupOpener}
            go={next => {
              // A discovery completion explicitly leaves this flow. The rail
              // still uses navigateStudio so an idle dock can follow the owner.
              setCardSetupPersistent(false);
              navigateStudio(next);
            }}
            onDismiss={closeCardSetup}
            onDisconnect={disconnectCardSetup}
            onComplete={completeCardSetup}
            onSaveToCard={saveCardSetupToCard}
            onReplacementSettled={clearCardSetupReplacement}
            onMinimizedChange={next => {
              if (next) {
                setCardSetupPersistent(true);
              } else if (view !== 'discovery') {
                // Keep the persistent flag until close/complete/disconnect so
                // this route change cannot transiently unmount the live panel.
                cardSetupReturnHashRef.current = routeStore.read();
                routeStore.replace(cardSetupHashRef.current);
              }
            }}
          />
        </Suspense>
      )}

      <NoticeLayer />

      <StatusBar
        cardSummary={{
          tooOld: cardLifecycle.state === 'update-required',
          // Only the Card screens may open it by themselves: elsewhere (Layout,
          // Patterns) a floating box sits over the working panel's buttons, and
          // the chip's dot says something is waiting.
          onCardScreen: view === 'card' && cardRoute.section !== 'install',
          // While the first-run guide shows, it is the one thing asking: the
          // summary waits behind its chip dot instead of covering Card Home.
          suppressAutoOpen: connectionCenterOpen || cardControlOpen
            || (starterPending === true && !readFirstRunGuideDone()),
          updateDismissed: Number.isSafeInteger(firmwareStatus.releaseBuildNumber)
            && (summaryCardId && updatePromptDismissed.cardId === summaryCardId
              ? updatePromptDismissed.build : readDismissedCardUpdate(summaryCardId)) === firmwareStatus.releaseBuildNumber,
          onStartUpdate: () => {
            requestCardUpdateAutostart(summaryCardId);
            openSetupTask('update-firmware');
          },
          onLater: () => {
            dismissCardUpdate(summaryCardId, firmwareStatus.releaseBuildNumber);
            setUpdatePromptDismissed({ cardId: summaryCardId, build: firmwareStatus.releaseBuildNumber });
          },
          onManageCards: __LIGHTWEAVER_BUILD_TARGET__ !== 'card-local' ? manageCardsFromCardControl : undefined,
        }}
        footerSurface={footerSurface}
        atFirmwareVerification={Boolean(verificationRegion) && view === 'card' && cardRoute.section === 'install'}
        restoringCardConnection={restoringCardConnection}
        ownEditPending={ownEditPending}
        link={cardLink}
        lifecycle={cardLifecycle}
        connectionCenterOpen={connectionCenterOpen}
        cardControlOpen={cardControlOpen}
        onOpenCardControl={openCardControl}
        firmwareStatus={firmwareStatus}
        firmwareRelease={firmwareReleaseIdentity.manifest}
        firmwareReleaseError={firmwareReleaseIdentity.error}
        onOpenFirmwareUpdate={() => {
          // Where the owner was before the update took the screen — the
          // preserving update's continue button reads this back to send them
          // home instead of always to Patterns (cardReturnDestination).
          rememberCardReturnIntent({ hash: window.location.hash, cardId: cardLink.card?.id || cardLink.readiness?.cardId });
          openCardSection('install');
        }}
        offlineUpdateState={offlineUpdateState}
        onActivateOfflineUpdate={() => offlineUpdateController?.activateUpdate?.()}
        testStrip={testStrip}
        onToggleTestStrip={onToggleTestStrip}
        onTestStripLengthChange={onTestStripLengthChange}
        showTestStrip={PREVIEW_SCREENS.has(underlyingView)}
        runningStudioRelease={runningStudioReleaseRef.current}
        freshness={freshness}
        cardSavePending={cardSavePending}
        cardBlackedOut={cardBlackedOut}
        cardHost={cardLink.host || cardStatus.host}
      />
      <CardConnectionCenter
        open={connectionCenterOpen}
        connectIntent={connectPanelIntent}
        link={cardLink}
        lifecycle={cardLifecycle}
        onOpenSetup={() => {
          closeConnectionCenter();
          if (footerJourney.taskId === 'configure-wifi' && hasResumablePreservingUsbUpdate({
            session: readFirmwareUpdateSession(),
            cardId: cardLink.card?.id || cardLink.expectedCard?.id || readPersistedCardIdentity()?.id || '',
            releaseManifest: firmwareReleaseIdentity.state === 'verified' ? firmwareReleaseIdentity.manifest : null,
          })) {
            openCardSection('install');
            return;
          }
          openSetupTask();
        }}
        onClose={closeConnectionCenter}
        onOpenBoardManager={({ profileId, copy = false } = {}) => {
          if (installActiveRef.current) return;
          const cardId = cardLink.card?.id || cardLink.readiness?.cardId;
          setBoardSetupEntry({
            initialProfileId: profileId,
            copyOnEntry: copy,
            expectedCardId: cardId,
          });
          closeConnectionCenter();
          openCardSection('boards');
        }}
        onSetUpLights={() => {
          if (installActiveRef.current) return;
          closeConnectionCenter();
          if (cardLink.cardBlank) {
            routeStore.push('#screen=discovery&installer=1');
            return;
          }
          flushProjectAutosave();
          routeStore.push('#screen=layout&mode=draw&installer=1');
        }}
        onConnectCard={onConnectCard}
        onLaunchBridge={onLaunchBridge}
        bridgeResult={bridgeResult}
        onClearBridgeResult={clearBridgeResult}
        recoverLights={typeof window.__LW_RECOVER_LIGHTS_FOR_TEST__ === 'function' ? window.__LW_RECOVER_LIGHTS_FOR_TEST__ : undefined}
        firmwareStatus={firmwareStatus}
        firmwareRelease={firmwareReleaseIdentity.state === 'verified' ? firmwareReleaseIdentity.manifest : null}
        onOpenFirmwareUpdate={() => {
          rememberCardReturnIntent({ hash: window.location.hash, cardId: cardLink.card?.id || cardLink.readiness?.cardId });
          closeConnectionCenter();
          openCardSection('install');
        }}
        setupEvidence={{
          host: cardLink.host || cardStatus.host,
          mode: cardStatus.status?.setupMode || cardStatus.status?.mode,
          setupNetwork: cardStatus.status?.setupNetwork,
        }}
      />
      <CardControlDrawer
        open={cardControlOpen}
        link={cardLink}
        lifecycle={cardLifecycle}
        host={cardLink.host || cardStatus.host}
        onClose={closeCardControl}
        onAdvanced={openAdvancedPattern}
        onReconnect={reconnectFromCardControl}
        onManageCards={__LIGHTWEAVER_BUILD_TARGET__ !== 'card-local' ? manageCardsFromCardControl : undefined}
      />
      <ProjectsPanel
        open={projectsPanelOpen}
        view={projectsView}
        onChangeView={setProjectsView}
        onClose={() => { setProjectsPanelOpen(false); setGoogleOutcome(null); }}
        onImport={onImport}
        onExport={onDownload}
        onNew={onNew}
        onSave={() => onSave('choose')}
        openingFile={projectFileOpening}
        googleOutcome={googleOutcome}
        onOpenBrowserProject={openBrowserProject}
        onOpenOnlineProject={result => {
          setProjectsPanelOpen(false);
          setGoogleOutcome(null);
          if (result.project?.missingRecordingNotice) {
            showWorkspaceEvent(result.project.missingRecordingNotice, { kind: 'info', persistent: true });
          }
        }}
        onOpenFailure={result => showWorkspaceEvent(
          result?.error?.message || (result?.reason === 'stale-session'
            ? 'Your session changed. Sign in again from Projects.'
            : 'The project could not be opened.'),
          { kind: 'error', persistent: true, review: true },
        )}
        onLibraryMutated={refreshBrowserAssociationSnapshot}
      />
      {saveDialogMode && !projectAssociationSaveBlocked
        && (saveDialogMode !== 'google-return' || googleSaveProjectId === latestProjectSaveStateRef.current.project.id) && (
        <ProjectSaveDialog
          projectName={projectName}
          projectId={latestProjectSaveStateRef.current.project.id}
          googleOutcome={saveDialogMode === 'google-return' ? googleOutcome : null}
          skipDestination={saveDialogMode === 'online'}
          onSaveBrowser={() => { setSaveDialogMode(null); void onSave('browser'); }}
          onSaveOnline={() => { setSaveDialogMode(null); void onSave('online'); }}
          onClose={result => {
            setSaveDialogMode(null);
            if (result?.saved) showWorkspaceEvent('Saved online');
          }}
        />
      )}
      <ShareLanding onOpened={() => showWorkspaceEvent('Your copy is ready')} />
      <input ref={fileInputRef} data-testid="project-file-input" type="file" accept={PROJECT_IMPORT_ACCEPT} style={{ display: 'none' }} onChange={onFile} />
    </div>
    </CardActionsProvider>
  );
}

function App({ projectRepository = null, initialProjectEnvelope = null, offlineUpdateController = null }) {
  return (
    <ProjectProvider repository={projectRepository} initialProjectEnvelope={initialProjectEnvelope}>
      <CloudLibraryProvider>
        <Shell offlineUpdateController={offlineUpdateController} />
      </CloudLibraryProvider>
    </ProjectProvider>
  );
}

export default App;
