import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useProject } from '../../state/ProjectContext.jsx';
import { buildCardRuntimePackageFromProject } from '../../lib/cardRuntimeProject.js';
import { pushConfigToCard, readCardProjectEvidence, readCardStatusEnvelope } from '../../lib/cardPushClient.js';
import {
  activateAndWaitForCardWiring,
  confirmCardWiringCandidate,
  getCardWiringStatus,
  readCardWiringCandidateEvidence,
  rollbackCardWiringCandidate,
} from '../../lib/cardWiringSafety.js';
import {
  connectCardLink,
  cancelCardWifiHandoff,
  getCardLinkState,
  getSharedCardLink,
  isCardLinkConnected,
  reportCardStatusEnvelope,
  reportDirectCardStatus,
  restoreCardWifiHandoff,
  suspendCardWifiHandoff,
} from '../../lib/cardLink.js';
import {
  adoptCommissionedCardBridgeIdentity,
  clearCardBridgeHandoff,
  getCardBridgeState,
  hasCardBridge,
  openLocalCardPage,
  retargetCardBridge,
  sendCardBridgeRequest,
} from '../../lib/cardBridge.js';
import { acceptWifiHandoff } from '../../lib/cardWifiHandoff.js';
import { readPersistedCardIdentity, setupNetworkLabelForCardId, setupNetworkSsidForCardId } from '../../lib/cardIdentity.js';
import { classifyCardReadiness } from '../../lib/cardReadiness.js';
import { STRIP_DISCOVERY_ROUTE } from '../../lib/cardAction.js';
import { assignProductionWiringIdentity } from '../../lib/productionWiringIdentity.js';
import { canPushDirectlyToCard, discoverCardStatus, readStoredCardHost, readStoredCardHostHistory } from '../../lib/cardConnection.js';
import { compileWiring } from '../../lib/wiringCompiler.js';
import { buildWiringTraceFrames, createWiringChaseSession } from '../../lib/wiringChase.js';
import {
  CARD_COMMISSIONING_CHANGED_EVENT,
  CARD_COMMISSIONING_STAGES,
  adaptCardRestorationReadback,
  acknowledgeCommissionedCard,
  acknowledgeCommissionedCardFromStatus,
  bindCardWiringActivationEvidence,
  beginCardLightCheckMutation,
  beginCardRestorationMutation,
  claimCardLightCheckMutation,
  claimCardRestoration,
  clearCardCommissioning,
  completeCardInstall,
  commissioningFlowMatchesProject,
  commissioningReconnectHosts,
  commissioningReconnectHost,
  commissioningInitialConfigAuthority,
  confirmCardSetupNetworkJoined,
  markCardProjectRestored,
  preflightCardCommissioningMutation,
  preflightCardCommissioningWiringVerdict,
  planCommissioningReconnectAttempt,
  waitForCommissioningReconnect,
  readCardCommissioning,
  readCardRestorationAttempt,
  readCardRestorationLease,
  recordCardRestorationResponse,
  inspectCardCommissioning,
  releaseCardRestoration,
  returnCardProjectToSetupAfterLightCheck,
  verifyCardRestorationMutation,
  verifyCardLightCheckMutation,
  resumeInstalledCardAfterInterruption,
  returnCardToSetupNetworkPath,
  selectCommissioningCardAcknowledgement,
  selectCurrentCommissioningBridgeStatus,
  stageCardProjectForPhysicalCheck,
  writeCardCommissioning,
} from '../../lib/cardCommissioningFlow.js';
import { describeSetupHotspotWait, SETUP_HOTSPOT_RESCAN_MS } from '../../lib/setupHotspotWait.js';
import { usableCardStationIp } from '../../lib/cardPostFlashNetwork.js';

// The card's soft-AP address. Only reachable while this device is joined to the
// card's own setup hotspot.
const SETUP_CARD_HOST = '192.168.4.1';
// How long the opened setup tab gets to prove the card actually answered before
// Studio names the likely causes. Long enough for a phone to finish associating
// with the hotspot and for the bridge handshake to land, short enough that the
// owner is not left staring at a spinning tab.
const SETUP_CARD_REACH_TIMEOUT_MS = 20_000;
const SETUP_CARD_REACH_INTERVAL_MS = 2500;
const SETUP_CARD_REACH_REQUEST_TIMEOUT_MS = 3000;

const STAGE_LABELS = {
  'connect-card': 'Connect card',
  'install-safely': 'Install safely',
  'set-up-card': 'Set up card',
  'check-lights': 'Check lights',
};

function runtimePackageFromSnapshot(snapshot = {}, identity = {}) {
  return buildCardRuntimePackageFromProject({
    projectId: snapshot.id,
    projectName: snapshot.name,
    projectRevision: identity.revision,
    projectFingerprint: identity.fingerprint,
    productionJobId: identity.productionJobId,
    productionJobDigest: identity.productionJobDigest,
    strips: snapshot.layout?.strips || [],
    patchBoard: snapshot.layout?.patchBoard || null,
    wiring: snapshot.layout?.wiring || null,
    layerGroups: snapshot.layout?.layerGroups,
    symmetry: snapshot.layout?.symmetry || null, sidesMirrored: snapshot.pattern?.sidesMirrored !== false,
    symSettings: snapshot.symSettings || null,
    standaloneController: snapshot.devices?.standaloneController || {},
  });
}

function finalOutputs(outputs = []) {
  return outputs.map(output => ({
    id: String(output?.id || ''),
    pin: Number(output?.pin),
    pixels: Number(output?.pixels),
    segments: (output?.segments || []).map(segment => ({
      id: String(segment?.id || ''),
      count: Number(segment?.count),
      direction: String(segment?.direction || 'forward'),
    })),
  }));
}

export function assertCommissioningFinalWiringStatus({
  activationId,
  confirmation,
  status,
  flow,
  expectedWiring,
} = {}) {
  const fail = detail => {
    throw new Error(`Final wiring read-back did not match the confirmed Studio project: ${detail}`);
  };
  if (!activationId || confirmation?.state !== 'known-good' || confirmation?.activationId !== activationId) {
    fail('the confirm response did not belong to the active wiring transaction');
  }
  if (status?.app !== 'Lightweaver' || status?.state !== 'known-good' || status?.activationId) {
    fail('the independent GET did not return a final known-good Lightweaver status');
  }
  if (status.cardId !== flow?.expectedCard?.id
    || status.firmwareVersion !== flow?.expectedCard?.firmwareVersion
    || status.buildId !== flow?.expectedCard?.buildId) {
    fail('card or firmware identity changed');
  }
  if (status.projectRevision !== flow?.project?.revision
    || status.projectFingerprint !== flow?.project?.fingerprint) {
    fail('project revision or project fingerprint changed');
  }
  if (!expectedWiring || status.wiringRevision !== expectedWiring.wiringRevision
    || status.wiringDigest !== expectedWiring.wiringDigest) {
    fail('wiring revision or digest changed');
  }
  if (status.ledType !== expectedWiring.ledType) fail('LED protocol changed');
  if (status.colorOrder !== expectedWiring.colorOrder) fail('LED color order changed');
  if (status.maxMilliamps !== expectedWiring.maxMilliamps) fail('aggregate current limit changed');
  if (JSON.stringify(finalOutputs(status.outputs)) !== JSON.stringify(finalOutputs(expectedWiring.outputs))) {
    fail('physical outputs changed');
  }
  return true;
}

function commissioningMarkerFrame(snapshot = {}) {
  const strips = snapshot.layout?.strips || [];
  let compiled = null;
  if (snapshot.layout?.wiring) {
    try { compiled = compileWiring({ wiring: snapshot.layout.wiring, strips }); }
    catch { compiled = null; }
  }
  const fallbackCount = strips.reduce((sum, strip) => sum + Math.max(0, Number(strip.pixelCount ?? strip.pixels?.length ?? 0)), 0);
  const outputs = compiled?.ok && compiled.outputs.length
    ? compiled.outputs
    : fallbackCount > 0 ? [{ start: 0, count: fallbackCount }] : [];
  const totalPixels = compiled?.ok && compiled.totalPixels > 0 ? compiled.totalPixels : fallbackCount;
  const frame = Array.from({ length: totalPixels }, () => '001A00');
  for (const output of outputs) {
    const start = Math.max(0, Number(output.start) || 0);
    const end = Math.min(frame.length, start + Math.max(0, Number(output.count ?? output.pixels) || 0));
    if (start >= end) continue;
    if (end - start === 1) frame[start] = '1A001A';
    else {
      frame[start] = '00001A';
      frame[end - 1] = '1A0000';
    }
  }
  return frame;
}

export function CardCommissioningSteps({ stage = 'connect-card', onSelect, disabled = false }) {
  const activeIndex = Math.max(0, CARD_COMMISSIONING_STAGES.indexOf(stage));
  return (
    <ol className="card-commissioning-steps" aria-label="Card setup progress">
      {CARD_COMMISSIONING_STAGES.map((id, index) => (
        <li key={id} className={index < activeIndex ? 'complete' : index === activeIndex ? 'active' : ''}>
          <button
            type="button"
            aria-label={STAGE_LABELS[id]}
            aria-current={index === activeIndex ? 'step' : undefined}
            disabled={disabled}
            onClick={() => onSelect?.(id)}
          >
            <span aria-hidden="true">{index < activeIndex ? '✓' : index + 1}</span>
            {STAGE_LABELS[id]}
          </button>
        </li>
      ))}
    </ol>
  );
}

// A once-a-second clock, running only while something on screen is actually
// counting. The setup-hotspot wait is the only such thing, and it has to tick:
// a countdown rendered once at mount is a number the owner watches not change,
// which is worse than no countdown at all. `until` stops the interval once the
// last phase boundary is behind us, so a panel left open on this step does not
// re-render forever to say the same sentence.
function useSecondTick(active, until = Infinity) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    const start = Date.now();
    setNow(start);
    if (start >= until) return undefined;
    const timer = window.setInterval(() => {
      const tick = Date.now();
      setNow(tick);
      if (tick >= until) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [active, until]);
  return now;
}

function identityMessage(reason, expected = {}, actual = {}) {
  if (reason === 'wrong-card') return `Studio expected ${expected.id}, but ${actual.id || 'another card'} answered. Reconnect the installed card.`;
  if (reason === 'wrong-firmware-version') return `Studio expected firmware ${expected.firmwareVersion}, but the card reports ${actual.firmwareVersion || 'no version'}.`;
  if (reason === 'wrong-firmware-build') return 'The card firmware build does not match the build verified during installation.';
  if (reason === 'stale-boot') return 'The card is still reporting the boot from before installation. Wait for it to restart, then reconnect.';
  return 'Reconnect the installed card so Studio can verify its identity and firmware.';
}

function interruptedStationIp(wifi) {
  return wifi?.transport === 'station'
    && (wifi.transition === 'station' && wifi.transitionPending === false || wifi.transition === 'handoff-ready')
    && wifi.networkBindingsPending !== true && wifi.joinFailed !== true
    ? usableCardStationIp(wifi.stationIp) : '';
}

