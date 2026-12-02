import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { IconChevron, IconLayout } from '../components/card/CardIcons.jsx';
import { formatGpio } from '../lib/cardPinout.js';
import { CardLoadingStatus } from '../components/card/CardLoadingStatus.jsx';
import { CardInstallAction } from '../components/card/CardInstallAction.jsx';
import { FirstSaveOrFind } from '../components/card/FirstSaveOrFind.jsx';
import './lw-setup.css';
import {
  CONNECTED_CARD_LINK_STATES,
  SETUP_SKIP_STORAGE_KEY,
  setupOffersTypedLedCount,
  setupTypedLedCountPin,
  missingPhases,
  SETUP_CHAIN_IDS,
} from '../lib/setupJourney.js';
import { publishCardJourneyEvidence } from '../lib/cardJourneyEvidence.js';
import { cardReturnDestination, clearCardReturnIntent } from '../lib/cardReturnIntent.js';
import { useSetupJourney } from '../hooks/useSetupJourney.js';
import { ladderOwnsPrimary as deriveLadderOwnsPrimary } from '../lib/setupJourneyInputs.js';
import { CARD_COMMISSIONING_CHANGED_EVENT, inspectCardCommissioning } from '../lib/cardCommissioningFlow.js';
import { hasResumableCommissioning, hasResumablePreservingUsbUpdate, openCardFlow } from '../lib/cardFlowEntry.js';
import { readFirmwareUpdateSession } from '../lib/cardFirmwareUpdater.js';
import { openLocalCardPage } from '../lib/cardBridge.js';
import { readCardFirmwareInfoEnvelope, readCardProjectEvidence, readCardStatusEnvelope } from '../lib/cardPushClient.js';
import { applyLedCountOnCard, cardStatusWithPixelCount } from '../lib/applyLedCountToCard.js';
import { recoverCardLights } from '../lib/cardLiveControl.js';
import { cardConnectionOptionsFor, readStoredCardHost } from '../lib/cardConnection.js';
import { getCardLinkState, isCardLinkConnected, noteCardRestartPlanned, noteCardRestartSettled } from '../lib/cardLink.js';
import { waitForCardRestart } from '../lib/cardDeployment.js';
import { resolveCardProject, describeResolvedCardProject } from '../lib/cardProjectResolver.js';
import { studioFingerprintForCard, studioFingerprintsForCard } from '../lib/cardCapabilityEvidence.js';
import { isBenchProjectEvidence } from '../lib/benchConfig.js';
import { readCardCommissioningVerification } from '../lib/cardInstallGate.js';
import { isUncountedHeadroomCount, projectSkeletonFromCardStatus } from '../lib/discoveryCommit.js';
import { readCardPatternsFromCard, readCardZonesFromCard } from '../lib/cardLiveControl.js';
import { deriveCardSessionView } from '../lib/cardSessionView.js';
import { deriveCardLifecycle } from '../lib/cardLifecycle.js';
import { readyBannerFirmwareCopy } from '../lib/readyBannerFirmwareCopy.js';
import { useProject } from '../state/ProjectContext.jsx';
import { requestLedTotal } from '../lib/ledCountHandoff.js';
import { currentInstallation, lifecycleLabel, structurallyInstalledRecord } from '../lib/projectLifecycle.js';
import { projectFromCardParts, recoveredProjectFromCardParts } from '../lib/cardPickup.js';
import { guardedResolutionRun, LOOKS_UNREADABLE_MESSAGE, resolvedMatchKey } from '../lib/cardProjectAdoption.js';
import { importProjectFromPickedFile } from '../lib/projectTransfer.js';
import { PROJECT_IMPORT_ACCEPT } from '../lib/projectFiles.js';
import { findAndConnectCard } from '../lib/cardFind.js';
import { readPersistedCardIdentity } from '../lib/cardIdentity.js';
import { CardProjectLinkRow } from './CardProjectLinkRow.jsx';
import { CardHealthLine, useCardHealthFacts } from '../components/card/CardHealthLine.jsx';
import { getCardWiringStatus } from '../lib/cardWiringSafety.js';
import { STUDIO_HARDWARE_OPERATION_EVENT } from '../lib/studioHardwareOperation.js';
import { useCardActions } from './CardActionsProvider.jsx';

// The reconstruction itself moved to lib/cardProjectAdoption.js (the
// 'reconstruct' strategy); tests/setup-card-reconstruction.spec.ts imports it
// from this screen, so the export stays.
export { reconstructInstalledCardState } from '../lib/cardProjectAdoption.js';

function exactCardName(cardLink, cardHost) {
  return cardLink?.card?.name
    || cardLink?.card?.id
    || cardLink?.readiness?.cardId
    || cardLink?.host
    || cardHost
    || 'No exact card yet';
}

function installRelationship(resolution, installedProjectId = '', installationMatch = false, openProjectId = '', provisionalSetup = false, exactProject = false) {
  // A temporary light-finding setup is not an installation, whatever project
  // id it was written under. Reporting "Installed project matches" for one
  // contradicted the banner beside it.
  if (provisionalSetup || resolution.kind === 'bench') return 'Temporary setup — not installed';
  // "Installed project matches" is a claim about a VERIFIED installation, so it
  // needs the same evidence the footer uses (id + fingerprint + revision), not
  // just agreeing ids. Claiming it on ids alone put "Installed project matches"
  // in this row while the footer said "Needs attention" about the same card.
  // The honest answer for ids-only is the one two lines down: same project,
  // save to card to verify.
  if (installationMatch || (resolution.kind === 'matches-current' && exactProject)) return 'Installed project matches';
  if (resolution.kind === 'saved-match') return 'Matching saved project found';
  // The card told us what it holds. Reporting "Project not installed" over the
  // top of that is simply false, and it was the line that made a healthy,
  // correctly installed card look broken.
  const installed = String(installedProjectId || '').trim();
  // Same id but no verified binding: calling that "differs from open project"
  // is false and reads as a failure. Name what is actually missing.
  // Both of these used to be errands ("save to card to verify") or raw slugs
  // ("gallery-piece-2 — differs from open project"). This field answers ONE
  // question — is what the card holds the thing open here? — and the errand
  // that follows from the answer is the ladder's active task, which renders
  // the button that performs it. An owner does not know their project by its
  // internal id, so the id is never the answer either.
  if (installed && installed === String(openProjectId || '').trim()) {
    return 'Same project, not yet verified';
  }
  if (installed) return 'A different project';
  return 'Project not installed';
}

// Why a card operation cannot proceed, in the owner's terms. The generic
// "Recover card operation" button reopened the connection center, which routed
// straight back to Setup; naming the actual blocker is the part that lets the
// owner do something about it.
const RECOVERY_EXPLANATIONS = Object.freeze({
  'operation-uncertain': 'The last card operation never reported a result, so Studio cannot say whether it landed. Read this card again before sending anything else.',
  'wrong-card': 'A different card answered at this address. Connect the exact card this project belongs to.',
  'target-mismatch': 'This card is running a different firmware build than the one the update was prepared against. Update the firmware, then retry.',
  'project-changed': 'The open project changed after the update was prepared, so the prepared candidate no longer matches it. Prepare it again.',
  'popup-blocked': 'The browser blocked the card window, so Studio never saw the result. Allow pop-ups for Studio, then read this card again.',
  'firmware-too-old': 'This card firmware predates the installed-project contract Studio needs. Update the firmware first.',
  'identity-missing': 'This card answered without a complete identity, so Studio cannot bind commands to it. Read it again, and update its firmware if this repeats.',
  'rolled-back': 'The last firmware update rolled back, so the card is on its previous build. Nothing was lost — read the card again to confirm what it is running.',
});

export function recoveryExplanation(reason) {
  return RECOVERY_EXPLANATIONS[String(reason || '').trim()]
    || 'Studio could not confirm the result of the last card operation. Read this card again before sending anything else.';
}

function discoveryEvidence(project) {
  const outputs = (Array.isArray(project?.portRoles) ? project.portRoles : [])
    .filter(output => output?.role === 'strip' && Number(output.pixelCount) > 0);
  const color = project?.devices?.standaloneController?.led;
  return {
    outputs,
    colorOrder: readCardCommissioningVerification({ standaloneController: project?.devices?.standaloneController }).colorConfirmed ? color?.colorOrder : '',
    count: outputs.reduce((sum, output) => sum + Number(output.pixelCount || 0), 0),
  };
}