export function CardCommissioningPanel({
  result = null,
  link = {},
  onReconnect,
  onComplete,
  onSelectStage,
  viewStage = '',
  interruptedUsbRecovery = null,
  usbInspectionReleasedForSetup = false,
  openSetupCard = connectCardLink,
  pushProject = pushConfigToCard,
  readProjectEvidence = readCardProjectEvidence,
  readCandidateEvidence = readCardWiringCandidateEvidence,
}) {
  const { projectLifecycle, serializeProject, markProjectInstalled } = useProject();
  const projectAuthorityRef = useRef(null);
  projectAuthorityRef.current = {
    generation: projectLifecycle.generation,
    revision: projectLifecycle.editedRevision,
    restored: projectLifecycle.restored,
    serializeProject,
  };
  const markCommissioningProjectInstalled = (sourceFlow, installation, requestedGeneration) => {
    const current = projectAuthorityRef.current;
    if (current.generation !== requestedGeneration || !commissioningFlowMatchesProject(sourceFlow, {
      project: current.serializeProject(),
      revision: current.revision,
      generation: current.generation,
      restored: current.restored,
    })) return false;
    markProjectInstalled({
      ...installation,
      revision: current.revision,
      generation: requestedGeneration,
    });
    return true;
  };
  const [initialState] = useState(() => inspectCardCommissioning());
  const [flow, setFlow] = useState(initialState.flow);
  const [restoreState, setRestoreState] = useState('idle');
  const [inspectionRetry, setInspectionRetry] = useState(0);
  const [detection, setDetection] = useState({ state: 'idle' });
  const [lightCheckState, setLightCheckState] = useState('idle');
  const [lightTraceActive, setLightTraceActive] = useState(false);
  const [candidateVerdict, setCandidateVerdict] = useState(null);
  const [lightCheckNotice, setLightCheckNotice] = useState('');
  const [bridgeHandoffStatus, setBridgeHandoffStatus] = useState(null);
  const [setupReach, setSetupReach] = useState({ state: 'idle' });
  const [autoReconnect, setAutoReconnect] = useState({ state: 'idle', attempts: 0, host: '' });
  const [manualReconnectState, setManualReconnectState] = useState('idle');
  const [knownCardIp, setKnownCardIp] = useState('');
  // An inconclusive restart follows the safe setup-network path first. The
  // already-on-LAN route remains a secondary recovery instead of asking the
  // owner to diagnose which boot path the card took.
  const markerSessionRef = useRef(null);
  const markerTimeoutRef = useRef(null);
  const markerMountedRef = useRef(false);
  const acknowledgementPersistenceRef = useRef('');
  const autoReconnectAttemptRef = useRef('');
  const reconnectContextRef = useRef(null);
  const autoReconcileRef = useRef('');
  const manualReconnectTimerRef = useRef(null);
  const restoreFnRef = useRef(async () => {});
  const activeFlowIdRef = useRef(initialState.flow?.flowId || '');
  const handoffFlowIdRef = useRef('');
  const [failure, setFailure] = useState(initialState.error === 'corrupt'
    ? 'Saved card setup data is corrupt. Nothing was changed; restart the exact setup.'
    : initialState.error === 'invalid-lease'
      ? 'A saved card restore claim was invalid or stale and has been cleared. Verify the same card, then retry.'
    : '');
  const hasAuthoritativePendingWiring = Boolean(
    flow?.project?.pendingWiring
    && flow.project.wiringEvidenceState !== 'legacy-inconclusive',
  );

  // `updatedAt` is stamped by completeCardInstall / returnCardToSetupNetworkPath
  // at the moment the card was left broadcasting its setup hotspot, and nothing
  // rewrites it while `setup-required` holds — so it is the honest start of the
  // owner's wait for that network to show up in their Wi-Fi list. Tick only
  // during that state; every other screen here is event-driven.
  const awaitingSetupHotspot = flow?.stage === 'set-up-card' && flow?.networkState === 'setup-required';
  // Past the last boundary the wording is fixed, so there is nothing left to
  // count and the clock can stop.
  const hotspotWaitEndsAt = Number(flow?.updatedAt) > 0
    ? Number(flow.updatedAt) + SETUP_HOTSPOT_RESCAN_MS + 1000
    : 0;
  const hotspotNow = useSecondTick(awaitingSetupHotspot, hotspotWaitEndsAt);

  useEffect(() => {
    const sync = () => {
      const state = inspectCardCommissioning();
      setFlow(state.flow);
      if (state.error === 'corrupt') setFailure('Saved card setup data is corrupt. Nothing was changed; restart the exact setup.');
      if (state.error === 'invalid-lease') setFailure('A saved card restore claim was invalid or stale and has been cleared. Verify the same card, then retry.');
    };
    window.addEventListener('storage', sync);
    window.addEventListener(CARD_COMMISSIONING_CHANGED_EVENT, sync);
    return () => {
      window.removeEventListener('storage', sync);
      window.removeEventListener(CARD_COMMISSIONING_CHANGED_EVENT, sync);
    };
  }, []);

  useEffect(() => {
    markerMountedRef.current = true;
    return () => {
      markerMountedRef.current = false;
      if (markerTimeoutRef.current != null) window.clearTimeout(markerTimeoutRef.current);
      markerTimeoutRef.current = null;
      const session = markerSessionRef.current;
      markerSessionRef.current = null;
      if (session) void session.stop().catch(() => {});
      if (manualReconnectTimerRef.current != null) window.clearTimeout(manualReconnectTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!flow?.cardAcknowledgedAt || manualReconnectTimerRef.current == null) return;
    window.clearTimeout(manualReconnectTimerRef.current);
    manualReconnectTimerRef.current = null;
    setManualReconnectState('idle');
  }, [flow?.cardAcknowledgedAt]);

  useEffect(() => {
    const flowId = flow?.flowId || '';
    const previousFlowId = handoffFlowIdRef.current;
    if (previousFlowId && previousFlowId !== flowId) {
      cancelCardWifiHandoff(previousFlowId);
      clearCardBridgeHandoff(previousFlowId);
    }
    handoffFlowIdRef.current = flowId;
    activeFlowIdRef.current = flowId;
    acknowledgementPersistenceRef.current = '';
    if (flowId && flow?.stage === 'set-up-card') restoreCardWifiHandoff(flowId);
    return () => {
      if (flowId) suspendCardWifiHandoff(flowId);
      if (activeFlowIdRef.current === flowId) activeFlowIdRef.current = '';
      acknowledgementPersistenceRef.current = '';
    };
  }, [flow?.flowId, flow?.stage]);

  useEffect(() => {
    setBridgeHandoffStatus(previous => (
      previous?.flowId && previous.flowId !== flow?.flowId ? null : previous
    ));
  }, [flow?.flowId]);

  // Opening the setup tab used to be fire-and-forget: the only failure Studio
  // could report was a blocked popup. If the tab opened but the card never
  // answered — wrong network joined, hotspot already gone — the owner just
  // watched an untitled tab spin while Studio said nothing. This bounded watch
  // proves reachability over whichever channel this page is actually allowed to
  // use, then names the likely causes. It never touches the opened tab.
  useEffect(() => {
    if (setupReach.state !== 'checking') return undefined;
    if (setupReach.flowId !== flow?.flowId) {
      setSetupReach({ state: 'idle' });
      return undefined;
    }
    let active = true;
    let timer = null;
    const budget = Number(window.__LW_SETUP_REACH_TIMEOUT_MS_FOR_TEST__) > 0
      ? Number(window.__LW_SETUP_REACH_TIMEOUT_MS_FOR_TEST__)
      : SETUP_CARD_REACH_TIMEOUT_MS;
    const deadline = setupReach.startedAt + budget;
    const watchedHost = setupReach.host || SETUP_CARD_HOST;
    const probe = async () => {
      if (!active) return;
      let reached = false;
      try {
        // readCardStatusEnvelope picks the only channel this page is allowed to
        // use: a direct GET on http/file pages, and the opened bridge tab's
        // postMessage handshake on HTTPS, where fetching http://192.168.4.1
        // would be blocked as mixed content.
        // transport: n/a (no link exists yet for this not-yet-commissioned card; the omission is what makes the https guess route through the just-opened bridge tab, which is the intended channel here)
        const status = await readCardStatusEnvelope({
          host: watchedHost,
          timeoutMs: Math.min(SETUP_CARD_REACH_REQUEST_TIMEOUT_MS, budget),
        });
        reached = Boolean(status);
      } catch { reached = false; }
      if (!active) return;
      if (reached) { setSetupReach({ state: 'reached' }); return; }
      if (Date.now() >= deadline) { setSetupReach({ state: 'unreachable' }); return; }
      timer = window.setTimeout(probe, Math.min(SETUP_CARD_REACH_INTERVAL_MS, budget));
    };
    void probe();
    return () => { active = false; if (timer != null) window.clearTimeout(timer); };
  }, [flow?.flowId, setupReach]);

  // Any independent proof the card answered settles the watch, so the parallel
  // handoff poll or a card that has already moved to the gallery network never
  // leaves a stale "could not reach" alert on screen.
  useEffect(() => {
    if (setupReach.state === 'idle' || setupReach.state === 'reached') return;
    if (bridgeHandoffStatus?.status
      || flow?.cardAcknowledgedAt
      || ['found', 'return-to-gallery'].includes(detection.state)) {
      setSetupReach({ state: 'reached' });
    }
  }, [bridgeHandoffStatus, detection.state, flow?.cardAcknowledgedAt, setupReach.state]);

  useEffect(() => {
    if (result?.status !== 'awaiting-card-acknowledgement') return;
    void (async () => { try {
      let current = readCardCommissioning({ flowId: result.flowId });
      if (!current) throw new Error('This Bridge result has no matching saved setup in this browser profile. It was not applied; restart that exact setup.');
      if (current.source !== 'native-bridge') throw new Error('This Bridge result belongs to a different card setup attempt. Return to the setup that started it.');
      if (current.stage === 'install-safely') {
        current = completeCardInstall(current, result);
        await writeCardCommissioning(current);
      }
      setFlow(current);
      setFailure('');
    } catch (error) {
      setFailure(error?.message || 'Studio could not resume this card setup result.');
    } })();
  }, [result]);

  const cardAcknowledgement = useMemo(() => {
    if (!flow || flow.stage !== 'set-up-card') return null;
    return selectCommissioningCardAcknowledgement(flow, link, {
      requireFreshBridgeStatus: usbInspectionReleasedForSetup,
      bridgeStatus: bridgeHandoffStatus,
      bridgeState: getCardBridgeState(),
    });
  }, [flow, link, bridgeHandoffStatus, usbInspectionReleasedForSetup]);

  const interruptedInstallEvidence = useMemo(() => {
    const verifiedBlankCard = (link?.state === 'connected-bridge' || link?.state === 'connected-direct')
      && link?.cardBlank === true
      && Boolean(link?.validatedBootId);
    if (!flow || flow.stage !== 'install-safely' || flow.source !== 'web-serial' || !link?.card?.id
      || (!isCardLinkConnected(link) && !verifiedBlankCard)) return null;
    return resumeInstalledCardAfterInterruption(flow, { ...link.card, bootId: link.validatedBootId }, {
      stationIp: interruptedStationIp(link.readiness?.wifi),
    });
  }, [flow, link]);

  const restorePreflight = useMemo(() => {
    if (!flow?.cardAcknowledgedAt) return { ok: false, reason: 'checking-card' };
    const initialConfigAuthority = commissioningInitialConfigAuthority(flow, link);
    if (!isCardLinkConnected(link) && !initialConfigAuthority) return { ok: false, reason: 'checking-card' };
    return preflightCardCommissioningMutation(flow, link.readiness, {
      allowInitialConfig: initialConfigAuthority,
    });
  }, [flow, link]);

  useEffect(() => {
    const verifiedBlankCard = (link?.state === 'connected-bridge' || link?.state === 'connected-direct')
      && link.cardBlank === true && Boolean(link.validatedBootId);
    if (flow?.operation !== 'inspect-card' || flow.stage !== 'set-up-card'
      || !flow.cardAcknowledgedAt || restoreState === 'working'
      || (!isCardLinkConnected(link) && !verifiedBlankCard)
      || !link?.validatedBootId || !link?.host) return undefined;
    if (flow.stationHost && link.host !== flow.stationHost) return undefined;
    let active = true;
    void (async () => {
      try {
        if (readCardRestorationLease(flow)) return;
        const status = await readCardStatusEnvelope({
          host: link.host, transport: link.transport, timeoutMs: 3000,
        });
        if (!active || readCardRestorationLease(flow)
          || readCardCommissioning({ flowId: flow.flowId })?.operation !== 'inspect-card'
          || status?.cardId !== flow.expectedCard?.id
          || status.firmwareVersion !== flow.expectedCard.firmwareVersion
          || status.buildId !== flow.expectedCard.buildId
          || Number(status.buildNumber) !== Number(flow.installTarget?.buildNumber)
          || status.bootId !== link.validatedBootId) return;
        const readiness = classifyCardReadiness(status, { expectedCard: flow.expectedCard });
        if (!['blank', 'connected'].includes(readiness.state)) return;
        const wiring = await getCardWiringStatus({ host: link.host, transport: link.transport, timeoutMs: 3000 });
        if (!active || readCardRestorationLease(flow)) return;
        if (wiring.app !== 'Lightweaver' || wiring.cardId !== flow.expectedCard.id
          || wiring.firmwareVersion !== flow.expectedCard.firmwareVersion
          || wiring.buildId !== flow.expectedCard.buildId
          || Number(wiring.raw?.buildNumber) !== Number(flow.installTarget?.buildNumber)) {
          setFailure('The wiring check did not prove this exact card and firmware. Reconnect this card, then retry its setup check.');
          return;
        }
        if (wiring.hasCandidate || ['staged', 'testing'].includes(wiring.state)) {
          setFailure('A previous restore staged a wiring change on this card. It has not been confirmed. Resolve that staged change for this exact card before starting strip discovery; Studio will not resend the project.');
          return;
        }
        if ((readiness.state === 'blank' && wiring.state !== 'factory')
          || (readiness.state === 'connected' && wiring.state !== 'known-good')) return;
        const priorAttempt = readCardRestorationAttempt(flow);
        if (priorAttempt && (readiness.state !== 'blank' || status.configValid !== false
          || !Array.isArray(status.outputs) || status.outputs.length !== 0
          || status.projectId || status.projectFingerprint || Number(status.projectRevision) !== 0)) return;
        setFailure('');
        const startingRoute = window.location.hash;
        await clearCardCommissioning({ flowId: flow.flowId });
        // Clearing this flow notifies subscribers and unmounts this panel. Its
        // own cleanup must not cancel the route that exact readback authorized.
        if (window.location.hash !== startingRoute || readCardCommissioning({ flowId: flow.flowId })) return;
        if (readiness.state === 'blank') window.location.hash = `#${STRIP_DISCOVERY_ROUTE}`;
        else onComplete?.();
      } catch {
        if (active) setFailure('Studio could not finish the exact card and wiring check. Reconnect this card, then retry. The saved setup was kept.');
      }
    })();
    return () => { active = false; };
  }, [flow, link, onComplete, restoreState, inspectionRetry]);

  const reconnectHost = commissioningReconnectHost(flow, link, {
    storedHost: readStoredCardHost(),
    history: readStoredCardHostHistory(),
    pairedAddress: readPersistedCardIdentity()?.id === flow?.expectedCard?.id
      ? readPersistedCardIdentity()?.address : '',
  });
  reconnectContextRef.current = {
    flow,
    link,
    setupReach: setupReach.state,
    usbInspectionReleasedForSetup,
    bridgeHandoffStatus,
    storedHost: readStoredCardHost(),
    history: readStoredCardHostHistory(),
    onReconnect,
  };
  const publicStudio = !canPushDirectlyToCard();
  // The one thing Studio may still finish by itself. A restoration ATTEMPT is
  // recorded durably before the config is posted, so when one exists the card
  // has already been written to and the only work left is reading back what
  // landed — restore() takes its prior-attempt path, which posts nothing. That
  // is the recovery for a response lost to a reload, and leaving it to a
  // button would strand an owner whose card already holds the project on a
  // screen whose only action would write it a second time.
  //
  // The FIRST write is not this. It spends the one-shot blank-card authority,
  // so it waits for the owner (Adrian's call, 2026-08-31: better to confirm).
  const reconcileRestoreOnly = Boolean(
    flow?.cardAcknowledgedAt
    && flow.operation !== 'inspect-card'
    && restorePreflight.ok
    && restoreState === 'idle'
    && readCardRestorationAttempt(flow),
  );

  const lightCheckPreflight = useMemo(() => {
    if (flow?.stage !== 'check-lights' || !flow.cardAcknowledgedAt) return { ok: false, reason: 'checking-card' };
    if (flow.project.pendingActivationId && lightCheckState === 'testing') {
      const current = getCardLinkState();
      const fresh = Boolean(candidateVerdict
        && candidateVerdict.activationId === flow.project.pendingActivationId
        && candidateVerdict.host === current.host
        && candidateVerdict.bootId === current.validatedBootId
        && candidateVerdict.generation === current.operationGeneration
        && Date.now() - candidateVerdict.verifiedAt < 3000);
      return {
        ok: fresh && candidateVerdict.confirm,
        rollbackOk: fresh && candidateVerdict.rollback,
        reason: 'candidate-not-verified',
      };
    }
    if (!isCardLinkConnected(link) || !link.validatedBootId) return { ok: false, reason: 'checking-card' };
    return preflightCardCommissioningMutation(flow, link.readiness);
  }, [flow, link, lightCheckState, candidateVerdict]);

  useEffect(() => {
    if (flow?.stage !== 'check-lights' || lightCheckState !== 'testing'
      || !flow.project.pendingActivationId) {
      setCandidateVerdict(null);
      return undefined;
    }
    let disposed = false;
    const verify = async () => {
      const observed = getCardLinkState();
      if (!observed.host || !observed.validatedBootId) {
        if (!disposed) setCandidateVerdict(null);
        return;
      }
      try {
        const [status, wiring] = await Promise.all([
          readCardStatusEnvelope({ host: observed.host, transport: observed.transport, timeoutMs: 3000 }),
          getCardWiringStatus({ host: observed.host, transport: observed.transport, timeoutMs: 3000 }),
        ]);
        const current = getCardLinkState();
        const exact = current.host === observed.host
          && current.validatedBootId === observed.validatedBootId
          && current.operationGeneration === observed.operationGeneration
          && preflightCardCommissioningWiringVerdict(flow, status, wiring, observed.validatedBootId, { mutation: 'wiring-rollback' }).ok;
        if (!disposed) setCandidateVerdict(exact ? {
          confirm: preflightCardCommissioningWiringVerdict(flow, status, wiring, observed.validatedBootId).ok,
          rollback: true,
          activationId: flow.project.pendingActivationId,
          host: observed.host,
          bootId: observed.validatedBootId,
          generation: observed.operationGeneration,
          verifiedAt: Date.now(),
        } : null);
      } catch {
        if (!disposed) setCandidateVerdict(null);
      }
    };
    void verify();
    const timer = window.setInterval(() => { void verify(); }, 1500);
    return () => { disposed = true; window.clearInterval(timer); };
  }, [flow, lightCheckState, hasAuthoritativePendingWiring]);

  useEffect(() => {
    if (!interruptedInstallEvidence?.ok) return;
    void (async () => { try {
      await writeCardCommissioning(interruptedInstallEvidence.flow);
      setFlow(interruptedInstallEvidence.flow);
    } catch (error) { setFailure(`Card setup could not be saved: ${error?.message || String(error)}`); } })();
  }, [interruptedInstallEvidence]);

  // A browser can find the installed runtime before a pairing exists. Read
  // its status for this commissioning flow without giving it command access.
  const discoveredInstallId = Boolean(interruptedUsbRecovery) && flow?.stage === 'install-safely'
    && link?.reason === 'found-unpaired' ? link.discoveredCard?.id : '';
  useEffect(() => {
    if (!discoveredInstallId || !flow?.installTarget || !link.host) return undefined;
    const { host, transport, bridgeLifecycle } = link;
    let active = true;
    void (async () => {
      try {
        const status = await readCardStatusEnvelope({ host, transport, timeoutMs: 4000 });
        const current = getCardLinkState();
        const currentFlow = readCardCommissioning({ flowId: flow.flowId });
        if (!active || current.discoveredCard?.id !== discoveredInstallId
          || current.host !== host || current.transport !== transport
          || current.bridgeLifecycle !== bridgeLifecycle || currentFlow?.stage !== 'install-safely') return;
        const observed = classifyCardReadiness(status, { expectedCard: flow.installTarget });
        const stationIp = interruptedStationIp(status.wifi);
        const resumed = resumeInstalledCardAfterInterruption(currentFlow, status, { stationIp });
        if (!resumed.ok) {
          setFailure(identityMessage(resumed.reason, currentFlow.installTarget, { id: status.cardId, ...status }));
          return;
        }
        if (!stationIp || !observed.bootId || !(observed.connected || observed.state === 'blank')
          || (currentFlow.installTarget.buildNumber != null
            && Number(status.buildNumber) !== currentFlow.installTarget.buildNumber)) {
          setFailure('Studio found the card page but could not verify the installed build on Wi-Fi. Check this computer’s network and reconnect.');
          return;
        }
        if (!await writeCardCommissioning(resumed.flow)) throw new Error('setup progress could not be saved');
        if (active) {
          setFailure('');
          setFlow(resumed.flow);
        }
      } catch {
        if (active) setFailure('Studio could not verify the card on Wi-Fi. Confirm this computer is on the card’s network, then reconnect.');
      }
    })();
    return () => { active = false; };
  }, [discoveredInstallId, flow, link.host, link.transport, link.bridgeLifecycle]);

  useEffect(() => {
    if (!cardAcknowledgement?.ok || flow?.cardAcknowledgedAt) return;
    const acknowledgementFlowId = flow?.flowId || '';
    const persistenceKey = `${acknowledgementFlowId}:${cardAcknowledgement.flow?.updatedAt || ''}`;
    if (!acknowledgementFlowId || acknowledgementPersistenceRef.current === persistenceKey) return;
    acknowledgementPersistenceRef.current = persistenceKey;
    void (async () => { try {
      await writeCardCommissioning(cardAcknowledgement.flow);
      if (activeFlowIdRef.current === acknowledgementFlowId) setFlow(cardAcknowledgement.flow);
    } catch (error) {
      if (activeFlowIdRef.current === acknowledgementFlowId) {
        setFailure(`Card setup could not be saved: ${error?.message || String(error)}`);
      }
    } finally {
      if (acknowledgementPersistenceRef.current === persistenceKey) acknowledgementPersistenceRef.current = '';
    } })();
  }, [cardAcknowledgement, flow?.cardAcknowledgedAt, flow?.flowId]);

  useEffect(() => {
    if (canPushDirectlyToCard()) return undefined;
    const trackedPageOpen = hasCardBridge();
    const bridge = getCardBridgeState();
    const setupApPageOpen = trackedPageOpen && bridge.verified && bridge.host === SETUP_CARD_HOST;
    const initial = planCommissioningReconnectAttempt(flow, link, {
      setupReach: setupReach.state,
      usbInspectionReleasedForSetup,
      setupApPageOpen,
      stationPageOpen: trackedPageOpen && bridge.host === flow?.stationHost,
      freshSetupApStatus: setupApPageOpen
        ? selectCurrentCommissioningBridgeStatus(flow, bridgeHandoffStatus, bridge) : null,
      storedHost: readStoredCardHost(),
      history: readStoredCardHostHistory(),
      attempt: 0,
    });
    if (initial.state === 'inactive' || initial.state === 'connected') return undefined;
    const key = `${flow?.flowId || ''}:${flow?.networkState || ''}`;
    if (autoReconnectAttemptRef.current === key) return undefined;
    autoReconnectAttemptRef.current = key;
    let active = true;
    const reconnectWait = new AbortController();
    let timer = null;
    let attempt = 0;
    const startedAt = Date.now();
    const next = async () => {
      if (!active) return;
      const current = reconnectContextRef.current || {};
      // Read the live bridge before navigation: React's last link render can
      // predate a handoff accepted synchronously by the station status reader.
      const trackedPageOpen = hasCardBridge();
      const bridge = getCardBridgeState();
      const currentLink = bridge.handoffCorrelation
        ? { ...current.link, host: bridge.host, handoffFlowId: bridge.handoffFlowId, handoffCorrelation: bridge.handoffCorrelation }
        : current.link;
      const currentSetupApPageOpen = trackedPageOpen && bridge.verified && bridge.host === SETUP_CARD_HOST;
      const plan = planCommissioningReconnectAttempt(current.flow, currentLink, {
        setupReach: current.setupReach,
        usbInspectionReleasedForSetup: current.usbInspectionReleasedForSetup,
        setupApPageOpen: currentSetupApPageOpen,
        stationPageOpen: trackedPageOpen && bridge.host === current.flow?.stationHost,
        freshSetupApStatus: currentSetupApPageOpen
          ? selectCurrentCommissioningBridgeStatus(current.flow, current.bridgeHandoffStatus, bridge) : null,
        storedHost: current.storedHost,
        history: current.history,
        attempt,
        startedAt,
      });
      if (plan.state === 'connected' || plan.state === 'inactive') {
        setAutoReconnect({ state: plan.state, attempts: plan.attempts, host: '' });
        return;
      }
      if (plan.state === 'exhausted') {
        setAutoReconnect({ state: 'exhausted', attempts: plan.attempts, host: '' });
        return;
      }
      setAutoReconnect({ state: 'trying', attempts: plan.nextAttempt, host: plan.host });
      await waitForCommissioningReconnect(() => current.onReconnect?.(plan.host), {
        timeoutMs: Math.min(4000, Math.max(0, startedAt + 30000 - Date.now())),
        signal: reconnectWait.signal,
      });
      if (!active) return;
      attempt = plan.nextAttempt;
      timer = window.setTimeout(next, Math.min(3500, Math.max(0, startedAt + 30000 - Date.now())));
    };
    void next();
    return () => {
      active = false;
      reconnectWait.abort();
      if (timer != null) window.clearTimeout(timer);
      if (autoReconnectAttemptRef.current === key) autoReconnectAttemptRef.current = '';
    };
  }, [bridgeHandoffStatus, flow?.flowId, flow?.networkState, setupReach.state, usbInspectionReleasedForSetup]);

  // Read back a write that already happened; never start a new one. See
  // reconcileRestoreOnly above.
  useEffect(() => {
    if (!reconcileRestoreOnly || !flow?.flowId) return;
    if (autoReconcileRef.current === flow.flowId) return;
    autoReconcileRef.current = flow.flowId;
    void restoreFnRef.current();
  }, [reconcileRestoreOnly, flow?.flowId]);

  useEffect(() => {
    if (
      !flow
      || flow.stage !== 'set-up-card'
      || flow.cardAcknowledgedAt
      || !['setup-joined', 'station-detected'].includes(flow.networkState)
      || canPushDirectlyToCard()
      || (detection.state === 'return-to-gallery' && flow.operation !== 'inspect-card')
    ) return undefined;
    let active = true;
    let timer = null;
    const poll = async () => {
      try {
        const bridge = getCardBridgeState();
        const host = bridge.open && bridge.verified && bridge.host === SETUP_CARD_HOST
          ? SETUP_CARD_HOST
          : flow.networkState === 'station-detected' ? flow.stationHost : SETUP_CARD_HOST;
        const status = await sendCardBridgeRequest('status', { cache: 'no-store', nonce: Date.now() }, {
          host, timeoutMs: 3000, retryOnTimeout: false,
        });
        const currentBridge = getCardBridgeState();
        // sendCardBridgeRequest rejects a reply from a replaced page. Use the
        // lifecycle at its resolved response: opening the page can legitimately
        // advance it while this poll is in flight.
        if (active && currentBridge.host === host && currentBridge.open && currentBridge.verified) {
          setBridgeHandoffStatus({ flowId: flow.flowId, host, lifecycle: currentBridge.lifecycle, status });
        }
        if (active) {
          timer = window.setTimeout(poll, 2500);
        }
      } catch {
        if (active) timer = window.setTimeout(poll, 2500);
      }
    };
    void poll();
    return () => { active = false; if (timer != null) window.clearTimeout(timer); };
  }, [detection.state, flow]);

  // HTTPS cannot fetch the card's HTTP status directly. The tracked AP card
  // page supplies the complete status envelope over postMessage; exact
  // handoff-ready evidence retargets that same WindowProxy to the correlated
  // station address and leaves the setup flow in one explicit network-switch
  // state until final station truth arrives.
  useEffect(() => {
    if (
      !flow
      || flow.stage !== 'set-up-card'
      || flow.cardAcknowledgedAt
      || !(link?.readiness || bridgeHandoffStatus?.status)
    ) return;
    const bridge = getCardBridgeState();
    const existing = bridge.handoffCorrelation;
    const expectedCard = flow.expectedCard;
    if (bridgeHandoffStatus && bridgeHandoffStatus.flowId !== flow.flowId) return;
    // Once this exact flow has attempted its one acknowledgement, mounting a
    // different Studio section must not replay the AP -> station navigation.
    // Recovery from that point is status-only (and a real reload goes through
    // restoreCardWifiHandoff above); the explicit retry button remains the
    // user's bounded way to navigate the retained WindowProxy again.
    if (existing
      && bridge.handoffFlowId === flow.flowId
      && (link?.handoffAckAttempted || link?.handoffStationVerified)) {
      setDetection(previous => (
        previous.state === 'return-to-gallery'
          ? previous
          : { state: 'return-to-gallery', correlation: existing, retryable: true }
      ));
      return;
    }
    // A saved link envelope may belong to the prior boot. After USB inspection
    // only a fresh card-page response can initiate a new handoff. On an
    // ordinary install a link already validated on this exact bridge lifecycle
    // is also fresh authority; this preserves the station-detected path.
    const bridgeStatus = [SETUP_CARD_HOST, flow.stationHost].includes(bridge.host)
      ? selectCurrentCommissioningBridgeStatus(flow, bridgeHandoffStatus, bridge) : null;
    const linkedStatus = !usbInspectionReleasedForSetup
      && link?.state === 'connected-bridge'
      && link?.host === bridge.host
      && link?.bridgeLifecycle === bridge.lifecycle
      && link?.validatedBootId === link?.readiness?.bootId
      ? link.readiness : null;
    const status = bridgeStatus || linkedStatus;
    if (!status) return;
    let correlation = existing;
    if (!correlation) {
      correlation = acceptWifiHandoff({
        status,
        expectedCard,
        expectedBootId: status.bootId,
        lastGeneration: 0,
      });
    }
    if (!correlation
      || correlation.expectedCardId !== expectedCard?.id
      || correlation.expectedFirmwareVersion !== expectedCard?.firmwareVersion
      || correlation.expectedBuildId !== expectedCard?.buildId) return;
    const retargeted = retargetCardBridge(correlation.host, correlation, { flowId: flow.flowId });
    const lifecycle = getCardBridgeState().lifecycle;
    getSharedCardLink().dispatch({
      type: 'wifi-handoff-retargeted', host: correlation.host,
      correlation, flowId: flow.flowId, bridgeLifecycle: lifecycle,
    });
    setFailure(retargeted.ok ? '' : 'The card page could not move to the verified gallery-network address. Return to gallery WiFi, then retry this same card page.');
    setDetection({
      state: 'return-to-gallery', correlation,
      retryable: retargeted.retryable !== false,
    });
  }, [bridgeHandoffStatus, flow, link?.readiness, usbInspectionReleasedForSetup]);

  // Reality-driven auto-advance: while the wizard is waiting for the card to
  // rejoin home WiFi (stage 'set-up-card', not yet acknowledged), poll the LAN
  // for the EXPECTED card by identity. Once it answers /api/status in station
  // transport, advance the same verified acknowledge transition the manual
  // button uses — no click required. Only runs on http/file pages that can
  // actually reach the card; on HTTPS the bridge/link path stays the only route.
  const expectedCardId = flow?.stage === 'set-up-card' ? flow.expectedCard?.id : '';
  const reconnectHosts = commissioningReconnectHosts(flow, link, {
    storedHost: readStoredCardHost(),
    history: readStoredCardHostHistory(),
    pairedAddress: readPersistedCardIdentity()?.id === flow?.expectedCard?.id
      ? readPersistedCardIdentity()?.address : '',
  });
  const pollHost = reconnectHosts[0];
  useEffect(() => {
    if (!expectedCardId || flow?.cardAcknowledgedAt) {
      setDetection(prev => (prev.state === 'idle' ? prev : { state: 'idle' }));
      return undefined;
    }
    if (!canPushDirectlyToCard()) return undefined;
    const initialPlan = planCommissioningReconnectAttempt(flow, link, {
        direct: true,
      setupReach: setupReach.state,
      storedHost: readStoredCardHost(),
      history: readStoredCardHostHistory(),
      attempt: 0,
    });
    if (initialPlan.state === 'inactive' || initialPlan.state === 'connected') return undefined;
    let active = true;
    let timer = null;
    let attempts = 0;
    const startedAt = Date.now();
    const flowId = flow.flowId;
    setDetection(prev => (prev.state === 'found' ? prev : { state: 'searching' }));
    const poll = async () => {
      if (!active) return;
      const plan = planCommissioningReconnectAttempt(flow, link, {
        direct: true,
        setupReach: setupReach.state,
        storedHost: readStoredCardHost(),
        history: readStoredCardHostHistory(),
        attempt: attempts,
        startedAt,
      });
      if (plan.state === 'connected' || plan.state === 'inactive') return;
      if (plan.state === 'exhausted') {
        setDetection({ state: 'failed', reason: plan.reason });
        return;
      }
      let result = null;
      try {
        result = await discoverCardStatus({
          preferredHost: plan.host,
          expectedCard: { id: expectedCardId },
          timeoutMs: 1500,
          persist: true,
        });
      } catch { result = null; }
      if (!active) return;
      if (result?.connected) {
        // The poll proved THIS host reachable for the expected card (discoverCardStatus
        // gated on the expected id). Feed it into the shared card link so restore(),
        // which targets link.host, reaches the host the poll actually used rather than
        // a stale remembered address — the same connected-link guarantee the manual
        // acknowledge path gives restore. allowAdopt is safe because the reached card
        // was already identity-matched (id gate above + strict id+fw+build in
        // acknowledgeCommissionedCardFromStatus below); reportDirectCardStatus also
        // persists that identity + stored host so the passive useCardStatus feed
        // converges on it, and its own comparison gate still refuses to overwrite a
        // different persisted pairing. Only done on the acknowledge paths (where
        // restore can follow), never on an identity/firmware-rejected poll.
        const propagateProvenHost = () => reportDirectCardStatus({
          connected: true, host: result.host, status: result.status, allowAdopt: true,
        });
        // Re-read authority so we acknowledge against the freshest generation
        // (another tab or the setup-joined click may have advanced it).
        const current = readCardCommissioning({ flowId }) || flow;
        if (current?.cardAcknowledgedAt) { propagateProvenHost(); if (active) setDetection({ state: 'found' }); return; }
        const ack = acknowledgeCommissionedCardFromStatus(current, result.status);
        if (ack.ok) {
          try {
            await writeCardCommissioning(ack.flow);
            propagateProvenHost();
            if (active) { setFlow(ack.flow); setDetection({ state: 'found' }); }
            return;
          } catch { /* stale generation — listener re-syncs; retry below */ }
        }
      }
      attempts = plan.nextAttempt;
      if (active) timer = window.setTimeout(poll, 2500);
    };
    void poll();
    return () => { active = false; if (timer != null) window.clearTimeout(timer); };
  }, [expectedCardId, flow?.cardAcknowledgedAt, flow?.flowId, flow?.networkState, pollHost, setupReach.state]);

  if (!flow && lightCheckState === 'complete') return (
    <div className="card-commissioning" aria-live="polite">
      <CardCommissioningSteps stage="check-lights" onSelect={onSelectStage} />
      <h3>Light check complete</h3>
      <p>The exact temporary wiring was confirmed on the card and is now its working setup.</p>
      {onComplete && <button type="button" className="btn primary" onClick={onComplete}>Done</button>}
    </div>
  );
  if (!flow) return <div className="card-commissioning" aria-live="polite"><CardCommissioningSteps stage="connect-card" onSelect={onSelectStage} />{failure && <p className="card-connection-failure" role="alert">{failure}</p>}</div>;

  // Restore is deliberately NOT routed through cardProjectAdoption: adoption
  // is a card→Studio read (rebuild the open project from the card's own
  // readback), while this restore is a Studio→card WRITE with its own durable
  // claim registry — the opposite direction, sharing nothing worth deduping.
  const saveVerifiedRestoration = async next => {
    let reason = 'Browser storage is unavailable.';
    try {
      if (await writeCardCommissioning(next)) return;
    } catch (error) {
      reason = error?.message || reason;
      // The card result is still authoritative, but this browser cannot yet
      // resume it safely. Keep the prior-attempt record for readback retry.
    }
    const error = new Error(`The card answered with exact project evidence, but Studio could not save setup progress in this browser. ${reason} Resolve that issue, then retry Restore saved project. Studio will check the card again without sending the project twice.`);
    error.code = 'commissioning-save-failed';
    throw error;
  };
  const restore = async () => {
    const requestedGeneration = projectLifecycle.generation;
    if (restoreState === 'working' || !flow.cardAcknowledgedAt) return;
    if (!restorePreflight.ok) {
      setFailure('Checking card. Reconnect the exact installed card before restoring the saved project.');
      return;
    }
    setRestoreState('working');
    setFailure('');
    let lease = null;
    try {
      const freshStatus = await readCardStatusEnvelope({
        host: link.host,
        transport: link.transport,
        timeoutMs: 3000,
      });
      if (link.validatedBootId && freshStatus?.bootId !== link.validatedBootId) {
        throw new Error('Card restarted — verifying. Wait for Studio to finish checking it before restoring the project.');
      }
      const initialConfigAuthority = commissioningInitialConfigAuthority(flow, {
        ...link,
        cardBlank: link?.cardBlank === true || freshStatus?.mode === 'factory-flash' || freshStatus?.source === 'defaults',
      });
      const freshPreflight = preflightCardCommissioningMutation(flow, freshStatus, {
        allowInitialConfig: initialConfigAuthority,
      });
      if (!freshPreflight.ok) {
        throw new Error(freshPreflight.reason === 'wrong-card'
          ? 'Wrong card. Reconnect the exact installed card before restoring the project.'
          : freshPreflight.reason === 'wrong-firmware-version' || freshPreflight.reason === 'wrong-firmware-build'
            ? 'The connected card firmware does not match the verified installation. Update or reconnect the expected card.'
            : 'Checking card. The card is not command-ready, so Studio refused to restore the project.');
      }
      const selectedReadback = typeof window.__LW_READ_COMMISSIONING_EVIDENCE_FOR_TEST__ === 'function'
        ? window.__LW_READ_COMMISSIONING_EVIDENCE_FOR_TEST__
        : readProjectEvidence;
      const priorAttempt = readCardRestorationAttempt(flow);
      if (priorAttempt) {
        try {
          const responseReadback = await selectedReadback({ host: link.host, endpoint: '/api/firmware-info', expectedCardId: flow.expectedCard.id });
          const evidence = adaptCardRestorationReadback({ method: 'GET', endpoint: '/api/firmware-info', response: responseReadback });
          const next = markCardProjectRestored(flow, evidence);
          adoptCommissionedCardBridgeIdentity(flow.flowId);
          await saveVerifiedRestoration(next);
          markCommissioningProjectInstalled(flow, {
            cardId: flow.expectedCard.id,
            projectRevision: flow.project.revision,
            projectFingerprint: flow.project.fingerprint,
          }, requestedGeneration);
          setFlow(next);
          setRestoreState('complete');
          return;
        } catch (error) {
          if (error?.code === 'commissioning-save-failed') throw error;
        }
        if (priorAttempt.activationId) {
          try {
            const candidate = await readCandidateEvidence(priorAttempt.activationId, { host: link.host, timeoutMs: 8000 });
            const next = stageCardProjectForPhysicalCheck(flow, bindCardWiringActivationEvidence(candidate, candidate));
            adoptCommissionedCardBridgeIdentity(flow.flowId);
            await saveVerifiedRestoration(next);
            setFlow(next);
            setRestoreState('complete');
            return;
          } catch (error) {
            if (error?.code === 'commissioning-save-failed') throw error;
          }
        }
        throw new Error('A previous restore may already have reached this card, but exact independent evidence is inconclusive. Inspect or recover this setup; Studio will not send the project again automatically.');
      }
      const runtimePackage = runtimePackageFromSnapshot(flow.project.snapshot, flow.project);
      await assignProductionWiringIdentity(runtimePackage.config, {
        revision: runtimePackage.config.wiringRevision || 1,
      });
      const claim = await claimCardRestoration(flow);
      if (!claim.ok) throw new Error(claim.reason === 'restore-in-progress' ? 'This exact project restore is already running in another tab. Wait for it to finish or retry after the recovery window.' : claim.reason === 'recovery-required' ? 'A previous restore requires inspection and will not be sent again automatically.' : 'The saved setup is unavailable. Nothing was sent.');
      lease = claim.lease;
      const selectedPush = typeof window.__LW_PUSH_COMMISSIONING_PROJECT_FOR_TEST__ === 'function'
        ? window.__LW_PUSH_COMMISSIONING_PROJECT_FOR_TEST__
        : pushProject;
      const mutation = await beginCardRestorationMutation(flow, lease);
      if (!mutation.ok || !verifyCardRestorationMutation(flow, lease.id, mutation.fencingToken)) {
        throw new Error('The durable project restore claim was lost before the card mutation. Nothing was sent.');
      }
      const response = await selectedPush(runtimePackage, {
        host: link.host,
        timeoutMs: 8000,
        reboot: 'if-needed',
        allowProjectChange: true,
        allowLayoutChange: true,
        commissioningFlowId: flow.flowId,
        cardEvidence: freshStatus,
      });
      await recordCardRestorationResponse(flow, lease.id, mutation.fencingToken, response);
      const refreshedStatus = await readCardStatusEnvelope({
        host: link.host, transport: link.transport, timeoutMs: 3000,
      }).catch(() => null);
      if (refreshedStatus) {
        reportCardStatusEnvelope({ host: link.host, transport: link.transport, status: refreshedStatus });
      }
      if (response?.state === 'staged') {
        const candidateReadback = await readCandidateEvidence(response.activationId, { host: link.host, timeoutMs: 8000 });
        if (candidateReadback.wiringRevision !== runtimePackage.config.wiringRevision
          || candidateReadback.wiringDigest !== runtimePackage.config.wiringDigest
          || candidateReadback.ledType !== runtimePackage.config.led.type
          || candidateReadback.colorOrder !== runtimePackage.config.led.colorOrder
          || candidateReadback.maxMilliamps !== runtimePackage.config.led.maxMilliamps
          || JSON.stringify(finalOutputs(candidateReadback.candidateOutputs)) !== JSON.stringify(finalOutputs(runtimePackage.config.led.outputs))) {
          throw new Error('The staged wiring does not match the prepared Studio package. Inspect this exact candidate before any activation; Studio will not send it again.');
        }
        const activationEvidence = bindCardWiringActivationEvidence(response, candidateReadback);
        const next = stageCardProjectForPhysicalCheck(flow, activationEvidence);
        adoptCommissionedCardBridgeIdentity(flow.flowId);
        await saveVerifiedRestoration(next);
        setFlow(next);
        setRestoreState('complete');
        return;
      }
      if (typeof selectedReadback !== 'function') {
        throw new Error('The project was sent, but this firmware does not yet provide independent restoration read-back. Studio has not marked it restored.');
      }
      const responseReadback = await selectedReadback({
        host: link.host,
        endpoint: '/api/firmware-info',
        expectedCardId: flow.expectedCard.id,
      });
      const evidence = adaptCardRestorationReadback({
        method: 'GET', endpoint: '/api/firmware-info', response: responseReadback,
      });
      const next = markCardProjectRestored(flow, evidence);
      adoptCommissionedCardBridgeIdentity(flow.flowId);
      await saveVerifiedRestoration(next);
      markCommissioningProjectInstalled(flow, {
        cardId: flow.expectedCard.id,
        projectRevision: flow.project.revision,
        projectFingerprint: flow.project.fingerprint,
      }, requestedGeneration);
      setFlow(next);
      setRestoreState('complete');
    } catch (error) {
      setFailure(error?.message || 'Studio could not restore the saved project. Reconnect the same card and try again.');
      setRestoreState('idle');
    } finally {
      if (lease) await releaseCardRestoration(flow.flowId, lease.id).catch(() => false);
    }
  };


  const reconnecting = link?.state === 'connecting' || link?.state === 'reconnecting-bridge';
  const currentCard = link?.card || link?.discoveredCard || {};
  const displayedIdentityCheck = flow.stage === 'set-up-card' && currentCard?.id
    ? acknowledgeCommissionedCard(flow, currentCard)
    : null;
  const identityFailure = flow.stage === 'set-up-card' && !flow.cardAcknowledgedAt && displayedIdentityCheck && !displayedIdentityCheck.ok
    ? identityMessage(displayedIdentityCheck.reason, flow.expectedCard, currentCard)
    : '';

  const confirmSetupNetwork = async () => {
    setFailure('');
    try {
      const next = confirmCardSetupNetworkJoined(flow);
      await writeCardCommissioning(next);
      setFlow(next);
    } catch (error) {
      setFailure(error?.message || 'Studio could not save the Wi-Fi handoff. Try again before leaving this network.');
    }
  };

  // The firmware builds its hotspot name from the same eFuse MAC as the card id
  // Studio recorded at install, so this is the card's REAL network name, not a
  // placeholder. When the id does not have the firmware's shape (older saved
  // flow, fixture data) the copy describes the network instead of naming one.
  const setupSsid = setupNetworkSsidForCardId(flow.expectedCard?.id);
  const setupNetworkLabel = setupNetworkLabelForCardId(flow.expectedCard?.id);
  // "Join the setup network" is an instruction the owner cannot obey for the
  // first half-minute of its life: the card is broadcasting, but this device
  // has not rescanned yet. Say which of those three things is true right now.
  const hotspotWait = describeSetupHotspotWait({
    startedAt: flow.updatedAt,
    now: hotspotNow,
    label: setupNetworkLabel,
  });

  // USB station evidence may come from saved Wi-Fi or the fresh-install USB
  // setup. It provides an address, never network mutation authority. The local
  // page must still verify identity and complete the station-origin handoff.
  const stationDetected = flow.stage === 'set-up-card'
    && flow.networkState === 'station-detected'
    && Boolean(flow.stationHost);
  // Detection was attempted and could not settle the question. Studio shows both
  // routes rather than guessing which one the owner is looking at.
  const postFlashInconclusive = flow.stage === 'set-up-card'
    && flow.postFlashDetection === 'inconclusive'
    && ['setup-required', 'setup-joined'].includes(flow.networkState);
  const inspectedCardNetworkUnconfirmed = flow.operation === 'inspect-card' && postFlashInconclusive;

  // Whether anything is actually watching for the card to come back. The
  // auto-advance poll below is a direct http fetch, which a page served over
  // https cannot make — so on the public Studio nothing polls, and every
  // sentence promising that Studio "continues automatically" was false there.
  // Owners waited on that sentence indefinitely. It is now conditional, and
  // the manual reconnect is named as the thing that moves the step.
  const canAutoDetect = canPushDirectlyToCard();
  const reconnectInstalledCard = () => onReconnect?.(reconnectHost);
  const reconnectAtKnownIp = event => {
    event.preventDefault();
    const ip = usableCardStationIp(knownCardIp);
    if (!ip) {
      setFailure('Enter the card’s current private-network IP address, for example 192.168.18.50.');
      return;
    }
    setFailure('');
    onReconnect?.(ip);
  };
  const reconnectByIpForm = (
    <form className="card-commissioning-network" onSubmit={reconnectAtKnownIp}>
      <label htmlFor="commissioning-card-ip">If the card tab says its address cannot be found, enter the card’s current IP address.</label>
      <input id="commissioning-card-ip" aria-label="Card IP address" type="text" inputMode="decimal" autoComplete="off" spellCheck="false" value={knownCardIp} onChange={event => setKnownCardIp(event.target.value)} placeholder="192.168.1.50" />
      <button type="submit" className="btn" disabled={reconnecting}>Connect at this IP</button>
    </form>
  );
  const retryAfterGalleryReturn = () => {
    if (manualReconnectTimerRef.current != null) window.clearTimeout(manualReconnectTimerRef.current);
    setManualReconnectState('trying');
    try { reconnectInstalledCard(); }
    catch { setManualReconnectState('unverified'); return; }
    const testBudget = Number(window.__LW_COMMISSIONING_MANUAL_RECONNECT_TIMEOUT_MS_FOR_TEST__);
    manualReconnectTimerRef.current = window.setTimeout(() => {
      manualReconnectTimerRef.current = null;
      setManualReconnectState('unverified');
    }, testBudget > 0 ? testBudget : 10_000);
  };
  const openCardPageAt = (host, open = openSetupCard) => {
    setFailure('');
    const opened = open(host);
    if (!opened) {
      setSetupReach({ state: 'idle' });
      setFailure('The browser blocked the tracked card page. Allow popups, then try opening the card page again.');
      return;
    }
    setSetupReach({ state: 'checking', flowId: flow.flowId, startedAt: Date.now(), host });
  };
  // This action must reveal the card's Wi-Fi form. The ordinary connection
  // launcher opens a compact bridge-only window and hides the form.
  const openSetupNetworkCard = () => openCardPageAt(SETUP_CARD_HOST, host => {
    const result = openLocalCardPage(host, { path: '/?wifiSetup=1', reason: 'commissioning-wifi' });
    return result.ok ? result.window : null;
  });
  const openStationCard = () => openCardPageAt(flow.stationHost);
  const useSetupNetworkPathInstead = async () => {
    setFailure('');
    setSetupReach({ state: 'idle' });
    try {
      const next = returnCardToSetupNetworkPath(flow);
      await writeCardCommissioning(next);
      setFlow(next);
    } catch (error) {
      setFailure(error?.message || 'Studio could not switch back to the setup-hotspot instructions.');
    }
  };
  const retryStationRetarget = () => {
    const correlation = detection.correlation || getCardBridgeState().handoffCorrelation;
    if (!correlation) {
      setFailure('The verified Wi-Fi handoff is no longer available. Reconnect the exact card before retrying.');
      return;
    }
    const result = retargetCardBridge(correlation.host, correlation, { flowId: flow.flowId });
    const lifecycle = getCardBridgeState().lifecycle;
    getSharedCardLink().dispatch({
      type: 'wifi-handoff-retargeted', host: correlation.host,
      correlation, flowId: flow.flowId, bridgeLifecycle: lifecycle,
    });
    setFailure(result.ok ? '' : 'The verified card page is still unreachable. Return to gallery WiFi and retry this same card page.');
  };

  const acquireFreshLightCheckMutation = async (verdictType = '') => {
    const candidateVerdictOnly = Boolean(flow.project.pendingActivationId
      && (verdictType === 'wiring-confirm' || verdictType === 'wiring-rollback'));
    const observed = getCardLinkState();
    if ((!candidateVerdictOnly && !isCardLinkConnected(observed))
      || !observed.host || !observed.validatedBootId) {
      throw new Error('Checking card. Reconnect and revalidate the exact installed card before changing the light test.');
    }
    const generation = observed.operationGeneration || 0;
    const bootId = observed.validatedBootId;
    const status = await readCardStatusEnvelope({
      host: observed.host, transport: observed.transport, timeoutMs: 3000,
    });
    const current = getCardLinkState();
    if ((!candidateVerdictOnly && !isCardLinkConnected(current))
      || current.host !== observed.host
      || (current.operationGeneration || 0) !== generation
      || current.validatedBootId !== bootId
      || status?.bootId !== bootId) {
      throw new Error('Card restarted or stopped answering. Wait for two stable checks before changing the light test.');
    }
    const wiring = candidateVerdictOnly
      ? await getCardWiringStatus({ host: observed.host, transport: observed.transport, timeoutMs: 3000 })
      : null;
    const preflight = candidateVerdictOnly
      ? preflightCardCommissioningWiringVerdict(flow, status, wiring, bootId, { mutation: verdictType })
      : preflightCardCommissioningMutation(flow, status);
    if (!preflight.ok) {
      throw new Error(candidateVerdictOnly
        ? 'The exact wiring candidate is no longer awaiting this card’s physical verdict. Nothing was changed.'
        : 'Checking card. The exact installed card and firmware must be command-ready before changing the light test.');
    }
    const claim = await claimCardLightCheckMutation(flow);
    if (!claim.ok) throw new Error('Another Studio tab is changing this light check. Wait for it to finish, then try again.');
    try {
      const mutation = await beginCardLightCheckMutation(flow, claim.lease);
      const isSameCard = () => {
        const latest = getCardLinkState();
        return (candidateVerdictOnly || isCardLinkConnected(latest))
          && latest.host === observed.host
          && latest.validatedBootId === bootId
          && (latest.operationGeneration || 0) === generation;
      };
      const assertAuthority = () => {
        if (!mutation.ok
          || !verifyCardLightCheckMutation(flow, claim.lease.id, mutation.fencingToken)
          || !isSameCard()) {
          throw new Error('Card readiness changed before the light-check command. Nothing was changed.');
        }
      };
      assertAuthority();
      return { lease: claim.lease, host: observed.host, assertAuthority, isSameCard, status };
    } catch (error) {
      await releaseCardRestoration(flow.flowId, claim.lease.id).catch(() => false);
      throw error;
    }
  };

  const startLightCheck = async ({ trace = false } = {}) => {
    const activationId = flow.project.pendingActivationId;
    if (lightCheckState !== 'idle') return;
    setFailure('');
    setLightCheckNotice('');
    setLightCheckState('starting');
    let mutationAuthority = null;
    try {
      mutationAuthority = await acquireFreshLightCheckMutation();
      if (!markerMountedRef.current) return;
      if (!activationId) {
        const snapshot = flow.project.snapshot;
        const markerFrame = commissioningMarkerFrame(snapshot);
        if (!markerFrame.length) throw new Error('The saved project has no LED outputs to test.');
        let traceFrames = null;
        let firstFrame = markerFrame;
        if (trace) {
          const { layout } = snapshot;
          const compiled = compileWiring({ wiring: layout.wiring, strips: layout.strips });
          const expectedOutputs = runtimePackageFromSnapshot(snapshot).config.led.outputs;
          const status = mutationAuthority.status;
          if (status.projectId !== snapshot.id || status.projectRevision !== flow.project.revision
            || status.projectFingerprint !== flow.project.fingerprint
            || JSON.stringify(finalOutputs(status.outputs)) !== JSON.stringify(finalOutputs(expectedOutputs))) {
            throw new Error('The card’s installed project or wiring differs from this setup. Restore the saved project before tracing its LED order.');
          }
          traceFrames = buildWiringTraceFrames(compiled);
          firstFrame = traceFrames.next().value;
          if (!firstFrame) throw new Error('The saved project has no active LEDs to trace.');
        }
        const startMarkers = window.__LW_START_COMMISSIONING_MARKERS_FOR_TEST__;
        const canTrace = () => markerMountedRef.current && mutationAuthority.isSameCard();
        let session;
        if (typeof startMarkers === 'function') {
          mutationAuthority.assertAuthority();
          session = await startMarkers(firstFrame, { host: mutationAuthority.host });
        } else {
          mutationAuthority.assertAuthority();
          session = createWiringChaseSession({
            host: mutationAuthority.host,
            ...(trace ? { canSendFrame: canTrace, requireFullFrame: true } : {}),
          });
        }
        if (!markerMountedRef.current) {
          await session.stop();
          return;
        }
        markerSessionRef.current = session;
        if (typeof startMarkers !== 'function') await session.show(firstFrame);
        if (markerSessionRef.current !== session) return;
        markerTimeoutRef.current = window.setTimeout(() => {
          const active = markerSessionRef.current;
          markerSessionRef.current = null;
          markerTimeoutRef.current = null;
          void active?.stop?.().catch(() => {});
          setLightTraceActive(false);
          setLightCheckState('idle');
          setLightCheckNotice('The 30-second marker test ended and the working look is restored.');
        }, 30_000);
        setLightCheckState('testing');
        if (traceFrames) {
          setLightTraceActive(true);
          void (async () => {
            try {
              for (const frame of traceFrames) {
                if (markerSessionRef.current !== session) return;
                if (!canTrace()) throw new Error('The card connection changed during the LED trace.');
                await session.show(frame);
              }
              if (markerSessionRef.current !== session) return;
              await session.show(markerFrame);
            } catch (error) {
              if (markerSessionRef.current !== session) return;
              window.clearTimeout(markerTimeoutRef.current);
              markerTimeoutRef.current = null;
              markerSessionRef.current = null;
              await session.stop().catch(() => {});
              setFailure(error?.message || 'The LED trace was interrupted.');
              setLightCheckState('idle');
            } finally {
              if (markerMountedRef.current) setLightTraceActive(false);
            }
          })();
        }
        return;
      }
      const activate = typeof window.__LW_ACTIVATE_COMMISSIONING_WIRING_FOR_TEST__ === 'function'
        ? window.__LW_ACTIVATE_COMMISSIONING_WIRING_FOR_TEST__
        : activateAndWaitForCardWiring;
      mutationAuthority.assertAuthority();
      const status = await activate(activationId, { host: mutationAuthority.host, timeoutMs: 18000 });
      if (status?.state !== 'testing' || status?.activationId !== activationId) {
        throw new Error('The card did not start the exact temporary wiring test.');
      }
      setLightCheckState('testing');
    } catch (error) {
      const session = markerSessionRef.current;
      markerSessionRef.current = null;
      if (session) await session.stop().catch(() => {});
      setFailure(error?.message || 'The bounded light test did not start. The previous working setup remains protected.');
      setLightCheckState('idle');
    } finally {
      if (mutationAuthority?.lease) {
        await releaseCardRestoration(flow.flowId, mutationAuthority.lease.id).catch(() => false);
      }
    }
  };

  const finishLightCheck = async visible => {
    const requestedGeneration = projectLifecycle.generation;
    const activationId = flow.project.pendingActivationId;
    if (lightCheckState !== 'testing') return;
    if (visible && activationId && !hasAuthoritativePendingWiring) {
      setFailure('This older setup lacks exact wiring evidence. Restore the working setup, then send and test the project again.');
      return;
    }
    setFailure('');
    setLightCheckNotice('');
    setLightCheckState(visible ? 'confirming' : 'restoring');
    let mutationAuthority = null;
    try {
      mutationAuthority = await acquireFreshLightCheckMutation(activationId
        ? (visible ? 'wiring-confirm' : 'wiring-rollback') : '');
      if (!activationId) {
        if (markerTimeoutRef.current != null) window.clearTimeout(markerTimeoutRef.current);
        markerTimeoutRef.current = null;
        const session = markerSessionRef.current;
        markerSessionRef.current = null;
        setLightTraceActive(false);
        mutationAuthority.assertAuthority();
        await session?.stop?.();
        if (visible) {
          await clearCardCommissioning({ flowId: flow.flowId });
          setLightCheckState('complete');
        } else {
          setLightCheckState('idle');
          setLightCheckNotice('The bounded marker test stopped and the working look is restored.');
        }
        return;
      }
      if (visible) {
        const confirm = typeof window.__LW_CONFIRM_COMMISSIONING_WIRING_FOR_TEST__ === 'function'
          ? window.__LW_CONFIRM_COMMISSIONING_WIRING_FOR_TEST__
          : confirmCardWiringCandidate;
        mutationAuthority.assertAuthority();
        const status = await confirm(activationId, { host: mutationAuthority.host });
        const readFinalStatus = typeof window.__LW_READ_FINAL_COMMISSIONING_WIRING_FOR_TEST__ === 'function'
          ? window.__LW_READ_FINAL_COMMISSIONING_WIRING_FOR_TEST__
          : getCardWiringStatus;
        const finalStatus = await readFinalStatus({
          host: mutationAuthority.host,
          transport: link.transport,
          timeoutMs: 3000,
        });
        assertCommissioningFinalWiringStatus({
          activationId,
          confirmation: status,
          status: finalStatus,
          flow,
          expectedWiring: flow.project.pendingWiring,
        });
        markCommissioningProjectInstalled(flow, {
          cardId: finalStatus.cardId,
          projectRevision: finalStatus.projectRevision,
          projectFingerprint: finalStatus.projectFingerprint,
        }, requestedGeneration);
        await clearCardCommissioning({ flowId: flow.flowId });
        setLightCheckState('complete');
      } else {
        const rollback = typeof window.__LW_ROLLBACK_COMMISSIONING_WIRING_FOR_TEST__ === 'function'
          ? window.__LW_ROLLBACK_COMMISSIONING_WIRING_FOR_TEST__
          : rollbackCardWiringCandidate;
        mutationAuthority.assertAuthority();
        const status = await rollback(activationId, { host: mutationAuthority.host });
        if (status?.state !== 'known-good' || (status?.activationId && status.activationId !== activationId)) {
          throw new Error('The card did not restore the previous working wiring.');
        }
        const next = returnCardProjectToSetupAfterLightCheck(flow);
        await writeCardCommissioning(next);
        setFlow(next);
        setLightCheckState('idle');
      }
    } catch (error) {
      setFailure(error?.message || 'The card could not finish the wiring check. It will restore the previous setup when the test window ends.');
      setLightCheckState('testing');
    } finally {
      if (mutationAuthority?.lease) {
        await releaseCardRestoration(flow.flowId, mutationAuthority.lease.id).catch(() => false);
      }
    }
  };

  restoreFnRef.current = restore;

  const displayStage = CARD_COMMISSIONING_STAGES.includes(viewStage) ? viewStage : flow.stage;

  return (
    <div className="card-commissioning" data-stage={displayStage} aria-live="polite">
      <CardCommissioningSteps stage={displayStage} onSelect={onSelectStage} />
      {displayStage === 'install-safely' && (
        interruptedUsbRecovery ? (
          <section className="card install-action-card card-commissioning-recovery" data-testid="interrupted-usb-recovery">
            <h3>Resume Wi-Fi setup</h3>
            <p>Reconnect the same card to check where setup stopped. Studio will not install anything automatically.</p>
            {interruptedUsbRecovery.mismatch ? (
              <p role="status">This connected card differs from the saved install. Choose Connect card above to inspect a USB card, or reconnect its page over Wi-Fi. No setup was changed.</p>
            ) : (
              <button type="button" className="btn primary" disabled={interruptedUsbRecovery.disabled} onClick={interruptedUsbRecovery.onResume}>Resume with USB</button>
            )}
            {interruptedUsbRecovery.error && <p role="alert">{interruptedUsbRecovery.error}</p>}
            <div className="card-commissioning-recovery-alternative">
              <h4>Already on Wi-Fi?</h4>
              <p>Connect this computer to the same Wi-Fi as the card, then reconnect.</p>
              <button type="button" className="btn" onClick={reconnectInstalledCard}>Reconnect over Wi-Fi</button>
              {interruptedUsbRecovery.error && reconnectByIpForm}
            </div>
            {interruptedUsbRecovery.onFactoryReset && (
              <button type="button" className="btn" onClick={interruptedUsbRecovery.onFactoryReset}>Factory reset and reinstall</button>
            )}
            {interruptedInstallEvidence && !interruptedInstallEvidence.ok && link?.card?.id && <p className="card-connection-failure" role="alert">{identityMessage(interruptedInstallEvidence.reason, flow.installTarget, link.card)} Nothing was changed.</p>}
          </section>
        ) : (
          <>
            <h3>Install safely</h3>
            <p>{flow.source === 'web-serial'
              ? 'The browser was interrupted before it recorded the result. Reconnect the card; Studio will inspect the exact card and firmware build before deciding what to do. It will not flash again automatically.'
              : 'Lightweaver is verifying the official firmware and keeping your saved Studio project available for restoration.'}</p>
            {flow.source === 'web-serial' && <button type="button" className="btn primary" onClick={reconnectInstalledCard}>Reconnect and inspect card</button>}
            {interruptedInstallEvidence && !interruptedInstallEvidence.ok && link?.card?.id && <p className="card-connection-failure" role="alert">{identityMessage(interruptedInstallEvidence.reason, flow.installTarget, link.card)} Nothing was changed.</p>}
          </>
        )
      )}
      {displayStage === 'set-up-card' && (
        <>
          <h3>Set up card</h3>
          {!flow.cardAcknowledgedAt && detection.state === 'return-to-gallery' && (
            <div className="card-commissioning-network">
              <p role="status"><strong>Wi-Fi saved on the exact card.</strong> {stationDetected ? 'Keep this computer on the target Wi-Fi network.' : 'Return this device to gallery WiFi.'} Studio is reusing the same card page and will continue after it verifies this exact card on the gallery network.</p>
              {detection.retryable && <button type="button" className="btn" onClick={retryStationRetarget}>Retry verified card page</button>}
            </div>
          )}
          {!flow.cardAcknowledgedAt && detection.state === 'found' && (
            <div className="card-commissioning-network">
              <p aria-live="polite"><strong>Card is back on your network — continuing…</strong></p>
            </div>
          )}
          {!flow.cardAcknowledgedAt && !['found', 'return-to-gallery'].includes(detection.state) && stationDetected && (
            <div className="card-commissioning-network" data-post-flash="station">
              <p><strong>This card joined Wi-Fi at {flow.stationHost}.</strong> Connect this computer to the same Wi-Fi as the card, then open the card page to continue.</p>
              <button type="button" className="btn primary" onClick={openStationCard}>Open the card at {flow.stationHost}</button>
              {setupReach.state === 'checking' && <p role="status">Checking whether the card answers at {flow.stationHost}…</p>}
              {setupReach.state === 'unreachable' && (
                <p className="card-connection-failure" role="alert">
                  {`The card page opened, but nothing answered at ${flow.stationHost}. Its address may have changed since the install. Check that this device is on the same Wi-Fi, then use “Reconnect installed card” below.`}
                </p>
              )}
              <p role="status">{detection.state === 'searching' || autoReconnect.state === 'trying'
                ? `Verifying ${flow.expectedCard.id} on your network${autoReconnect.host ? ` at ${autoReconnect.host}` : ''}…`
                : detection.state === 'failed' || autoReconnect.state === 'exhausted'
                  ? 'Studio did not find this exact card within the bounded search. Use Reconnect installed card after confirming this device is on the same Wi-Fi.'
                  : 'Studio continues automatically once this exact card answers.'}</p>
              <button type="button" className="btn" onClick={useSetupNetworkPathInstead}>{setupSsid ? `No — the card is showing ${setupSsid}` : 'No — the card is showing its setup hotspot'}</button>
            </div>
          )}
          {!flow.cardAcknowledgedAt && !['found', 'return-to-gallery'].includes(detection.state) && inspectedCardNetworkUnconfirmed && flow.networkState === 'setup-required' && (
            <div className="card-commissioning-network" data-post-flash="inspect-inconclusive">
              <p role="status"><strong>Checking this card’s Wi-Fi connection.</strong> USB confirmed the exact card and firmware, but its network address was not ready yet. Reconnect this card when it finishes joining Wi-Fi.</p>
              <button type="button" className="btn primary" onClick={reconnectInstalledCard} disabled={reconnecting}>
                {reconnecting ? 'Checking this card…' : 'Reconnect installed card'}
              </button>
            </div>
          )}
          {!flow.cardAcknowledgedAt && !['found', 'return-to-gallery'].includes(detection.state) && postFlashInconclusive && !inspectedCardNetworkUnconfirmed && flow.networkState === 'setup-required' && (
            <div className="card-commissioning-network" data-post-flash="inconclusive">
              <p role="status"><strong>Join the card&rsquo;s Wi-Fi.</strong> Open this device&rsquo;s Wi-Fi settings and join <strong>{setupNetworkLabel}</strong>. Return to this Studio tab when it is connected.</p>
              <div className="card-connection-actions">
                <button type="button" className="btn primary" onClick={confirmSetupNetwork}>{setupSsid ? `I’ve joined ${setupSsid}` : 'I’ve joined the setup network'}</button>
                <button type="button" className="btn" onClick={reconnectInstalledCard} disabled={reconnecting} data-testid="post-flash-on-wifi">{reconnecting ? 'Looking on gallery Wi-Fi…' : 'I don’t see that network'}</button>
              </div>
            </div>
          )}
          {!flow.cardAcknowledgedAt && !['found', 'return-to-gallery'].includes(detection.state) && !postFlashInconclusive && flow.networkState === 'setup-required' && (
            <div className="card-commissioning-network" data-hotspot-wait={hotspotWait.phase}>
              <p>The clean installation reset Wi-Fi, so the card is now broadcasting <strong>{setupNetworkLabel}</strong> for you to join. The setup address only works while that network is joined.</p>
              {/*
                The wait itself, stated. Without it the owner opens Wi-Fi
                settings, does not see the network, and concludes something is
                broken — when all that has happened is that their phone has not
                rescanned yet. This counts down instead of asserting.
              */}
              <p className="card-commissioning-hotspot-wait" role="status" data-testid="setup-hotspot-wait">
                <strong>{hotspotWait.headline}</strong> {hotspotWait.detail}
              </p>
              <button type="button" className="btn primary" onClick={confirmSetupNetwork}>{setupSsid ? `I’ve joined ${setupSsid}` : 'I’ve joined the setup network'}</button>
              {hotspotWait.phase === 'overdue' && (
                <button type="button" className="btn" onClick={reconnectInstalledCard} disabled={reconnecting} data-testid="setup-hotspot-no-network">
                  {reconnecting ? 'Reconnecting…' : 'There is no such network — look for the card on my Wi-Fi'}
                </button>
              )}
              {detection.state === 'searching' && <p role="status">Looking for {flow.expectedCard.id} on your network…</p>}
            </div>
          )}
          {!flow.cardAcknowledgedAt && !['found', 'return-to-gallery'].includes(detection.state) && flow.networkState === 'setup-joined' && (
            <div className="card-commissioning-network card-commissioning-ap-handoff">
              {setupReach.state === 'unreachable' ? (
                <>
                  <p role="status"><strong>The card setup page has closed.</strong> Rejoin gallery Wi-Fi on this device. Return to this Studio tab, then continue.</p>
                  <button type="button" className="btn primary" onClick={reconnectInstalledCard} disabled={reconnecting} data-testid="setup-joined-station-reconnect">
                    {reconnecting ? 'Looking for the card…' : 'I’m back on gallery Wi-Fi'}
                  </button>
                  {autoReconnect.state === 'trying' && <p role="status">Checking {autoReconnect.host} · attempt {autoReconnect.attempts} of 4…</p>}
                  {autoReconnect.state === 'exhausted' && <p role="status">The card has not answered yet. Confirm this device is back on gallery Wi-Fi, then continue again.</p>}
                </>
              ) : (
                <>
                  <p><strong>Card setup hotspot: {setupNetworkLabel}.</strong> Keep this device on it until the card joins gallery Wi-Fi.</p>
                  <ol className="card-commissioning-next-steps">
                    <li>Open Wi-Fi setup, choose your gallery Wi-Fi, enter its password, and select “Save and join Wi-Fi”. If it fails, stay on {setupNetworkLabel} and retry there.</li>
                    <li>When the card confirms it joined, reconnect this exact card below. If this device cannot reach it, join the gallery network and retry.</li>
                  </ol>
                  <button type="button" className="btn primary" onClick={openSetupNetworkCard}>Open Wi-Fi setup</button>
                  <p className="card-commissioning-address">Local card page: 192.168.4.1. “Not secure” is expected for this HTTP page.</p>
                  {setupReach.state === 'checking' && <p role="status">Checking whether the card answers at 192.168.4.1…</p>}
                  <button type="button" className="btn" data-testid="setup-joined-station-reconnect" onClick={retryAfterGalleryReturn} disabled={manualReconnectState === 'trying'}>{manualReconnectState === 'trying' ? 'Checking this card…' : 'Reconnect card'}</button>
                  {manualReconnectState === 'unverified' && <p role="status">Studio has not verified this card on gallery Wi-Fi. Check this device’s network and retry here. Setup has not advanced.</p>}
                </>
              )}
            </div>
          )}
          {!flow.cardAcknowledgedAt ? (
            <>
              {identityFailure ? (
                <p>{identityFailure}</p>
              ) : flow.networkState !== 'setup-joined' && !(postFlashInconclusive && flow.networkState === 'setup-required') ? (
                <p>{canAutoDetect
                  ? 'Studio continues automatically once the exact card, firmware version, and firmware build answer on your network. You can also reconnect the installed card manually.'
                  : 'Studio continues as soon as it can read the exact card, firmware version, and firmware build.'}</p>
              ) : null}
              {/* The inconclusive fork already offers this exact reconnect as
                  its own answer; repeating it underneath was one of the three
                  competing buttons that made this step unreadable. */}
              {!postFlashInconclusive && flow.networkState !== 'setup-joined' && setupReach.state !== 'unreachable' && (
                <button type="button" className="btn" onClick={reconnectInstalledCard} disabled={reconnecting}>{reconnecting ? 'Reconnecting…' : 'Reconnect installed card'}</button>
              )}
              {reconnectByIpForm}
            </>
          ) : flow.operation === 'inspect-card' ? (
            <div>
              <p role="status">Checking this card’s saved setup before continuing. Studio will not resend a project from USB inspection.</p>
              <button type="button" className="btn" onClick={() => {
                void Promise.resolve(onReconnect?.(flow.stationHost || link?.host)).catch(() => {}).finally(() => setInspectionRetry(value => value + 1));
              }}>Retry exact card check</button>
            </div>
          ) : (
            <>
              <p>This is the right card, on the right firmware. Put your saved project back on it — its outputs, light map, zones, patterns, playlist and controls.</p>
              {!restorePreflight.ok && <p role="status">Checking card. Restore stays locked until the exact installed card and firmware are command-ready.</p>}
              <button type="button" className="btn primary" onClick={restore} disabled={restoreState === 'working' || !restorePreflight.ok}>{restoreState === 'working' ? 'Restoring saved project…' : 'Restore saved project'}</button>
            </>
          )}
        </>
      )}
      {displayStage === 'check-lights' && (
        <>
          <h3>Check lights</h3>
          {!lightCheckPreflight.ok && !lightCheckPreflight.rollbackOk && <p role="status">Checking card. Light-check controls stay locked until the exact card is stable and command-ready.</p>}
          <p>{flow.project.pendingActivationId
            ? 'The saved Studio project revision is staged on this exact card. The bounded physical light check will test its GPIO wiring before making it permanent.'
            : 'The saved Studio project revision is installed on this exact card. Continue to the bounded physical light check.'}</p>
          {flow.project.pendingActivationId ? (
            <div className="card-commissioning-network">
              {lightCheckState === 'testing' ? (
                <>
                  <p>Check every connected output. Do you see a <strong>blue first pixel and red final pixel</strong>, with the expected LEDs between them?</p>
                  {!hasAuthoritativePendingWiring && (
                    <p role="alert">This older setup lacks exact wiring evidence, so Studio cannot make it permanent. Restore the working setup, then send and test the project again.</p>
                  )}
                  <div className="card-connection-actions">
                    <button type="button" className="btn primary" disabled={!lightCheckPreflight.ok || !hasAuthoritativePendingWiring} onClick={() => finishLightCheck(true)}>Yes, every output is correct</button>
                    <button type="button" className="btn" disabled={!lightCheckPreflight.rollbackOk} onClick={() => finishLightCheck(false)}>No, restore working setup</button>
                  </div>
                </>
              ) : (
                <>
                  <p>The test lasts at most 90 seconds. Until you confirm the real LEDs, the card keeps the previous working wiring ready to restore automatically.</p>
                  <button type="button" className="btn primary" disabled={lightCheckState !== 'idle' || !lightCheckPreflight.ok} onClick={startLightCheck}>{lightCheckState === 'starting' ? 'Starting bounded light test…' : 'Start 90-second light test'}</button>
                </>
              )}
            </div>
          ) : (
            <div className="card-commissioning-network">
              {lightCheckState === 'testing' ? (
                <>
                  <p>{lightTraceActive ? 'Follow the green light from the first LED to the last on each output.' : <>Check every connected output. Do you see a <strong>blue first pixel and red final pixel</strong>, with green LEDs between them?</>}</p>
                  <div className="card-connection-actions">
                    <button type="button" className="btn primary" disabled={!lightCheckPreflight.ok || lightTraceActive} onClick={() => finishLightCheck(true)}>Yes, every output is correct</button>
                    <button type="button" className="btn" disabled={!lightCheckPreflight.ok} onClick={() => finishLightCheck(false)}>No, restore working look</button>
                  </div>
                </>
              ) : (
                <>
                  <p>This marker frame runs for at most 30 seconds, then releases the card back to its normal working look automatically.</p>
                  <div className="card-connection-actions">
                    <button type="button" className="btn primary" disabled={lightCheckState !== 'idle' || !lightCheckPreflight.ok} onClick={startLightCheck}>{lightCheckState === 'starting' ? 'Starting bounded marker test…' : 'Start bounded marker test'}</button>
                    {flow.project.snapshot?.layout?.wiring && (
                      <button type="button" className="btn" disabled={lightCheckState !== 'idle' || !lightCheckPreflight.ok} onClick={() => startLightCheck({ trace: true })}>Trace LED order</button>
                    )}
                  </div>
                </>
              )}
              {lightCheckNotice && <p role="status">{lightCheckNotice}</p>}
            </div>
          )}
        </>
      )}
      {failure && <p className="card-connection-failure" role="alert">{failure}</p>}
    </div>
  );
}

export { runtimePackageFromSnapshot };