export function SetupScreen({
  connected,
  cardHost,
  onOpenConnectionCenter,
  onVerifyFirmware,
  pairingInDialog = false,
  onOpenInstallerConnection = onOpenConnectionCenter,
  cardLink,
  cardLifecycle,
  currentProject = {},
  activeCloudProjects = [],
  browserProjects = [],
  readBrowserProjects,
  replaceProject,
  saveBeforeCardProjectSwitch,
  isProjectSwitchSnapshotCurrent,
  onMatchedProjectLoaded,
  firmwareStatus = null,
  healthFirmwareStatus = null,
  firmwareReleaseManifest = null,
  onRenameProject = null,
  installDoor = null,
  // Card Home's Lights row edits the count in place through the same write
  // as the typed-count form below; SetupScreen hands the editor up.
  onCountEditor = null,
  onLoadOfferChange,
  installAction = null,
  startOwnsPrimary = false,
  startActions = null,
  // The header's connection chip slot (lw-card.jsx). Null until it mounts.
  chipHost = null,
}) {
  const {
    setProjectId, setPortRoles, setStandaloneController, replaceLayoutGeometry,
    markProjectInstalled, readProjectLifecycle, isProjectLifecycleMarkerCurrent, projectLifecycle,
  } = useProject();
  const cardActions = useCardActions();
  const healthFacts = useCardHealthFacts(healthFirmwareStatus);
  const [commissioningFlow, setCommissioningFlow] = useState(() => inspectCardCommissioning().flow);
  const [cardState, setCardState] = useState({ evidence: null, status: null, wiringStatus: null, read: false });
  const reconstructionContextRef = useRef(null);
  reconstructionContextRef.current = { cardLink, cardHost, currentProject, projectLifecycle };
  const reconstructionRunTokenRef = useRef(0);
  useEffect(() => () => { reconstructionRunTokenRef.current += 1; }, []);
  const [resolution, setResolution] = useState({ kind: 'unknown' });
  const [recheckTick, setRecheckTick] = useState(0);
  const [adoptionError, setAdoptionError] = useState('');
  const [draftSave, setDraftSave] = useState({ pending: false, message: '' });
  // F27: a quiet SIBLING of adoptionError, for the automatic "adopt by
  // default" attempt below (line ~662) — that attempt must never raise an
  // alert (the owner did nothing), but a failure there was previously
  // discarded entirely: reportAdoptionFailure returned early on
  // !ownerAskedToAdoptRef.current with nothing recorded. role="status", not
  // role="alert" — a status line, not a warning.
  const [adoptionNotice, setAdoptionNotice] = useState('');
  const [pairState, setPairState] = useState({ busy: false, message: '' });
  const findRun = useRef(null);
  useEffect(() => () => findRun.current?.abort(), []);
  const [wifiPageError, setWifiPageError] = useState('');
  const [ledCountDraft, setLedCountDraft] = useState('');
  // Rename the project right in the status row: click the name, type, Enter
  // or blur commits through the same path as the top bar (setProjectName),
  // Escape cancels. The blur after Enter/Escape must not double-commit.
  const [nameDraft, setNameDraft] = useState(null);
  const [reviewLights, setReviewLights] = useState(false);
  const lightsPhaseRef = useRef(null);
  const lightsReviewRef = useRef(null);
  useEffect(() => {
    if (reviewLights) lightsReviewRef.current?.focus();
  }, [reviewLights]);
  const nameSettledRef = useRef(false);
  const projectDisplayName = currentProject?.name || currentProject?.id || 'Untitled project';
  const startRename = () => { nameSettledRef.current = false; setNameDraft(projectDisplayName); };
  const commitRename = () => {
    if (nameSettledRef.current) return;
    nameSettledRef.current = true;
    const next = (nameDraft || '').trim();
    setNameDraft(null);
    if (next && next !== projectDisplayName) onRenameProject?.(next);
  };
  const cancelRename = () => { nameSettledRef.current = true; setNameDraft(null); };
  const [ledCountState, setLedCountState] = useState({ busy: false, message: '' });
  const importRef = useRef(null);
  const resolveInputsRef = useRef({ currentProject, activeCloudProjects, browserProjects });
  const previousPhaseRef = useRef('');
  resolveInputsRef.current = { currentProject, activeCloudProjects, browserProjects };

  const exactTransport = CONNECTED_CARD_LINK_STATES.includes(cardLink?.state);
  const verifiedSetupAp = exactTransport && cardLink?.host === '192.168.4.1'
    && Boolean(cardLink?.card?.id) && cardLink?.readiness?.cardId === cardLink.card.id;
  const cardReachable = exactTransport || connected
    || (cardLink?.state === 'revalidating' && Boolean(cardLink?.card?.id || cardLink?.readiness?.cardId));

  useEffect(() => {
    const sync = () => setCommissioningFlow(inspectCardCommissioning().flow);
    window.addEventListener('storage', sync);
    window.addEventListener(CARD_COMMISSIONING_CHANGED_EVENT, sync);
    return () => {
      window.removeEventListener('storage', sync);
      window.removeEventListener(CARD_COMMISSIONING_CHANGED_EVENT, sync);
    };
  }, []);

  useEffect(() => {
    const rereadAfterWiringChange = event => {
      if (event.detail?.active !== false) return;
      setRecheckTick(tick => tick + 1);
    };
    window.addEventListener(STUDIO_HARDWARE_OPERATION_EVENT, rereadAfterWiringChange);
    return () => window.removeEventListener(STUDIO_HARDWARE_OPERATION_EVENT, rereadAfterWiringChange);
  }, []);

  // Read-back adoption is an installation fact, and until now nothing recorded
  // it: `startFromCard` / `loadResolvedProject` adopted the card's geometry and
  // id, but `replaceProject` resets the lifecycle to revision 0 with no
  // installation, so the freshly adopted project immediately read as a mismatch
  // against the very card it came from. Binding it here is still
  // evidence-based — `markInstalled` only marks it verified when the card
  // supplied a real card id, a non-negative project revision, and a well-formed
  // fingerprint, so a card that reports nothing binds nothing.
  const recordCardInstallation = (status = null, marker = null, adopted = null) => {
    const readiness = cardLink?.readiness || {};
    const lifecycle = marker || readProjectLifecycle?.();
    if (!lifecycle || !markProjectInstalled) return;
    const generation = marker ? marker.generation : lifecycle.generation;
    const revision = marker ? marker.revision : lifecycle.editedRevision;
    markProjectInstalled({
      generation,
      revision,
      cardId: status?.cardId || cardLink?.card?.id || readiness.cardId || '',
      projectRevision: Number(status?.projectRevision ?? readiness.projectRevision),
      projectFingerprint: status?.projectFingerprint || readiness.projectFingerprint || '',
      // The structure this binding was made against. A project reconstructed
      // from a card hashes to something the card never held, so this is what
      // later distinguishes "still the adopted structure" from "rewired since".
      studioFingerprint: adopted ? studioFingerprintForCard(adopted, cardLink, status?.projectFingerprint || readiness.projectFingerprint) : '',
      verified: true,
    });
  };

  const applyCardParts = async (parts, status = null) => {
    const nextOutputs = Array.isArray(parts?.outputs) ? parts.outputs : null;
    if (replaceProject && Array.isArray(parts?.strips) && parts.strips.length) {
      const replacement = await replaceProject(projectFromCardParts(currentProject, parts, status), { confirmDiscard: () => true });
      // An installation record must never outlive the replacement that earned
      // it. Recording unconditionally marked the card's project as installed
      // against a project that was never adopted — a lie that then failed
      // every downstream identity check for reasons the owner could not see.
      if (!replacement?.ok) return { ok: false, reason: replacement?.reason || 'replace-failed' };
      recordCardInstallation(status, replacement.marker, replacement.project);
      return { ok: true };
    }
    if (status?.projectId) setProjectId(status.projectId);
    if (Array.isArray(parts?.portRoles)) setPortRoles(parts.portRoles);
    if (Array.isArray(parts?.strips) && parts.strips.length) {
      replaceLayoutGeometry(parts.strips, { patchBoard: parts.patchBoard, wiring: parts.wiring });
    }
    if (nextOutputs || parts?.colorOrder) {
      setStandaloneController(previous => ({
        ...previous,
        ...(nextOutputs ? { outputs: nextOutputs } : {}),
        led: {
          ...(previous?.led || {}),
          ...(parts.colorOrder ? { colorOrder: parts.colorOrder } : {}),
          ...(nextOutputs ? {
            outputs: nextOutputs,
            pixels: nextOutputs.reduce((sum, output) => sum + Number(output.pixels || 0), 0),
          } : {}),
        },
      }));
    }
    return { ok: true };
  };

  useEffect(() => {
    if (!cardReachable) {
      setCardState({ evidence: null, status: null, wiringStatus: null, read: false });
      setResolution({ kind: 'unknown' });
      return undefined;
    }
    let cancelled = false;
    (async () => {
      const readHost = cardLink?.host || cardHost || '';
      const readTransport = cardLink?.transport;
      const [projectResult, statusResult, wiringResult] = await Promise.allSettled([
        readCardProjectEvidence({ host: readHost, transport: readTransport }),
        readCardStatusEnvelope({ host: readHost, transport: readTransport }),
        getCardWiringStatus({ host: readHost, transport: readTransport }),
      ]);
      if (cancelled) return;
      const evidence = projectResult.status === 'fulfilled' ? projectResult.value : null;
      const status = statusResult.status === 'fulfilled' ? statusResult.value : null;
      const wiringStatus = wiringResult.status === 'fulfilled' ? wiringResult.value : null;
      setCardState({ evidence, status, wiringStatus, read: true });
      // Readback describes the card; only explicit adoption may replace draft wiring.
      if (!evidence) {
        setResolution({ kind: 'none' });
        return;
      }
      if (isBenchProjectEvidence({ ...evidence, ...(typeof status?.provisionalSetup === 'boolean' ? { provisionalSetup: status.provisionalSetup } : {}) })) {
        setResolution({ kind: 'bench' });
        return;
      }
      const inputs = resolveInputsRef.current;
      const resolved = resolveCardProject({
        evidence,
        currentProject: inputs.currentProject,
        productionJobs: [],
        cloudProjects: Array.isArray(inputs.activeCloudProjects) ? inputs.activeCloudProjects : [],
        browserProjects: Array.isArray(inputs.browserProjects) ? inputs.browserProjects : [],
      });
      if (resolved.status === 'match') {
        setResolution(resolved.source === 'current'
          ? { kind: 'matches-current', resolved }
          : { kind: 'saved-match', resolved });
      } else {
        setResolution({ kind: 'none' });
      }
    })();
    return () => { cancelled = true; };
  }, [cardReachable, cardLink?.host, cardLink?.state, cardLink?.transport, cardHost, currentProject?.id, currentProject?.projectRevision, recheckTick]);

  // A project adopted from a card can never match it by fingerprint: the card
  // hashed the bytes it was installed with, and a reconstruction from
  // `/api/status` cannot reproduce them. So the resolver alone reported a
  // freshly adopted card as "differs from open project" forever, which is what
  // kept Setup nagging about a card it had just adopted. The installation
  // record settles it instead — and only on an exact agreement with what this
  // card reports right now: same card, same installed project id as the open
  // project, same project revision, same fingerprint it was recorded with.
  const installationMatch = useMemo(() => {
    const studioFingerprints = studioFingerprintsForCard(currentProject, cardLink);
    const installation = structurallyInstalledRecord(projectLifecycle, studioFingerprints)
      || currentInstallation(projectLifecycle);
    if (installation?.verified !== true) return false;
    const readiness = cardLink?.readiness || {};
    const status = cardState.status || {};
    const identity = value => String(value || '').trim().toLowerCase();
    const cardId = identity(status.cardId || cardLink?.card?.id || readiness.cardId);
    if (!cardId || cardId !== identity(installation.cardId)) return false;
    const fingerprint = identity(status.projectFingerprint || readiness.projectFingerprint);
    if (/^[a-f0-9]{16,64}$/.test(fingerprint)) {
      if (fingerprint !== identity(installation.projectFingerprint)) return false;
    } else if (fingerprint
      || identity(installation.projectFingerprint)
      || !identity(installation.studioFingerprint)
      || !studioFingerprints.some(value => identity(value) === identity(installation.studioFingerprint))) {
      // A card flashed before fingerprint reporting answers with an empty
      // fingerprint for a project it genuinely holds. The record adopted off
      // that exact card carries the structural stand-in instead, and only an
      // exact structural agreement lets it speak for the empty value.
      return false;
    }
    const projectRevision = Number(status.projectRevision ?? readiness.projectRevision);
    if (!Number.isSafeInteger(projectRevision) || projectRevision !== Number(installation.projectRevision)) return false;
    const installedProjectId = String(status.projectId || readiness.projectId || '').trim();
    return Boolean(installedProjectId) && installedProjectId === String(currentProject?.id || '').trim();
  }, [cardLink?.card, cardLink?.readiness, cardState.status, currentProject, projectLifecycle]);
  // ONE authority for "is the card holding this exact project?".
  //
  // `resolution.kind === 'matches-current'` compares project IDs. The card
  // lifecycle compares id AND fingerprint AND revision — and it is the one the
  // footer renders. With only the ids agreeing, the two disagreed out loud: the
  // identity row said "Installed project matches", the ladder said SETUP
  // COMPLETE and offered Open Patterns, while the footer said "Needs attention"
  // about the same healthy card, permanently. A weaker match cannot outrank the
  // stronger one; a recorded installation (installationMatch) still can, since
  // that IS the verified evidence.
  const matchesOpenProject = installationMatch
    || (resolution.kind === 'matches-current' && cardLifecycle?.exactProject === true);
  // The saved-match banner below offers its Load only while the shared
  // adoption machine can actually run it — cardActions comes from
  // CardActionsProvider, mounted at the Shell. Report the offer up so Card
  // Home's Matching-card-project panel suppresses the duplicate — one
  // project, one Load button (both run the identical guarded machine).
  // Without the provider (CardScreen rendered standalone — the documented
  // project-switch harness contract in tests/card-workspace.spec.ts and the
  // CardActionsProvider header), the banner stands down instead: it must
  // never offer a Load that cannot run, and the panel — which binds the
  // machine from its own injected props — keeps the one working offer.
  const savedMatchLoadOffer = resolution.kind === 'saved-match' && !installationMatch
    && Boolean(cardActions?.adoptCardProject);

  // Whether the card is still holding the TEMPORARY light-finding setup is a
  // fact the card reports about itself. It used to be ASSERTED per branch —
  // hardcoded false whenever the installed project id matched the open one —
  // and since the discovery setup is written under the open project's own id,
  // that branch always won. The result was SETUP COMPLETE with four ticks
  // printed directly beneath this same screen's "discovery evidence, not a
  // finished installation" banner. Read it, do not assume it.
  const provisionalSetup = cardState.status?.provisionalSetup === true
    || cardLink?.readiness?.provisionalSetup === true
    || resolution.kind === 'bench';

  // This screen reads the card more deeply than anyone else — it needs the
  // project evidence for adoption as well as the status and the wiring safety
  // state — so it PUBLISHES what it read into the shared evidence store. That
  // is what lets the Patterns/Playlist chip and the shell's task router reach
  // the same verdict without reading the card a second time.
  //
  // The mapping from this evidence to the journey's `resolution` used to live
  // here as a local ternary, which is precisely why only this screen could see
  // the full picture: mid light-test it asked the owner to confirm the strip
  // while the chip, blind to the wiring status, called the setup finished.
  // lib/setupJourneyInputs.js owns that mapping now, for everybody.
  useEffect(() => {
    if (!cardState.read) return;
    if (!(cardLink?.card?.id || cardLink?.readiness?.cardId)) return;
    publishCardJourneyEvidence({
      cardLink,
      projectId: currentProject?.id || '',
      status: cardState.status,
      wiringStatus: cardState.wiringStatus,
      evidence: cardState.evidence,
      resolutionKind: resolution.kind,
      matchesOpenProject,
    });
  }, [cardLink, cardState, currentProject?.id, matchesOpenProject, resolution.kind]);

  // `refresh: false` — the effect above already read this card. Letting the
  // hook read it too would put two conversations on one microcontroller every
  // time Card Home mounts.
  const journey = useSetupJourney({
    cardLink,
    cardLifecycle,
    project: currentProject,
    commissioningFlow,
    rememberedHost: readStoredCardHost() || cardHost,
    refresh: false,
  });
  const wiringTestActive = journey.taskId === 'confirm-visible-lights';

  useEffect(() => {
    if (!onLoadOfferChange) return undefined;
    onLoadOfferChange(savedMatchLoadOffer);
    return () => onLoadOfferChange(false);
  }, [onLoadOfferChange, savedMatchLoadOffer]);

  // ONE primary action per page. While the ladder's active task is offering
  // the next step, everything below it on Card Home renders its controls as
  // secondary. Card Home used to show three buttons styled as the primary
  // action at once — the ladder's, the install action's, and the matching
  // project panel's — so the owner had to work out which one the screen meant.
  // The single exception is the install-project task with no resumable
  // commissioning: it deliberately renders no button because the install
  // action below IS its button, so the floor passes down.
  //
  // Derived by `lib/setupJourneyInputs.js` now, from this same journey and
  // commissioning flow, so Card Home can compute the identical answer itself
  // instead of learning it a render late through a prop callback (blueprint
  // H3 — the now-removed `onPrimaryActionChange`).
  const ladderOwnsPrimary = deriveLadderOwnsPrimary(journey, commissioningFlow);

  // Record completion so older notes of this key stay truthful. The shell
  // no longer routes on it — a bare URL always opens Card Home.
  const setupSkipWrittenRef = useRef(false);
  useEffect(() => {
    if (!journey.setupComplete || setupSkipWrittenRef.current) return;
    setupSkipWrittenRef.current = true;
    try {
      window.localStorage.setItem(SETUP_SKIP_STORAGE_KEY, '1');
    } catch {
      // Without storage there is nothing to record.
    }
  }, [journey.setupComplete]);

  useEffect(() => {
    const previous = previousPhaseRef.current;
    previousPhaseRef.current = journey.currentPhaseId || '';
    if (!previous || !journey.currentPhaseId || previous === journey.currentPhaseId) return undefined;
    const frame = requestAnimationFrame(() => {
      document.querySelector(`[data-testid="setup-phase-${journey.currentPhaseId}"]`)?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [journey.currentPhaseId]);

  const go = hash => { window.location.hash = hash; };
  const installIntentOpen = new URLSearchParams(window.location.hash.slice(1)).get('next') === 'patterns';
  // Where a finished setup sends the owner. `journey.resumeDestination` has
  // existed since the journey was written and nothing ever read it — this
  // button hard-coded Patterns — so an owner who was mid-playlist, followed the
  // chip into Setup and finished it was handed a screen they had not asked for.
  // Now: where they actually were, else the journey's own destination, else
  // Patterns. Pressed, never automatic, and the label says where it goes.
  const returnDestination = cardReturnDestination({
    cardId: cardLink?.card?.id || cardLink?.readiness?.cardId || '',
    resumeDestination: journey.resumeDestination,
  });
  const openPatterns = () => {
    if (!journey.setupComplete) {
      go('#screen=card&section=setup&task=install-project&next=patterns');
      return;
    }
    clearCardReturnIntent();
    go(returnDestination.hash);
  };

  const ADOPTION_FAILURES = Object.freeze({
    cancelled: 'Studio kept the open project, so nothing was adopted from the card.',
    invalid: 'The card described a project Studio could not read. Read this card again.',
    'no-geometry': 'This card did not report any light outputs, so there is no wiring to start from. Read this card again.',
    'looks-unreadable': LOOKS_UNREADABLE_MESSAGE,
  });
  // Adoption now runs BY ITSELF when nothing can be lost, and an automatic
  // attempt that fails must not raise an alert: the owner did nothing, so an
  // alert is Studio talking to itself, and it lands on the first screen he
  // sees. A silent fall-back to the explicit buttons is the honest outcome —
  // they say what to do, and pressing one reports its failure in full.
  const ownerAskedToAdoptRef = useRef(false);
  // F27: `void run()` had no `.catch` — a rejected or synchronously thrown
  // `run` (loadResolvedProject / startFromCard) vanished with zero network
  // calls and zero status text, and the owner's click looked dead. Wrapping in
  // an async IIFE turns either failure mode into a rejection this can catch,
  // whatever `run` does internally.
  const byOwner = run => () => {
    ownerAskedToAdoptRef.current = true;
    (async () => { await run(); })().catch(error => reportAdoptionFailure('', error));
  };
  const reportAdoptionFailure = (reason, error = null, detail = null) => {
    if (error) console.warn('Lightweaver card project adoption failed', error);
    const message = detail || ADOPTION_FAILURES[String(reason || '')]
      || 'Could not read the card’s project. Check the connection, then try again.';
    // Owner-pressed failures are an alert (setAdoptionError, role="alert").
    // The automatic adopt-by-default attempt below must never raise an alert
    // — the owner did nothing — but it must not be invisible either: it used
    // to return here with nothing recorded. adoptionNotice is the quiet
    // sibling (role="status"), same as ledCountState.message above it.
    if (ownerAskedToAdoptRef.current) setAdoptionError(message);
    else setAdoptionNotice(message);
  };

  const applyRecoveredCardParts = async (parts, status, { canApply }) => {
    if (!replaceProject || !status?.projectId) return { ok: false, reason: 'invalid' };
    const replacement = await replaceProject(recoveredProjectFromCardParts(parts, status), {
      confirmDiscard: () => true,
      canApply,
    });
    if (!replacement?.ok) return { ok: false, reason: replacement?.reason || 'replace-failed' };
    const association = await onMatchedProjectLoaded?.({ source: 'unassociated', expectedMarker: replacement.marker });
    if (association && !association.ok) return {
      ok: false,
      reason: association.reason,
      message: 'The card copy opened, but Studio could not establish a safe save destination. Your previous project was kept.',
    };
    recordCardInstallation(status, replacement.marker, replacement.project);
    return { ok: true };
  };

  const startFromCard = async () => {
    setAdoptionError('');
    setAdoptionNotice('');
    const runToken = ++reconstructionRunTokenRef.current;
    const lifecycleAtStart = readProjectLifecycle?.() || projectLifecycle;
    const projectMarker = {
      generation: lifecycleAtStart?.generation,
      revision: lifecycleAtStart?.editedRevision,
    };
    // The reconstruction orchestration is the shared 'reconstruct' strategy in
    // lib/cardProjectAdoption.js; this screen keeps ownership of applying the
    // parts and of the failure copy.
    // Adoption used to fail in silence: a rejected replacement and a thrown one
    // looked exactly like a successful one from this screen, so the owner
    // pressed the button, watched nothing change, and had nothing to act on.
    const result = await guardedResolutionRun({
      context: {
        ready: exactTransport,
        cardLink,
        cardHost,
        currentProject,
        projectGeneration: lifecycleAtStart?.generation,
      },
      getLatestContext: () => {
        const latest = reconstructionContextRef.current || {};
        const lifecycle = readProjectLifecycle?.() || latest.projectLifecycle || {};
        return {
          ready: CONNECTED_CARD_LINK_STATES.includes(latest.cardLink?.state),
          cardLink: latest.cardLink,
          cardHost: latest.cardHost,
          currentProject: latest.currentProject,
          projectGeneration: lifecycle.generation,
        };
      },
      getSharedCardLink: getCardLinkState,
      isCardLinkConnected,
      io: { readCardStatusEnvelope, readCardPatternsFromCard, readCardZonesFromCard, readCardFirmwareInfoEnvelope },
      actions: {
        applyCardParts: applyRecoveredCardParts,
        saveBeforeCardProjectSwitch,
        isProjectSwitchSnapshotCurrent,
      },
    }, {
      strategy: 'reconstruct',
      preserveCurrentProject: !untouchedStarter,
      isCurrent: () => reconstructionRunTokenRef.current === runToken,
      projectMarker,
      isProjectLifecycleMarkerCurrent,
      initialStatus: cardState.status,
      allowDirectRetry: typeof window !== 'undefined' && window.location.protocol === 'http:',
      onStatus: status => setCardState(previous => ({ ...previous, status, read: true })),
    });
    if (reconstructionRunTokenRef.current !== runToken) return;
    if (!result.ok) reportAdoptionFailure(result.reason, result.error || null, result.message);
  };

  const setupAdoptionFlightRef = useRef({
    inFlight: { current: false },
    pendingProbe: { current: null },
    probeSignature: { current: '' },
  });
  const loadResolvedProject = async (match = resolution.resolved) => {
    if (!match?.project) return;
    setAdoptionError('');
    setAdoptionNotice('');
    if (!cardActions?.adoptCardProject) {
      reportAdoptionFailure('');
      return;
    }
    // Deliberate behavior change (card-interaction consolidation, phase 2):
    // Setup's load now runs the SAME guarded machine as the card overview, so
    // it gains the project-switch save barrier and the exact-card drift guards
    // it previously lacked. The current project is saved before the resolved
    // match replaces it, and the machine's verification callback records the
    // installation — this screen keeps only its error surface, and stays on
    // Setup with the installed project controls.
    await cardActions.adoptCardProject({
      strategy: 'resolved',
      selectionKey: resolvedMatchKey(match),
      flight: setupAdoptionFlightRef.current,
      report: state => {
        // F27: this fires for the automatic "adopt by default" call at line
        // ~682 too (ownerAskedToAdoptRef.current false there), and it used to
        // discard that failure entirely. Same split as reportAdoptionFailure:
        // owner-pressed is an alert, automatic is the quiet notice — never
        // nothing.
        if (state.status !== 'error') return;
        if (ownerAskedToAdoptRef.current) setAdoptionError(state.message);
        else setAdoptionNotice(state.message);
      },
      openPatterns: () => {},
    });
  };

  const openInstalledProject = () => {
    // The panel can render from live readiness before the background resolver
    // finishes. Check the library here so an early press still keeps the artwork.
    const exactCopy = resolveCardProject({
      evidence: cardLink?.readiness || {},
      cloudProjects: activeCloudProjects,
      browserProjects: readBrowserProjects?.() || browserProjects,
    });
    if (exactCopy.status === 'match') return loadResolvedProject(exactCopy);
    return resolution.kind === 'saved-match' ? loadResolvedProject() : startFromCard();
  };

  // Project adoption is always explicit; card control never replaces the browser draft.

  // A real "try again" for a blocked or uncertain card operation: re-read the
  // card's evidence and re-resolve it. Reopening the connection center only
  // sent the owner back to this screen.
  const recheckCard = () => setRecheckTick(tick => tick + 1);

  const countEvidence = cardState.status || cardLink?.readiness || {};
  const countPin = setupTypedLedCountPin({
    status: countEvidence,
    project: currentProject,
  });
  const offerTypedCount = setupOffersTypedLedCount({
    status: countEvidence,
    project: currentProject,
  });

  const applyTypedLedCount = async event => {
    event?.preventDefault?.();
    return applyLedCount(Math.trunc(Number(ledCountDraft)));
  };
  const applyLedCount = async (pixels, { saveToCard = false } = {}) => {
    if (ledCountState.busy) return;
    if (!Number.isSafeInteger(pixels) || pixels < 1) {
      setLedCountState({ busy: false, message: 'Enter how many lights are on this strip.' });
      return;
    }
    const pin = countPin;
    if (pin == null) {
      setLedCountState({ busy: false, message: 'Find the strip output first, then enter the count.' });
      return;
    }
    // An installed card's row button is Save to card. Layout owns how a total
    // is spread across drawn strips, so the count goes to Layout's own setter,
    // which then opens the same Save to card every other door uses.
    if (saveToCard) {
      if (!requestLedTotal(pixels)) {
        setLedCountState({ busy: false, message: 'Studio could not hand the count to Layout. Change it in Layout.' });
        return;
      }
      setLedCountState({ busy: false, message: '' });
      go('#screen=layout&mode=draw');
      return;
    }
    setLedCountState({ busy: true, message: '' });
    // Only a card holding the temporary bench setup takes a count straight
    // away (and lights the strip to it). A card holding a real project keeps
    // that project until the owner installs: the count is written to the
    // project here, and the status row / Install door carry the difference.
    const cardTakesCount = resolution.kind === 'bench' || provisionalSetup === true || !installationMatch;
    const host = cardTakesCount ? (cardLink?.host || cardHost || '') : '';
    try {
      // Inside the try: cardStatusWithPixelCount refuses a count for an output
      // split into more than one run (a wiring change, not a length). Thrown
      // outside it, that refusal escaped and left the row on "Saving…" for
      // good (real card, 2026-11-22; tests/count-row-release.spec.ts).
      const nextStatus = cardState.status
        ? cardStatusWithPixelCount(cardState.status, { pixels, pin })
        : { outputs: [{ pin, pixels, gpio: pin, count: pixels }], led: { pixels } };
      await applyCardParts(projectSkeletonFromCardStatus(nextStatus), nextStatus);
      if (!cardTakesCount) {
        setLedCountDraft('');
        setLedCountState({ busy: false, message: `${pixels} lights set in the project. Save to card to apply it.` });
        setRecheckTick(tick => tick + 1);
        return;
      }
      if (host) {
        const written = await applyLedCountOnCard({ host, pixels, pin });
        if (!written.applied && written.reason !== 'not-a-length-change' && written.reason !== 'disconnected' && written.reason !== 'unreachable') {
          setLedCountState({
            busy: false,
            message: 'Count saved here. The card could not take that length change.',
          });
          setRecheckTick(tick => tick + 1);
          return;
        }
        if (written.reason === 'disconnected' || written.reason === 'unreachable') {
          setLedCountState({
            busy: false,
            message: 'Count saved here. The card did not take it yet.',
          });
          setRecheckTick(tick => tick + 1);
          return;
        }
        // The length save restarts the card (about 14 s). Lighting it before it
        // is back failed every time and said "Recover lights if the strip
        // stays dark" about a count that had landed.
        if (written.result?.rebooting) {
          setLedCountState({ busy: true, message: 'Restarting the card…' });
          noteCardRestartPlanned();
          try {
            await waitForCardRestart({
              readStatus: () => readCardStatusEnvelope({ host, transport: cardLink?.transport }),
              fromBootId: cardLink?.validatedBootId || cardLink?.readiness?.bootId || '',
            });
          } catch (restartError) {
            setLedCountState({ busy: false, message: `${pixels} lights are saved on the card. ${restartError.message}` });
            setRecheckTick(tick => tick + 1);
            return;
          } finally {
            noteCardRestartSettled();
          }
        }
        try {
          await recoverCardLights({ patternId: 'warm-white', brightness: 0.55 }, cardConnectionOptionsFor(cardLink, host));
        } catch {
          setLedCountState({
            busy: false,
            message: `${pixels} lights are set. Recover lights if the strip stays dark.`,
          });
          setRecheckTick(tick => tick + 1);
          return;
        }
      }
      setLedCountDraft('');
      setLedCountState({
        busy: false,
        message: `${pixels} lights are set. Look at the strip — those lights should be on.`,
      });
      setRecheckTick(tick => tick + 1);
    } catch (error) {
      setLedCountState({
        busy: false,
        message: error?.message || 'Studio could not use that count.',
      });
    }
  };

  // The facts row's stepper: same write, no form. Offered whenever the
  // output is known (the typed form only appears mid-setup).
  // Offered only while the card can take a count straight away (the bench /
  // discovery states, or a card that does not hold this project). Once a
  // real project is installed, its strips are Layout's geometry and the row
  // sends the owner there instead.
  const cardTakesCount = resolution.kind === 'bench' || provisionalSetup === true || !installationMatch;
  useEffect(() => {
    if (!onCountEditor) return undefined;
    // Every card offers the count in its own row (THINKING 2026-09-11: every
    // fact stays editable in its row). A card that takes the count straight
    // away sets it; an installed card keeps its project until the owner saves,
    // so its row button IS that save (simpler-journeys C3).
    onCountEditor(countPin == null ? null : {
      apply: cardTakesCount ? applyLedCount : pixels => applyLedCount(pixels, { saveToCard: true }),
      saves: !cardTakesCount,
      busy: ledCountState.busy,
      message: ledCountState.message,
      pin: countPin,
    });
    return undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onCountEditor, countPin, cardTakesCount, ledCountState.busy, ledCountState.message, cardState.status, cardLink?.host, cardHost]);

  const ledCountEntry = offerTypedCount ? (
    <form className="lw-setup-led-count" data-testid="setup-led-count-form" onSubmit={applyTypedLedCount}>
      <label>
        LED count
        <input
          data-testid="setup-led-count"
          type="number"
          inputMode="numeric"
          min="1"
          step="1"
          value={ledCountDraft}
          placeholder="How many lights"
          aria-label="LED count"
          disabled={ledCountState.busy}
          onChange={event => setLedCountDraft(event.target.value)}
        />
      </label>
      <button type="submit" className="btn primary" disabled={ledCountState.busy}>
        {ledCountState.busy ? 'Saving…' : 'Use this count'}
      </button>
    </form>
  ) : null;

  const findMyCard = async ({ pair = false } = {}) => {
    if (findRun.current) return;
    const hasCardEvidence = Boolean(
      cardLink?.card?.id
      || cardLink?.expectedCard?.id
      || cardLink?.discoveredCard?.id
      || readPersistedCardIdentity()?.id,
    );
    if (!hasCardEvidence) {
      onOpenConnectionCenter?.();
      return;
    }
    const controller = new AbortController();
    findRun.current = controller;
    setPairState({ busy: true, message: '' });
    try {
      const result = await findAndConnectCard({
        link: cardLink || {},
        pair,
        signal: controller.signal,
        onProgress: message => setPairState({ busy: true, message }),
      });
      if (controller.signal.aborted) return;
      setPairState({ busy: false, message: result.ok ? '' : (result.message || '') });
      if (result.ok) setRecheckTick(tick => tick + 1);
    } finally {
      if (findRun.current === controller) findRun.current = null;
    }
  };

  const onImportFile = event => {
    const file = event.target.files?.[0];
    if (!file) return;
    ownerAskedToAdoptRef.current = true;
    setAdoptionError('');
    setAdoptionNotice('');
    // THE project-file import (lib/projectTransfer.js), through the shell's
    // CardActionsProvider so the association cleanup (browser record, cloud
    // detach, save-block reset) is the app's canonical sequence — identical
    // to the top bar's. A bare render without the provider (test harnesses)
    // still imports, just without the app-level association handles.
    const importFile = cardActions?.importProjectFile
      ? file => cardActions.importProjectFile(file, data => replaceProject?.(data))
      : file => importProjectFromPickedFile(file, { replaceProject: data => replaceProject?.(data) });
    importFile(file)
      .then(replacement => {
        if (replacement?.ok && replacement.missingRecordingNotice) {
          setAdoptionNotice(replacement.missingRecordingNotice);
        } else if (replacement?.reason === 'invalid') {
          reportAdoptionFailure('invalid', null, 'Could not open this project file. Choose a compatible Lightweaver project backup.');
        } else if (!replacement?.ok && replacement?.reason !== 'cancelled') {
          reportAdoptionFailure(replacement?.reason);
        }
      })
      .catch(error => reportAdoptionFailure('invalid', error, `Could not open this project file. ${
        error instanceof SyntaxError ? 'Choose a valid Lightweaver project backup.' : error?.message || 'Try opening the file again.'
      }`));
    event.target.value = '';
  };

  const evidence = discoveryEvidence(currentProject);
  // One status authority: the lifecycle label (derived locally only when a
  // bare render did not pass the shell's lifecycle down).
  // connectionLabel, not label: `label` is the footer chip's errand text. See
  // CONNECTION_LABELS in cardLifecycle.js.
  const identityLifecycle = cardLifecycle || deriveCardLifecycle({ link: cardLink || {} });
  const session = deriveCardSessionView({ link: cardLink || {}, lifecycle: identityLifecycle, project: currentProject, status: cardState.status, projectLifecycle });
  const lastInstalledSession = useRef(null);
  if (session.capabilities.installedControl) lastInstalledSession.current = session;
  const rememberedInstalled = Boolean(lastInstalledSession.current?.identity.cardId) && !session.capabilities.installedControl && ['DISCONNECTED', 'CHECKING'].includes(session.summaryCode)
    && lastInstalledSession.current?.identity.cardId === (cardLink?.expectedCard?.id || cardLink?.card?.id);
  const displaySession = rememberedInstalled ? lastInstalledSession.current : session;
  const setupTask = new URLSearchParams(window.location.hash.slice(1)).get('task');
  const sceneDraftReview = setupTask === 'install-project' && Boolean(currentProject?.expressionScenes?.playbackSceneId)
    && ['ready', 'content-mismatch'].includes(identityLifecycle.state) && session.capabilities.installedControl;
  const saveReviewedSceneDraft = async () => {
    if (draftSave.pending) return;
    setDraftSave({ pending: true, message: 'Saving scene source and playback…' });
    try {
      const result = await cardActions?.saveSceneDraft?.();
      setDraftSave({ pending: false, message: result?.message || 'Result not confirmed. Read the card before trying again.' });
    } catch (error) { setDraftSave({ pending: false, message: error?.message || 'Result not confirmed. Read the card before trying again.' }); }
  };
  const installedProjectId = String(cardLink?.readiness?.projectId || cardState.status?.projectId || '').trim();
  const installedProjectOpen = Boolean(installedProjectId) && installedProjectId === String(currentProject?.id || '').trim();
  const installedHome = (session.capabilities.installedControl || rememberedInstalled) && !installIntentOpen
    && !hasResumableCommissioning(commissioningFlow) && !provisionalSetup
    && !isBenchProjectEvidence(cardState.status) && !isBenchProjectEvidence(cardLink?.readiness)
    && !wiringTestActive && (!setupTask || setupTask === 'load-matching-project');
  // The card is where browsers meet. A browser holding only the untouched
  // starter has no owner work to protect, so it opens the card's project by
  // itself, once per card boot, the same way "Open installed project" would.
  // Open work (starterPending false) is never replaced here.
  const autoPickupKeyRef = useRef('');
  // starterPending clears only on a physical (layout) edit, so it alone does
  // not prove the starter is untouched: saved looks, a playlist or a rename
  // leave it set. The lifecycle label is "New project" only while nothing was
  // ever edited, saved or restored here, including across a reload, so that
  // is the proof that there is no owner work to replace.
  const untouchedStarter = currentProject?.layout?.starterPending === true
    && lifecycleLabel(readProjectLifecycle?.() || projectLifecycle || {}) === 'New project';
  const autoPickupKey = installedHome && untouchedStarter && session.capabilities.installedControl
    && session.draft.relationship === 'none'
    // Only a card that proves exactly what it holds: a legacy card (no
    // fingerprint) or a production job card still asks the owner first.
    && /^[a-f0-9]{16,64}$/.test(session.installation.fingerprint || '')
    && !String(cardLink?.readiness?.productionJobId || '')
    ? `${session.identity.cardId}:${session.identity.bootId}` : '';
  useEffect(() => {
    if (!autoPickupKey || autoPickupKeyRef.current === autoPickupKey) return;
    autoPickupKeyRef.current = autoPickupKey;
    ownerAskedToAdoptRef.current = false;
    openInstalledProject().catch(error => reportAdoptionFailure('', error));
  }, [autoPickupKey]);
  const identityStatus = wiringTestActive
    ? 'Testing lights'
    : identityLifecycle.connectionLabel || identityLifecycle.label;
  const firmwareBannerCopy = readyBannerFirmwareCopy(firmwareStatus);
  const continueWifiInStudio = () => openCardFlow('configure-wifi', {
    lifecycle: cardLifecycle,
    journey,
    resumableCommissioning: hasResumableCommissioning(commissioningFlow),
    resumablePreservingUsbUpdate: hasResumablePreservingUsbUpdate({
      session: readFirmwareUpdateSession(),
      cardId: cardLink?.card?.id || cardLink?.expectedCard?.id || readPersistedCardIdentity()?.id || '',
      releaseManifest: firmwareReleaseManifest,
    }),
  });
  const renderActiveTask = phase => {
    if (phase.status === 'upcoming') {
      return <p className="lw-setup-task" data-testid="setup-active-task">Finish the earlier setup phases before using this phase&rsquo;s controls.</p>;
    }
    if (phase.id === 'connect') {
      if (journey.currentPhaseId !== 'connect') {
        return (
          <div className="lw-setup-task" data-testid="setup-active-task">
            <p>{exactTransport ? 'This exact card is connected.' : 'Reconnect the exact card before continuing setup.'}</p>
            <button type="button" className="btn" data-testid="setup-connect-manual" onClick={() => onOpenConnectionCenter?.()}>Card connection options</button>
          </div>
        );
      }
      if (onVerifyFirmware) {
        return (
          <div className="lw-setup-task" data-testid="setup-active-task">
            <p>Studio has not confirmed which firmware is running on this card after the USB transfer.</p>
            <button type="button" className="btn primary" onClick={onVerifyFirmware}>Verify firmware</button>
          </div>
        );
      }
      const blocker = journey.blockers[0]?.id;
      const taskId = journey.taskId;
      if (pairingInDialog && taskId === 'pair-card') {
        return <p className="lw-setup-task" role="status">Confirm this card in the open connection panel.</p>;
      }
      const connectionLabel = taskId === 'pair-card' ? 'Connect this card'
        : taskId === 'reconnect-card' ? 'Reconnect this card'
          : 'Find my card';
      // Every connect-shaped task is answered by looking for the card. There is
      // no state in this family where asking a question first beats trying.
      const canFindInPlace = ['connect-card', 'pair-card', 'reconnect-card'].includes(taskId);
      // The card holds a project Studio has not matched. This is the state the
      // owner was looping in: it used to fall through to a generic "Find my
      // card" that reopened the connection center, whose only exit was back
      // here. It now offers the two things that actually resolve it — adopt
      // what the card holds, or carry on setting up the open project.
      if (taskId === 'load-matching-project') {
        const installedId = cardState.status?.projectId || cardLink?.readiness?.projectId || '';
        return (
          <div className="lw-setup-task" data-testid="setup-active-task">
            <p role="status" data-testid="setup-card-project-note">
              {installedId && installedId === String(currentProject?.id || '').trim()
                ? 'This card holds the same project, but Studio has not confirmed that its contents match your draft. Open the installed project, or review your draft before saving it to the card.'
                : installedId
                  ? 'This card holds a different project from the one open in Studio.'
                  : 'Studio has not matched the project this card holds to the project open here.'}
            </p>
            <div className="lw-setup-banner-actions">
              {resolution.resolved && cardActions?.adoptCardProject ? (
                <button type="button" className="btn primary" data-testid="setup-load-matched" onClick={byOwner(loadResolvedProject)}>
                  Use the card&rsquo;s copy
                </button>
              ) : (
                <button type="button" className="btn primary" data-testid="setup-start-from-card" disabled={!exactTransport} onClick={byOwner(startFromCard)}>
                  Use this card&rsquo;s project
                </button>
              )}
              {!installIntentOpen && (
                <button type="button" className="btn" data-testid="setup-overwrite-card" onClick={() => go('#screen=card&section=setup&task=install-project&next=patterns&replace=project')}>
                  Save this project to the card
                </button>
              )}
            </div>
          </div>
        );
      }
      // A blocked or uncertain operation. Name the blocker and offer a read
      // that can actually clear it, rather than reopening the connection
      // center — which routed straight back to this screen.
      if (taskId === 'recover-operation') {
        return (
          <div className="lw-setup-task" data-testid="setup-active-task">
            <p role="status" data-testid="setup-recover-reason">{recoveryExplanation(cardLifecycle?.reason)}</p>
            <div className="lw-setup-banner-actions">
              <button type="button" className="btn primary" data-testid="setup-recheck-card" onClick={recheckCard}>Read this card again</button>
              <button type="button" className="btn" data-testid="setup-connect-card" onClick={() => onOpenConnectionCenter?.()}>Card connection options</button>
            </div>
          </div>
        );
      }
      return (
        <div className="lw-setup-task" data-testid="setup-active-task">
          {blocker === 'firmware' && <p role="status">This exact card needs Lightweaver firmware before setup can continue.</p>}
          {blocker === 'wifi' && <p role="status">The exact card is on its setup network. Finish Wi-Fi, then return here.</p>}
          {taskId === 'update-firmware' ? (
            <button type="button" className="btn primary" onClick={() => go('#screen=card&section=install')}>Install or update firmware</button>
          ) : taskId === 'install-project' ? (
            // NOT null. This branch used to render nothing, which left the one
            // active task on Card Home as an empty bordered box — the owner's
            // next step, with no way to take it. Two real cases live here:
            // a card that was just flashed and has a saved project waiting to
            // go back on it (the commissioning panel owns that conversation),
            // and an ordinary install, whose check-and-install surface is
            // rendered directly below this ladder.
            hasResumableCommissioning(commissioningFlow) ? (
              <button
                type="button"
                className="btn primary"
                data-testid="setup-resume-commissioning"
                onClick={() => openCardFlow('install-project', {
                  lifecycle: cardLifecycle,
                  journey,
                  resumableCommissioning: true,
                })}
              >{commissioningFlow?.operation === 'inspect-card'
                ? 'Finish checking this card'
                : 'Put your project back on the card'}</button>
            ) : (
              <p role="status" data-testid="setup-install-inline">
                Finish the earlier setup phases before saving this project to the card.
              </p>
            )
          ) : taskId === 'configure-wifi' ? (
            <>
              <button
                type="button"
                className="btn primary"
                data-testid="setup-continue-wifi"
                onClick={() => {
                  if (verifiedSetupAp) {
                    const result = openLocalCardPage('192.168.4.1', { path: '/?wifiSetup=1', reason: 'setup-wifi' });
                    setWifiPageError(result.ok ? '' : 'The card setup page could not open. Allow the popup, then try again.');
                    return;
                  }
                  continueWifiInStudio();
                }}
              >Continue Wi-Fi setup</button>
              {verifiedSetupAp && <button type="button" className="btn" onClick={continueWifiInStudio}>Use Studio setup instead</button>}
              {wifiPageError && <p role="alert">{wifiPageError}</p>}
            </>
          ) : (
            <>
              {canFindInPlace ? (
                <button type="button" className="btn primary" data-testid="setup-connect-card" disabled={pairState.busy} onClick={() => void findMyCard({ pair: taskId === 'pair-card' })}>
                  {pairState.busy ? 'Looking…' : connectionLabel}
                </button>
              ) : (
                <button type="button" className="btn primary" data-testid="setup-connect-card" onClick={() => onOpenConnectionCenter?.()}>{connectionLabel}</button>
              )}
              <CardLoadingStatus className="lw-setup-progress">
                {pairState.busy ? (pairState.message || 'Looking for the Lightweaver card…') : ''}
              </CardLoadingStatus>
              {!pairState.busy && pairState.message && (
                <p className="card-connection-failure" role="status" data-testid="setup-pair-failure">{pairState.message}</p>
              )}
              {(!canFindInPlace || (pairState.message && !pairState.busy)) && (
                <button type="button" className="btn" data-testid="setup-connect-manual" onClick={() => onOpenConnectionCenter?.()}>Card connection options</button>
              )}
            </>
          )}
        </div>
      );
    }
    if (phase.id === 'lights') {
      return (
        <div className="lw-setup-task" data-testid="setup-active-task">
          <p>Find every light output, establish color before counting, and confirm the final light with the next position dark.</p>
          <ul className="lw-setup-subprogress" aria-label="Light discovery progress">
            {phase.progress.map(item => <li key={item.id} data-status={item.status}>{item.status === 'done' ? '✓' : '·'} {item.id === 'color' ? 'Color order' : item.id === 'count' ? 'Light count' : item.id === 'boundary' ? 'Final and next-dark boundary' : 'Output'}</li>)}
          </ul>
          {ledCountEntry}
          {/* Way in 1 (Find my strips, combined flow): a blank card and an open
              project whose wiring is known get the project in one save, then a
              light check. Otherwise finding comes first, as before. */}
          <FirstSaveOrFind
            elsewhere={Boolean(installAction)}
            firstSave={(
              <CardInstallAction
                firstSaveOnly
                connected={connected}
                cardHost={cardHost}
                onEditInWire={() => go('#screen=layout&mode=draw')}
              />
            )}
            find={(
              <button type="button" className={ledCountEntry || journey.setupComplete ? 'btn' : 'btn primary'} data-testid="setup-lights-action" disabled={!exactTransport} onClick={() => go('#screen=discovery')}>
                {evidence.count > 0 && !evidence.outputs.every(output => isUncountedHeadroomCount(output.pixelCount))
                  ? 'Review the connected lights'
                  : ledCountEntry
                    ? 'Find the lights'
                    : 'Find and count the lights'}
              </button>
            )}
          />
        </div>
      );
    }
    if (phase.id === 'layout') {
      return (
        <div className="lw-setup-task" data-testid="setup-active-task">
          <p>Place the discovered outputs in the artwork. You can set each strip&rsquo;s direction there.</p>
          {evidence.count > 0 && !evidence.outputs.every(output => isUncountedHeadroomCount(output.pixelCount)) && (
            <p data-testid="setup-counted-lights">
              {evidence.count} LED{evidence.count === 1 ? '' : 's'} counted
              {evidence.outputs.length === 1 ? ` on ${formatGpio(evidence.outputs[0].pin)}` : ` across ${evidence.outputs.length} outputs`}
              . Look at the strip — those lights should be on.
            </p>
          )}
          <ul className="lw-setup-subprogress" aria-label="Artwork placement progress">
            {phase.progress.map(item => <li key={item.id} data-status={item.status}>{item.status === 'done' ? '✓' : '·'} Artwork placement</li>)}
          </ul>
          <button
            type="button"
            className={journey.setupComplete ? 'btn' : 'btn primary'}
            data-testid="setup-layout-action"
            onClick={() => go('#screen=layout&mode=draw')}
          >
            Place lights in the artwork
          </button>
        </div>
      );
    }
    return (
      <div className="lw-setup-task" data-testid="setup-active-task">
        {/* The last step, in the owner's words. It used to read "The existing
            Test & Install surface sends the candidate, verifies exact readback,
            and waits for your explicit visible confirmation" — four pieces of
            developer vocabulary on the one screen where a visual artist most
            needs to know what is about to happen to their piece. */}
        {journey.taskId === 'confirm-visible-lights' ? (
          <p role="status">The card is running the final light test. Confirm or restore it with the controls below.</p>
        ) : !installIntentOpen && !journey.setupComplete ? (
          // Only while the project is NOT yet on the card. Once setup is
          // complete the ready banner above already carries "Open Patterns"
          // (setup-open-patterns) for the identical click, and this rung used
          // to print the same button a second time directly beneath it, with
          // a paragraph describing an install that had already happened.
          // A blank card takes the whole project in one save right here, then
          // the light check (Find my strips way in 1). Otherwise as before.
          <FirstSaveOrFind
            elsewhere={Boolean(installAction)}
            firstSave={(
              <CardInstallAction
                firstSaveOnly
                connected={connected}
                cardHost={cardHost}
                onEditInWire={() => go('#screen=layout&mode=draw')}
              />
            )}
            find={(
              <>
                <p>This sends your project to the card, reads it back to check it arrived exactly, then lights the strip so you can confirm with your own eyes before it becomes permanent.</p>
                <button type="button" className={journey.setupComplete ? 'btn' : 'btn primary'} data-testid="setup-verify-action" disabled={!exactTransport} onClick={openPatterns}>Save and open Patterns</button>
              </>
            )}
          />
        ) : null}
      </div>
    );
  };

  const showSetupPhases = !startOwnsPrimary && !installedHome && !sceneDraftReview;
  const setupPhases = missingPhases(journey);
  const lightsStillOpen = !installedHome && setupPhases.some(phase => phase.id === 'lights');
  const lightsSetupPhase = exactTransport && showSetupPhases && lightsStillOpen ? journey.currentPhaseId : null;
  const lastSeenOutputs = (rememberedInstalled ? displaySession.installation.outputs || [] : [])
    .filter(output => Number(output.pixels ?? output.pixelCount ?? output.count) > 0);
  const recordedOutputs = evidence.outputs.filter(output => !isUncountedHeadroomCount(output.pixelCount));
  const offlineOutputs = lastSeenOutputs.length ? lastSeenOutputs : recordedOutputs;
  const offlineReview = !exactTransport && offlineOutputs.length > 0;
  const offlineReviewTitle = lastSeenOutputs.length ? 'Last seen lights' : 'Recorded lights';
  const lightsActionLabel = offlineReview ? (lastSeenOutputs.length ? 'Review last seen lights' : 'Review recorded lights')
    : !exactTransport ? (startOwnsPrimary ? 'Open card setup' : 'Open connection options')
    : lightsSetupPhase === 'lights' ? 'Open light setup'
    : lightsSetupPhase ? 'Continue setup'
    : lightsStillOpen ? 'Open light discovery'
    : 'Open light review';
  const openLightsDoor = () => {
    if (!exactTransport && !offlineReview) {
      const openConnection = startOwnsPrimary ? onOpenInstallerConnection : onOpenConnectionCenter;
      openConnection?.();
      return;
    }
    if (lightsPhaseRef.current) {
      const phase = lightsPhaseRef.current;
      const control = [...phase.querySelectorAll('button:enabled, input:enabled, a[href]')]
        .find(element => element.getClientRects().length > 0);
      (control || phase).focus();
      return;
    }
    if (exactTransport && lightsStillOpen) {
      go('#screen=discovery');
      return;
    }
    if (lightsReviewRef.current) lightsReviewRef.current.focus();
    else setReviewLights(true);
  };

  // Still to do, as a strip inside Status: only the unmet gates, the current
  // one carrying its action. Empty (not rendered) once setup is complete.
  // Artwork placement never appears: it gates nothing (setupJourney.js).
  const renderTodoStrip = () => {
    if (!showSetupPhases) return null;

        let missing = setupPhases;
        // An install in flight (`next=patterns` in the URL) keeps the verify
        // row mounted whatever the journey says mid-push: the install control
        // lives in that row and auto-starts on mount, so a row that unmounted
        // and came back while the card was staging a candidate would post a
        // second one (layout-send-to-card.spec.ts counts exactly one).
        if (installIntentOpen && !missing.some(phase => phase.id === 'verify')) {
          missing = [...missing, ...journey.phases.filter(phase => phase.id === 'verify')];
        }
        if (missing.length === 0) return null;
        const done = SETUP_CHAIN_IDS.length - setupPhases.length;
        return (
          <section className="lw-mod-todo" aria-label="Still to do" data-testid="setup-todo">
            <ol className="lw-setup-phase-list">
              {missing.map(phase => {
                // `next=patterns` in the URL is an install in flight: the
                // verify row owns the page while it lasts, whatever the
                // journey's own current phase says.
                const current = phase.id === journey.currentPhaseId || (installIntentOpen && phase.id === 'verify');
                return (
                  <li
                    key={phase.id}
                    ref={phase.id === lightsSetupPhase ? lightsPhaseRef : null}
                    className={`lw-setup-phase is-${phase.status}${current ? ' is-active' : ''}`}
                    data-testid={`setup-phase-${phase.id}`}
                    data-phase-id={phase.id}
                    data-status={phase.status}
                    aria-current={current ? 'step' : undefined}
                    tabIndex={-1}
                  >
                    <span className="lw-setup-phase-marker" aria-hidden="true">{SETUP_CHAIN_IDS.indexOf(phase.id) + 1}</span>
                    <div className="lw-setup-phase-body">
                      <h2>{current && phase.id === 'connect' && onVerifyFirmware ? 'Check running firmware' : phase.title}</h2>
                      {!current && <p className="lw-sr">{phase.detail}</p>}
                      {current && renderActiveTask(phase)}
                      {phase.id === 'verify' && (
                        <div hidden={!current} data-testid="setup-install-slot">{installAction}</div>
                      )}
                    </div>
                  </li>
                );
              })}
            </ol>
            <span className="lw-todo-count">{done} of {SETUP_CHAIN_IDS.length} done</span>
          </section>
        );
  };

  return (
    // The wrapper exists so the journey's verdict is readable from ONE element
    // (the same two attributes the working-screen chip carries). It used to be
    // `display: contents` to avoid inserting a box — but a box is exactly what
    // was missing: the setup column cap lands on `.lw-setup-body > *`, which
    // was this wrapper, and a box-less element passes no width to its children.
    // Identity row and phase ladder therefore spanned the whole window while
    // every other Studio screen sat in 720px. It is now the column.
    <div
      className="lw-setup-journey"
      data-testid="setup-journey"
      data-journey-task={journey.taskId}
      data-journey-complete={journey.setupComplete ? 'true' : 'false'}
    >
      {/* The lede used to explain the ladder here ("Connect to the card, then
          Studio resumes whatever is still unfinished…"). Phase 1 is that
          sentence, with the button attached. Explaining a step directly above
          the step is the same repetition this screen was compressed to end. */}
      {/* Status: one module for where this card is and what happens next.
          The connection state is the chip beside the heading (portalled into
          the header), the card's name is the heading, so this module holds
          only what neither says: the project (renamed in place), the lights,
          the one primary, how the draft relates to the card, and the unmet
          setup gates as a strip. The old "On the card" block, the Card cell
          and the Review checks button said these things a second time. */}
      {(() => {
        const cardReady = matchesOpenProject && !provisionalSetup && exactTransport && !wiringTestActive && !installIntentOpen;
        const installedText = installRelationship(resolution, cardState.status?.projectId || cardLink?.readiness?.projectId || '', installationMatch, currentProject?.id, provisionalSetup, cardLifecycle?.exactProject === true);
        const shownOutputs = offlineReview ? offlineOutputs : installedHome ? displaySession.installation.outputs || [] : null;
        const shownEvidence = shownOutputs ? {
          outputs: shownOutputs,
          count: shownOutputs.reduce((sum, output) => sum + Number(output.pixels ?? output.pixelCount ?? output.count ?? 0), 0),
        } : evidence;
        const pins = shownEvidence.outputs.map(output => output.pin).filter(pin => pin !== undefined && pin !== null && pin !== '');
        const led = currentProject?.devices?.standaloneController?.led || {};
        const colorConfirmed = readCardCommissioningVerification({ standaloneController: currentProject?.devices?.standaloneController }).colorConfirmed;
        const strips = Array.isArray(currentProject?.layout?.strips) ? currentProject.layout.strips : [];
        const drawn = currentProject?.layout?.starterPending === false && strips.length > 0;
        const lightsValue = shownEvidence.count > 0
          ? `${rememberedInstalled ? 'Last seen: ' : ''}${shownEvidence.count} on ${pins.length ? pins.map(formatGpio).join(', ') : `${shownEvidence.outputs.length} output${shownEvidence.outputs.length === 1 ? '' : 's'}`}`
          : installedHome ? 'Not reported by card' : 'Not counted yet';
        const lightsHint = installedHome ? rememberedInstalled ? 'Last seen configuration · reconnecting' : 'Configured on the card · physical checks kept separately' : evidence.count > 0
          ? `${colorConfirmed ? `${led.colorOrder} confirmed` : 'Color order not confirmed'} · ${drawn ? `${strips.length} strip${strips.length === 1 ? '' : 's'} drawn` : 'not drawn'}`
          : null;
        const openFirmware = () => go('#screen=card&section=install');
        const playbackText = rememberedInstalled ? 'Last seen installation · waiting for fresh card state'
          : session.playback.state === 'playing' ? `Playing: ${session.playback.patternId || 'card playlist'}`
            : session.playback.state === 'paused' ? 'Playlist paused'
              : session.playback.state === 'externally-driven' ? 'Playing from an external source'
                : 'Installed playback available';
        const connectChip = pairingInDialog ? (
          <span className="lw-setup-chip is-static" data-testid="setup-identity-card-found">
            <i className="lw-chip-dot" aria-hidden="true" /><span className="lw-sr">Connection </span>Card found
          </span>
        ) : (
          <button type="button" className="lw-setup-chip lw-setup-identity-door" data-testid="setup-identity-connection" onClick={() => onOpenConnectionCenter?.()}>
            <i className={`lw-chip-dot${exactTransport ? ' is-live' : ''}`} aria-hidden="true" />
            <span className="lw-sr">Connection </span><strong>{identityStatus}</strong>
          </button>
        );
        // Setting up a card is a quiet text action in the Status head, not a
        // banner. It stays on a finished card too: tests/first-action-walk and
        // first-find-wiring-journey rely on it to pair a different card.
        const boardConnect = !startOwnsPrimary && !installIntentOpen && onOpenInstallerConnection;
        const body = (
          <>
            <div className="lw-status-grid">
              <section className="lw-setup-identity" data-testid="setup-identity-row" aria-label="Current project and lights" aria-live="polite">
                <div className="lw-identity-project">
                  <span>{installedHome ? 'On the card' : 'Your draft'}</span>
                  {/* An installed card whose project is the one open here renames in
                      place (simpler-journeys C7); the name reaches the card with
                      Save to card like any other edit. A different open project
                      keeps the card's name read-only, since renaming would rename
                      the draft, not what the card holds. */}
                  {installedHome && !installedProjectOpen ? <strong>{displaySession.installation.name || 'Installed project'}</strong> : nameDraft !== null ? (
                    <input
                      className="lw-identity-rename"
                      data-testid="setup-project-name-input"
                      aria-label="Project name"
                      value={nameDraft}
                      autoFocus
                      onFocus={event => event.target.select()}
                      onChange={event => setNameDraft(event.target.value)}
                      onBlur={commitRename}
                      onKeyDown={event => {
                        if (event.key === 'Enter') { event.preventDefault(); commitRename(); }
                        else if (event.key === 'Escape') { event.preventDefault(); cancelRename(); }
                      }}
                    />
                  ) : (
                    <button type="button" className="lw-identity-name" data-testid="setup-project-name-edit" title="Rename project" onClick={startRename} disabled={!onRenameProject}>
                      <strong>{projectDisplayName}</strong><em>Rename</em>
                    </button>
                  )}
                  <small data-testid="setup-identity-installed">{installedHome ? 'Installed project' : installedText}</small>
                </div>
                <button type="button" className="lw-setup-identity-door" data-testid="setup-identity-lights" onClick={openLightsDoor} title={lightsHint || lightsActionLabel}>
                  <span>Lights</span>
                  <strong>{lightsValue}</strong>
                  {lightsHint && <small>{lightsHint}</small>}
                  <em className="lw-setup-lights-action-label lw-sr">{lightsActionLabel}</em>
                  <IconChevron className="lw-door-chevron" />
                </button>
              </section>
              {installedHome && (
                <div className="lw-status-control">
                  <button
                    type="button"
                    className="btn primary"
                    data-testid="installed-control-open"
                    title="Opening controls keeps your draft."
                    disabled={!session.capabilities.installedControl}
                    onClick={() => cardActions?.openInstalledCardControl?.()}
                  >
                    Control installed project
                  </button>
                  <small>{playbackText}</small>
                </div>
              )}
              {/* No Patterns/Layout doors on a blank card: until the lights are
                  counted there is nothing to preview and nothing to place, and
                  Still to do owns the page. The install control decides for
                  itself whether it has anything to show (CardInstallAction);
                  an empty door slot collapses (CSS :empty). */}
              <div className="lw-setup-doors" data-testid={cardReady ? 'setup-card-ready' : 'setup-doors'} aria-label="Card doors">
                {!installedHome && (journey.setupComplete || evidence.count > 0) && (<>
                {/* One primary per page: Open Patterns is it only on a finished,
                    lit card. Before install it is a preview door (the card
                    plays a pattern it will not keep), and while the card is
                    dark the lights-off notice's Recover lights owns the page. */}
                <button
                  type="button"
                  className={journey.setupComplete && !journey.blackout ? 'btn primary' : 'btn'}
                  data-testid="setup-open-patterns"
                  disabled={!exactTransport}
                  onClick={openPatterns}
                >
                  {journey.setupComplete ? returnDestination.label : 'Patterns'}
                  {!journey.setupComplete && <small className="lw-door-tag">preview</small>}
                </button>
                <button type="button" className="lw-icon-btn" data-testid="setup-open-layout" aria-label="Open Layout" title="Open Layout" onClick={() => go('#screen=layout&mode=draw')}><IconLayout /></button>
                </>)}
                {!installedHome && (sceneDraftReview ? <div>
                  <p data-testid="card-save-summary">Save the edited scene source and its playback together. Existing card checks run before saving; playback can change.</p>
                  <button type="button" className="btn primary" disabled={draftSave.pending} onClick={saveReviewedSceneDraft}>Save to card</button>
                  {draftSave.message && <p role="status">{draftSave.message}</p>}
                </div> : installDoor)}
              </div>
            </div>
            {installedHome && (displaySession.differenceCopy || session.draft.relationship !== 'matches') && (
              // One line: how the draft relates to the card, with the two ways
              // to settle it as inline links. The recoverable copy may lack the
              // original artwork; that caveat is the link's tooltip.
              <div className="lw-status-diff">
                {displaySession.differenceCopy && <span data-testid="card-draft-difference">{displaySession.differenceCopy} Your draft: {projectDisplayName}.</span>}
                {session.draft.relationship !== 'matches' && <span className="lw-status-links">
                  {session.draft.relationship !== 'none' && <button type="button" className="lw-link" data-testid="installed-draft-review" onClick={() => go('#screen=card&section=setup&task=install-project')}>Review and save draft</button>}
                  <button type="button" className="lw-link" data-testid="installed-project-open" title="The recoverable card copy may not include original artwork or editor assets." disabled={!session.capabilities.installedControl} onClick={byOwner(openInstalledProject)}>Open installed project</button>
                </span>}
              </div>
            )}
          </>
        );
        return (
          <section className="lw-mod lw-mod-status" aria-label="Card status">
            {chipHost && createPortal(connectChip, chipHost)}
            <div className="lw-mod-head">
              <span className={`lw-led${exactTransport ? ' is-live' : ''}`} aria-hidden="true" />
              <span className="t">Status</span>
              {firmwareBannerCopy && (
                <button
                  type="button"
                  className={`lw-status-update${firmwareBannerCopy.required ? ' is-required' : ''}`}
                  data-testid="setup-optional-firmware"
                  onClick={openFirmware}
                >
                  {firmwareBannerCopy.link}
                </button>
              )}
              {boardConnect && (
                <button type="button" className="lw-link" data-testid="board-setup-connect" onClick={onOpenInstallerConnection}>Set up this card</button>
              )}
              <CardHealthLine facts={healthFacts} />
              {/* The label stays for screen readers and tests; the health
                  line takes its place on screen. */}
              <span className={`m${healthFacts.length ? ' is-replaced' : ''}`} data-testid="setup-progress">
                {installedHome ? 'Installed project' : journey.setupComplete
                  ? 'Setup complete'
                  : `Step ${Math.max(1, SETUP_CHAIN_IDS.indexOf(journey.currentPhaseId) + 1)} of ${SETUP_CHAIN_IDS.length}`}
              </span>
            </div>
            {startActions}
            <CardProjectLinkRow />
            {installedHome
              ? <section className="lw-status-body" data-testid="card-installed-home" aria-label="Installed project">{body}</section>
              : <div className="lw-status-body">{body}</div>}
            {renderTodoStrip()}
          </section>
        );
      })()}

      {reviewLights && (offlineReview || (exactTransport && !lightsStillOpen)) && (
        <div className="lw-setup-task" data-testid="setup-lights-review">
          {offlineReview && (
            <>
              <h2 tabIndex={-1} ref={lightsReviewRef}>{offlineReviewTitle}</h2>
              <ul className="lw-setup-subprogress">
                {offlineOutputs.map((output, index) => (
                  <li key={`${output.pin}-${index}`}>
                    {output.pin != null ? formatGpio(output.pin) : `Output ${index + 1}`} · {output.pixels ?? output.pixelCount ?? output.count} lights
                  </li>
                ))}
              </ul>
            </>
          )}
          <button
            type="button"
            className="btn"
            ref={offlineReview ? null : lightsReviewRef}
            data-testid="setup-lights-action"
            onClick={() => go('#screen=discovery')}
          >
            {offlineReview ? 'Open light checks' : 'Review the connected lights'}
          </button>
        </div>
      )}

      <div className="card-status-area" data-testid="setup-card-status" aria-live="polite">
        {ledCountState.message && (
          <p role="status" data-testid="setup-led-count-status">{ledCountState.message}</p>
        )}
        {adoptionError && (
          <p className="lw-setup-error" role="alert" data-testid="setup-adoption-error">{adoptionError}</p>
        )}
        {/* F27: the automatic adopt-by-default attempt's failure. Quiet by
            design (role="status", no error styling) — the owner did nothing,
            so this is not an alert — but it is on screen, which it never was
            before this fix. */}
        {!adoptionError && adoptionNotice && (
          <p role="status" data-testid="setup-adoption-notice">{adoptionNotice}</p>
        )}
        {/* The temporary bench setup is named by the status row's Project cell
            ("Temporary setup — not installed") and by the still-to-do list;
            a banner saying it a third time was cut with the rest. */}
        {savedMatchLoadOffer && !installedHome && !sceneDraftReview && (
          <section className="card-support-panel lw-setup-banner">
            <h2>A saved project matches this exact card</h2>
            <p>Load the matching project instead of replaying blank-card setup.</p>
            <button type="button" className="btn primary" data-testid="setup-load-matched" onClick={byOwner(loadResolvedProject)}>
              {resolution.resolved ? `Load ${describeResolvedCardProject(resolution.resolved)}` : 'Load matching project'}
            </button>
          </section>
        )}
        {/* The connect phase renders these same two actions when its active
            task IS the unresolved card project, so the banner stands down
            rather than showing a second copy of them. */}
        {!installedHome && !sceneDraftReview && resolution.kind === 'none' && !installationMatch && cardState.read && cardState.status?.projectId && journey.taskId !== 'load-matching-project' && (
          <section className="card-support-panel lw-setup-banner">
            <h2>Resolve this card&rsquo;s project</h2>
            <div className="lw-setup-banner-actions">
              <button type="button" className="btn" data-testid="setup-import-project" onClick={() => importRef.current?.click()}>Import project file</button>
              <button type="button" className="btn" data-testid="setup-start-from-card" disabled={!exactTransport} onClick={byOwner(startFromCard)}>Use this card&rsquo;s project</button>
              <button type="button" className="btn" data-testid="setup-overwrite-card" onClick={() => go('#screen=card&section=setup&task=install-project&next=patterns&replace=project')}>Save this project to the card</button>
            </div>
          </section>
        )}
      </div>

      <input ref={importRef} className="lw-setup-import" type="file" accept={PROJECT_IMPORT_ACCEPT} hidden data-testid="setup-import-input" onChange={onImportFile} />
    </div>
  );
}
