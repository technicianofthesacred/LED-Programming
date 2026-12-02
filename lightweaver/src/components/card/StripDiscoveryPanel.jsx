import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import './strip-discovery.css';
import {
  BENCH_DEFAULT_PORT_PIXELS,
  BENCH_MAX_MILLIAMPS,
  BENCH_PROJECT_ID,
  BENCH_RESERVED_CONTROL_PINS,
  BENCH_SKIP_MAX_OUTPUTS,
  benchSkipReasonText,
  buildBenchConfig,
  isBenchProjectEvidence,
} from '../../lib/benchConfig.js';
import {
  BEACON_PIN_RENEW_MS,
  pinBeaconPort,
  readBeaconPorts,
  releaseBeaconPort,
} from '../../lib/beaconProbe.js';
import {
  BENCH_INSTALL_EXISTING_PROJECT_MESSAGE,
  BenchInstallError,
  installBenchConfig,
  waitForClearedCard,
} from '../../lib/benchInstall.js';
import { clearCardProject } from '../../lib/cardClearProject.js';
import { dismissNoticeKey, publishNotice } from '../../lib/noticeLayer.js';
import { isTransientCardFailure, retryWhileTransient } from '../../lib/cardTransientFailure.js';
import { clearDanglingWiringTransaction } from '../../lib/cardSetupDeploy.js';
import { getCardBridgeState, sendCardBridgeRequest } from '../../lib/cardBridge.js';
import { connectCardTransport, fetchCardMutation } from '../../lib/cardTransport.js';
import { cardConnectionOptionsFor, cardHostToUrl, normalizeCardHost, readStoredCardHost } from '../../lib/cardConnection.js';
import { prepareCardDeployment } from '../../lib/cardDeployment.js';
import { readCardFirmwareInfoEnvelope, readCardProjectEvidence, readCardStatusEnvelope } from '../../lib/cardPushClient.js';
import { readPersistedCardIdentity } from '../../lib/cardIdentity.js';
import { isCardLinkConnected } from '../../lib/cardLink.js';
import { buildPackageForPortRoles, deploySetupToCard } from '../../lib/cardSetupDeploy.js';
import { discoveryProjectParts, layoutIsUncountedHeadroom, withDiscoveryPatternChoices } from '../../lib/discoveryCommit.js';
import { auditionBenchPattern, requireBenchInstallReadback, requireBenchZoneMapping, restoreBenchPatternSnapshot } from '../../lib/benchPatternAudition.js';
import { DiscoveryNotices } from '../NoticeLayer.jsx';
import { StripReplacement } from './StripReplacement.jsx';
import { CardPinMap } from './CardPinMap.jsx';
import { InstallerSetupProgress } from './InstallerSetupProgress.jsx';
import { formatGpio } from '../../lib/cardPinout.js';
import { activeBoardGpios } from '../../lib/gpioAssignments.js';
import { confirmedBoardProfile, selectBoardLedPins } from '../../lib/boardLedPins.js';
import { boardTitle } from '../../lib/boardProfiles.js';
import { readCardPatternsFromCard, readCardZonesFromCard } from '../../lib/cardLiveControl.js';
import { getCardWiringStatus } from '../../lib/cardWiringSafety.js';
import { useProject } from '../../state/ProjectContext.jsx';
import { CARD_HARDWARE_CONTRACT, isCardLedType } from '../../lib/cardHardwareContract.js';
import { FRAME_CHUNK_MAX_PIXELS, createCardFrameStream } from '../../lib/cardFrameStream.js';
import { normalizeCardReadiness } from '../../lib/cardReadiness.js';
import { CORE_CARD_PATTERN_BANK } from '../../lib/cardPatternBank.js';
import {
  PORT_ROLE_CONTROL,
  PORT_ROLE_STRIP,
  PORT_ROLE_UNUSED,
  normalizePortRoles,
} from '../../lib/portRoles.js';
import {
  DISCOVERY_FRAME_RATE_WARN_PIXELS,
  advance,
  buildColourCheckFrame,
  channelMapFromColourRow,
  correctFrameForChannelMap,
  createStripDiscoverySession,
  discoveryFrame,
  discoveryPortRoleUpdates,
  discoveryWarnings,
  totalDiscoveredPixels,
} from '../../lib/stripDiscovery.js';
import {
  clearDiscoveryRun,
  readDiscoveredPortRoles,
  readDiscoveryRun,
  writeDiscoveredPortRoles,
  writeDiscoveryRun,
} from '../../lib/stripDiscoveryStore.js';

// Find the strips.
//
// This is the first thing an owner does with a card, and it is the only screen
// that works on a card with nothing on it. The order is the owner's own: see
// what pixels exist -> identify which strips -> organize them -> patterns later.
//
// One card write happens here (the bench config). It is what takes the card out
// of factory-beacon mode, and after it everything is live frames — which is why
// the rest of the screen never touches card storage.

// Headroom the bench config provisions per port before anything is known. The
// probe can double past it; hitting the ceiling asks for a bigger bench rather
// than telling the owner their strip is too long.
const DISCOVERY_BENCH_HEADROOM = BENCH_DEFAULT_PORT_PIXELS;

// How much of a port to light when the owner clicks it just to SEE it, and
// in what colour. Generous enough to be obvious across a room, dim enough
// that an unknown strip on an unknown supply is never driven hard.
const PROBE_PROVISION_PIXELS = 120;
const PROBE_LIGHT_COLOR = '303030';
// The card can select these exact compiled patterns by zone. The extended
// Studio catalog contains visual aliases whose preset differs from their name,
// so offering those here would falsely promise their displayed look on card.
const BENCH_AUDITION_PATTERNS = CORE_CARD_PATTERN_BANK;

// A flow id is only a binding token here: it ties the one-shot config authority
// to this page lifecycle and this card. Deliberately NOT minted through
// beginCardCommissioning — that would write a commissioning-registry artifact
// describing a firmware operation that is not happening.
function makeDiscoveryFlowId() {
  try {
    const uuid = globalThis.crypto?.randomUUID?.();
    if (uuid) return `discovery${uuid.replace(/-/g, '')}`;
  } catch { /* fall through to the time/random form */ }
  return `discovery${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`.slice(0, 96);
}

function portLabel(port) {
  return `GPIO ${port.pin}`;
}

// How often the panel re-reads the frame stream's own delivery counters. The
// stream also calls onHealth after every pump (up to 18 times a second), so
// this poll exists for the one case onHealth cannot report: a stream that has
// never sent anything at all and therefore never emitted a report.
const STREAM_HEALTH_POLL_MS = 1000;
// Sweep: how long each pin stays lit, how many quiet rounds before "Nothing
// lit?", and how soon after a change a "That's mine" press still means the
// pin before (a person sees the strip light, then presses).
const SWEEP_STEP_MS = 2000;
const SWEEP_ROUNDS = 2;
const LATE_PRESS_MS = 500;
// The running light: one more light every RUN_TICK_MS until Stop.
const RUN_TICK_MS = 100;
const COLOUR_ROWS = Object.freeze([
  ['red', 'green', 'blue'], ['green', 'red', 'blue'], ['blue', 'red', 'green'],
  ['red', 'blue', 'green'], ['green', 'blue', 'red'], ['blue', 'green', 'red'],
]);

// A health report or a getStats() snapshot, reduced to the few facts the owner
// needs. failingForMs is bucketed to whole seconds so an 18 fps health stream
// re-renders at most once a second instead of eighteen times.
function summarizeStreamHealth(report = {}) {
  const failing = (Number(report.consecutiveFailures) || 0) > 0;
  const summary = {
    failing,
    failingForSeconds: Math.floor((Number(report.failingForMs) || 0) / 1000),
    // onHealth folds the truncation cause into `reason` while getStats does not,
    // so read it only when something actually failed. Truncation has its own
    // field and its own line — mixing them would flap the two sources against
    // each other once a second.
    reason: failing ? (report.lastError?.reason || report.reason || '') : '',
    truncated: Boolean(report.truncated),
    truncatedReason: report.truncatedReason || '',
  };
  // Only getStats() carries this; an onHealth report must leave whatever the
  // last snapshot recorded alone rather than resetting it to zero.
  if (Number.isFinite(report.sentFrames)) summary.sentFrames = report.sentFrames;
  return summary;
}

function sameStreamHealth(a, b) {
  if (!a || !b) return false;
  return a.failing === b.failing
    && a.failingForSeconds === b.failingForSeconds
    && a.reason === b.reason
    && a.truncated === b.truncated
    && a.truncatedReason === b.truncatedReason
    && a.sentFrames === b.sentFrames;
}

// Plain language for the transport's own reason codes. "Nothing is happening"
// has to read differently from "the strip is dark because it ends here" — that
// distinction is the entire point of a discovery walk.
// What Studio asked the card to hold, next to the ceiling it was measured
// against. Every way a bench install can be refused for size arrives here as
// one flat sentence ("The card refused the discovery setup."), which leaves the
// owner with nothing to change. These two numbers are the difference between a
// dead end and "pick fewer ports".
function benchSizeSentence(built, reportedMaxPixels) {
  const asked = `Studio asked this card to hold ${built.totalPixels} LEDs across `
    + `${built.layout.length} port(s)`;
  return reportedMaxPixels
    ? `${asked}, and the card reports it can hold ${reportedMaxPixels}.`
    : `${asked}. This card did not report a pixel ceiling of its own, so Studio worked to its own `
      + `${built.budget}-LED limit — an older card can hold far fewer. Try fewer ports.`;
}

function streamFailureText(reason) {
  switch (reason) {
    case 'relay-socket-closed':
      return 'the card page lost its connection to the card';
    case 'stream-superseded':
    case 'stream-reclaimed':
      return 'another tab or Studio screen took over this card';
    case 'transport-congested':
      return 'the connection to the card is congested';
    case 'ws-backoff':
    case 'ws-open-failed':
      return 'Studio cannot open a connection to the card';
    default:
      return 'Studio is not reaching the card';
  }
}

function installFailureText(error) {
  if (error instanceof BenchInstallError && error.reason === 'staged-existing-project') {
    return BENCH_INSTALL_EXISTING_PROJECT_MESSAGE;
  }
  if (error?.message) return error.message;
  return 'Studio could not put this setup on the card.';
}


// Stop whatever the card is playing so a probe frame is actually visible. A card
// running its own pattern redraws continuously and paints straight over anything
// sent to it, which reads as a dead button.
async function stopCardPlayback(host) {
  try {
    await fetchCardMutation(`${cardHostToUrl(host)}/api/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify({ cancelStream: false, blackout: false, patternId: '' }),
    });
  } catch { /* a card that will not take the request will show the probe or not on its own */ }
}

async function benchAuditionRequest(host, cardLink) {
  const expectedCardId = String(cardLink?.card?.id || readPersistedCardIdentity()?.id || '');
  if (!expectedCardId) throw new Error('Reconnect the exact card before trying its patterns.');
  let request;
  if (cardLink?.transport === 'bridge') {
    const bridge = getCardBridgeState();
    if (!bridge.connected || !bridge.verified || bridge.card?.id !== expectedCardId
      || normalizeCardHost(bridge.host) !== normalizeCardHost(host)) {
      throw new Error('The local card page is no longer verified for this card. Reconnect it before trying patterns.');
    }
    request = (path, init = {}) => {
      const type = { '/api/status': 'status', '/api/zones': 'zones',
        '/api/firmware-info': 'firmware-info', '/api/control': 'control' }[path];
      if (!type) throw new Error('Unsupported Bench card request.');
      return sendCardBridgeRequest(type, init.body || {}, { host, timeoutMs: 2500 });
    };
  } else {
    const authority = await connectCardTransport({ ...cardConnectionOptionsFor(cardLink, host), host, expectedCardId });
    if (!authority?.connected || authority.cardId !== expectedCardId) {
      throw new Error('Could not verify the exact card for pattern audition. Reconnect and try again.');
    }
    request = (path, init) => authority.request(path, init);
  }
  const status = await request('/api/status');
  if (status?.cardId !== expectedCardId || !isBenchProjectEvidence(status)
    || String(status?.projectId || status?.piece?.id || '') !== BENCH_PROJECT_ID) {
    throw new Error('This card is no longer running the temporary Bench setup. Reconnect before trying patterns.');
  }
  const rawRequest = request;
  const exactRequest = async (path, init) => {
    if (path === '/api/control' && init?.method === 'POST') {
      const fresh = await rawRequest('/api/status');
      if (fresh?.cardId !== status.cardId || fresh?.bootId !== status.bootId
        || fresh?.projectRevision !== status.projectRevision
        || fresh?.projectFingerprint !== status.projectFingerprint
        || !isBenchProjectEvidence(fresh)) {
        throw new Error('The card rebooted or its temporary setup changed. Reconnect before changing patterns.');
      }
      if (cardLink?.transport === 'bridge') {
        const bridge = getCardBridgeState();
        if (!bridge.connected || !bridge.verified || bridge.card?.id !== expectedCardId
          || normalizeCardHost(bridge.host) !== normalizeCardHost(host)) {
          throw new Error('The local card page lost authority for this card. Reconnect before changing patterns.');
        }
      }
    }
    return rawRequest(path, init);
  };
  exactRequest.benchStatus = status;
  return exactRequest;
}

// A short strip of lights, drawn: which lights to look at, or how far the
// running light has gone. Decoration for the question above it.
function StripLights({ count = 12, lit = [], litCount = 0, lastPurple = false, testId }) {
  const litSet = new Set(lit);
  return (
    <svg className="strip-discovery-strip" data-testid={testId} viewBox={`0 0 ${count * 20} 24`} aria-hidden="true">
      <rect className="strip-discovery-strip-tape" x="0" y="4" width={count * 20} height="16" rx="3" />
      {Array.from({ length: count }, (_, index) => {
        const on = litSet.has(index) || index < litCount;
        const purple = lastPurple && index === litCount - 1;
        return <circle key={index} cx={index * 20 + 10} cy="12" r="5" className={purple ? 'is-purple' : litSet.has(index) ? 'is-look' : on ? 'is-on' : 'is-off'} />;
      })}
    </svg>
  );
}

export function StripDiscoveryPanel({
  cardHost = '',
  cardLink = null,
  installerSetup = false,
  preferredPin = null,
  replacementPin = null,
  replacementTarget = null,
  go = null,
  embedded = false,
  minimized = false,
  onLifecycleChange = null,
  onComplete = null,
  onSaveToCard = null,
  onReplacementSettled = null,
}) {
  const host = normalizeCardHost(cardHost || cardLink?.host || readStoredCardHost());
  const flowIdRef = useRef('');
  const committedPartsRef = useRef(null);
  const basePartsRef = useRef(null);
  const auditionBaselineRef = useRef(null);
  const auditionPendingRef = useRef(null);
  const restoreOnExitRef = useRef(null);
  const auditionMountedRef = useRef(true);
  const probeStreamRef = useRef(null);
  if (!flowIdRef.current) flowIdRef.current = makeDiscoveryFlowId();
  const {
    setPortRoles: setProjectPortRoles,
    setStandaloneController: setProjectStandaloneController,
    starterPending,
    strips: layoutStrips,
    replaceLayoutGeometry,
    setPatchBoard,
    selectStrips,
    serializeProject,
    projectId,
    projectRevision,
    projectLifecycle,
    readProjectLifecycle,
  } = useProject();
  const projectIdentityRef = useRef({ id: projectId, generation: projectLifecycle.generation });
  projectIdentityRef.current = { id: projectId, generation: projectLifecycle.generation };
  const serializeProjectRef = useRef(serializeProject);
  serializeProjectRef.current = serializeProject;
  const projectRevisionRef = useRef(projectRevision);
  projectRevisionRef.current = projectRevision;
  const currentProjectMatches = identity => auditionMountedRef.current
    && projectIdentityRef.current.id === identity.id
    && readProjectLifecycle().generation === identity.generation;

  // Which ports to go looking on. Seeded from whatever discovery last recorded
  // so a second pass starts from the owner's own answers, and left entirely
  // unused otherwise: the card permits more pin choices than output slots,
  // so guessing which ones are wired would both
  // waste the pixel budget and walk the owner through ports they never touched.
  // Discovery is an intentional new card setup. Even when local storage still
  // holds the complete older menu, offer newly approved pins on this screen;
  // ordinary saved project loads keep their historical array/hash unchanged.
  const [portRoles, setPortRoles] = useState(() => normalizePortRoles(readDiscoveredPortRoles(), {
    outputPins: CARD_HARDWARE_CONTRACT.outputPins,
  }));
  const [session, setSession] = useState(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const [failureDetail, setFailureDetail] = useState('');
  const [benchNotice, setBenchNotice] = useState('');
  const [recorded, setRecorded] = useState(false);
  const [layoutPrepared, setLayoutPrepared] = useState(false);
  // Whether the real project (not the provisional bench config) is on the card
  // and verified (T3: discovery install). Pending until the owner presses
  // "Put this setup on the card".
  const [installed, setInstalled] = useState(false);
  const [auditionPatterns, setAuditionPatterns] = useState({});
  const [patternSearch, setPatternSearch] = useState('');
  const [savedPatternChoices, setSavedPatternChoices] = useState({});
  const [auditionBusy, setAuditionBusy] = useState(false);
  const [auditionError, setAuditionError] = useState('');
  const [auditionNeedsUpdate, setAuditionNeedsUpdate] = useState(false);
  // Why the final install failed, so the done screen can offer a way out.
  const [installError, setInstallError] = useState('');
  const [installErrorReason, setInstallErrorReason] = useState('');
  // A running line from the card install, so the owner is not staring at a
  // button that does not say what the card is doing.
  const [installProgress, setInstallProgress] = useState('');
  // Which BenchInstallError stopped the run — 'staged-existing-project' gets
  // its own one-tap way out instead of the generic retry (ui-repair B0).
  const [failureReason, setFailureReason] = useState('');
  // A run a reload interrupted, offered back on the idle screen (ui-repair B2).
  const [interruptedRun, setInterruptedRun] = useState(readDiscoveryRun);
  // The two-question colour proof (ui-repair B-COLOUR). 'first'/'second' are
  // the open questions, 'done' carries the measured map, 'skipped' is the
  // owner's explicit opt-out (colours then behave exactly as before).
  const [channelProof, setChannelProof] = useState({ stage: 'first', firstSeen: '', map: null, retry: false });
  const [streamHealth, setStreamHealth] = useState(null);
  const streamRef = useRef(null);
  // The "look at your strip" question assumes the light holds steady while the
  // owner walks over and looks. If the card restarts in that window, the answer
  // they were about to give no longer describes reality — say so.
  const [cardRestartedDuringLook, setCardRestartedDuringLook] = useState(false);
  const lookBootIdRef = useRef('');

  // The ceiling the CARD reported, not Studio's. The firmware publishes it as
  // `limits.pixels` in every status envelope and normalizeCardReadiness is what
  // turns that into a number; null means this card never said, and
  // buildBenchConfig then falls back to the Studio contract bound. A card still
  // on pre-upgrade firmware answers 1024, and a bench config built past that is
  // refused outright — which is why this is read from the card rather than
  // assumed.
  const observedCard = cardLink?.readiness || cardLink?.card;
  const { maxPixels: cardMaxPixels, maxOutputs: cardMaxOutputs, outputPins: cardOutputPins } = useMemo(
    () => normalizeCardReadiness(observedCard), [observedCard],
  );
  const cardId = cardLink?.card?.id || '';
  const profile = useMemo(() => confirmedBoardProfile(cardId), [cardId]);
  const effectiveOutputPins = useMemo(() => profile ? selectBoardLedPins({
    profile, firmwarePins: cardOutputPins ?? CARD_HARDWARE_CONTRACT.outputPins,
  }) : cardOutputPins, [profile, cardOutputPins]);
  const benchOutputOptions = useMemo(
    () => ({ maxPixels: cardMaxPixels, maxOutputs: cardMaxOutputs, outputPins: effectiveOutputPins }),
    [cardMaxPixels, cardMaxOutputs, effectiveOutputPins],
  );
  // Added by the firmware workstream; older cards simply do not report it, and
  // its absence must never be read as "the limit is fine".
  const maxMilliampsSource = cardLink?.readiness?.maxMilliampsSource
    || cardLink?.card?.maxMilliampsSource
    || '';
  const reportedMaxMilliamps = Number(cardLink?.readiness?.maxMilliamps ?? cardLink?.card?.maxMilliamps);
  const currentPowerLimit = Number.isSafeInteger(reportedMaxMilliamps) && reportedMaxMilliamps > 0
    ? reportedMaxMilliamps : null;

  // Ports the picker is allowed to offer. A pin the shipped controls claim can
  // never become an LED output — buildBenchConfig skips it and the firmware's
  // discoveryPinAvailable() refuses it — so it must not be selectable at all.
  // A reporting blank card owns the menu. Older firmware cannot advertise the
  // newly approved GPIO 39, so keep that pin hidden until it reports support.
  const [probePortEvidence, setProbePortEvidence] = useState(null);
  const probePortKey = `${host}|${cardLink?.card?.id || ''}`;
  const probePorts = probePortEvidence?.key === probePortKey ? probePortEvidence.ports : null;
  const selectablePortRoles = useMemo(() => {
    const cardPins = probePorts?.available ? new Set(probePorts.ports) : null;
    return portRoles.filter(entry => !BENCH_RESERVED_CONTROL_PINS.includes(entry.pin)
      && (!effectiveOutputPins || effectiveOutputPins.includes(entry.pin))
      && (cardPins ? cardPins.has(entry.pin) : entry.pin !== 39 || cardOutputPins?.includes(39)));
  }, [portRoles, probePorts, cardOutputPins, effectiveOutputPins]);
  // Only the ports the owner asked Studio to look at get bench pixels. A port
  // left on "Skip" must be provisioned zero, otherwise the session would treat
  // it as discoverable and walk the owner through a port they said to leave
  // alone.
  const probeTargets = useMemo(
    () => selectablePortRoles.filter(entry => entry.role === PORT_ROLE_STRIP),
    [selectablePortRoles],
  );
  // Discovery counts the installed firmware’s configured output slots.
  const configuredOutputs = observedCard?.knownGoodProject === true && observedCard.provisionalSetup !== true
    ? observedCard.outputs || [] : [];
  const newPinNeedsReplacement = pin => configuredOutputs.length >= cardMaxOutputs
    && !configuredOutputs.some(output => output.pin === pin);

  const bench = useMemo(() => {
    const pixelsPerPort = Object.fromEntries(probeTargets.map(entry => [
      entry.pin,
      Math.max(entry.pixelCount || 0, DISCOVERY_BENCH_HEADROOM),
    ]));
    return buildBenchConfig(portRoles, { pixelsPerPort, ...benchOutputOptions });
  }, [portRoles, probeTargets, benchOutputOptions]);

  // Ports that only overflow the configured output limit are reported once, in
  // the output-limit banner, instead of one near-identical line per port.
  const outputLimitSkips = bench.skipped.filter(entry => entry.reason === BENCH_SKIP_MAX_OUTPUTS);
  const otherSkips = bench.skipped.filter(entry => entry.reason !== BENCH_SKIP_MAX_OUTPUTS);

  // ── Port probe ─────────────────────────────────────────────────────────────
  // Before any setup is written, the owner usually already knows roughly where
  // they plugged the strip in. Waiting for the beacon sweep to reach that port
  // and trusting they read the timing right is a worse way to confirm it than
  // asking the port directly. So: click a port, the card lights it, they look.
  //
  // The card is the authority on which ports exist — a control pin claims its
  // GPIO, and that assignment lives in the card's own config, so Studio's
  // hardware contract would offer buttons this particular card cannot drive.
  //
  // The probe belongs to the idle screen only. Once a run starts, the bench
  // config takes the outputs over and the beacon is no longer driving anything.
  const phaseIsPastIdle = Boolean(session) && session.phase !== 'idle';
  const [pinnedPort, setPinnedPort] = useState(null);
  const [probeBusy, setProbeBusy] = useState(null);
  // The port the owner is currently talking about. Set the instant they press
  // one, so saying "my strip is here" never waits on the card managing to
  // light it — an owner who already knows their port should not be blocked by
  // a lighting attempt that may be slow or refused.
  const [selectedPort, setSelectedPort] = useState(null);
  const declaredOverOutputLimit = probeTargets.length > cardMaxOutputs;
  const selectedPinNeedsReplacement = selectedPort !== null && newPinNeedsReplacement(selectedPort);
  const overOutputLimit = declaredOverOutputLimit || selectedPinNeedsReplacement;
  const [replacementSelection, setReplacementSelection] = useState(() => ({ old: replacementPin, target: replacementTarget }));
  const [replacementProtected, setReplacementProtected] = useState(false);
  const suggestedPinRef = useRef(false);
  const [probeError, setProbeError] = useState('');
  const [probeUnlit, setProbeUnlit] = useState(false);
  const pinnedPortRef = useRef(null);
  pinnedPortRef.current = pinnedPort;

  const [pinoutOpen, setPinoutOpen] = useState(false);
  const [pinMapEvidence, setPinMapEvidence] = useState(null);
  const pinMapVisible = !phaseIsPastIdle && (pinoutOpen || profile || preferredPin !== null || selectedPort !== null
    || pinnedPort !== null || observedCard?.knownGoodProject === true || replacementSelection.old !== null);
  const bootId = cardLink?.readiness?.bootId || '';
  const cardTransport = cardLink?.transport;
  const pinMapKey = `${host}|${cardId}|${bootId}`;
  const pinMapFirmware = pinMapEvidence?.key === pinMapKey ? pinMapEvidence.firmware : null;
  useEffect(() => {
    if (!pinMapVisible || !cardId || !bootId) return undefined;
    let cancelled = false;
    readCardFirmwareInfoEnvelope({ host, transport: cardTransport }).then(firmware => {
      if (!cancelled && firmware?.cardId === cardId && firmware?.bootId === bootId) {
        setPinMapEvidence({ key: pinMapKey, firmware });
      }
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [pinMapVisible, host, cardId, bootId, cardTransport, pinMapKey]);
  const reportedControls = pinMapFirmware?.controls;
  const pinMapControls = useMemo(() => reportedControls?.encoder ? {
    ...reportedControls,
    encoder: {
      ...reportedControls.encoder,
      alternatePress: reportedControls.encoder.effectiveAlternatePress
        ?? reportedControls.encoder.configuredAlternatePress
        ?? reportedControls.encoder.alternatePress,
    },
    brightness: reportedControls.brightnessAnalog ?? reportedControls.brightness,
  } : null, [reportedControls]);

  useEffect(() => {
    if (phaseIsPastIdle) return undefined;
    let cancelled = false;
    readBeaconPorts(host, { bridgeVersion: getCardBridgeState().version })
      .then(result => { if (!cancelled) setProbePortEvidence({ key: probePortKey, ports: result }); })
      // Older cards can lack this endpoint; they keep the established pin menu
      // without the newly approved GPIO 39.
      .catch(() => { if (!cancelled) setProbePortEvidence({ key: probePortKey, ports: null }); });
    return () => { cancelled = true; };
  }, [host, phaseIsPastIdle, probePortKey]);

  // The firmware drops a pin on its own so a closed tab cannot park the card on
  // one port forever. Re-assert while the owner is still looking at it.
  useEffect(() => {
    if (pinnedPort === null) return undefined;
    const timer = setInterval(() => {
      pinBeaconPort(host, pinnedPort, { bridgeVersion: getCardBridgeState().version })
        .catch(() => {});
    }, BEACON_PIN_RENEW_MS);
    return () => clearInterval(timer);
  }, [host, pinnedPort]);

  // Hand the card back to advertising itself the moment this screen stops
  // asking about a port — on unmount, or once the real discovery run begins and
  // takes the outputs over.
  useEffect(() => () => {
    if (pinnedPortRef.current !== null) {
      releaseBeaconPort(host, { bridgeVersion: getCardBridgeState().version });
    }
  }, [host]);
  useEffect(() => {
    if (!phaseIsPastIdle || pinnedPortRef.current === null) return;
    releaseBeaconPort(host, { bridgeVersion: getCardBridgeState().version });
    setPinnedPort(null);
  }, [phaseIsPastIdle, host]);

  const probePort = useCallback(async pin => {
    setProbeError('');
    setProbeUnlit(false);
    // Clicking the lit port again turns it off.
    if (pinnedPort === pin) {
      setPinnedPort(null);
      setProbeBusy(null);
      setSelectedPort(pin);
      probeStreamRef.current?.stop?.();
      probeStreamRef.current = null;
      await releaseBeaconPort(host, { bridgeVersion: getCardBridgeState().version }).catch(() => {});
      return;
    }
    // Answer the press immediately. Anything that takes seconds has to say so
    // while it happens, or the owner presses again and thinks nothing works.
    setSelectedPort(pin);
    setProbeBusy({ pin, message: `Lighting GPIO ${pin}…` });
    probeStreamRef.current?.stop?.();
    probeStreamRef.current = null;
    try {
      // A card a few seconds out of a reboot answers 423 to every call below —
      // the beacon, the status read, the playback stop, the frame stream. This
      // is the FIRST hardware step of setup, so it is also the likeliest moment
      // for the card to still be starting, and a single refused attempt used to
      // become "Could not light GPIO n" with nothing to do but press again.
      await retryWhileTransient(async () => {
      // Fast path 1: a blank card lights a port instantly through its beacon.
      const beacon = await pinBeaconPort(host, pin, { bridgeVersion: getCardBridgeState().version })
        .catch(error => {
          // A card that is still starting must reach the retry above. Only a
          // settled refusal means "this card cannot beacon that port".
          if (isTransientCardFailure(error)) throw error;
          return { ok: false };
        });
      if (beacon?.ok) {
        setPinnedPort(pin);
        setProbeBusy(null);
        return;
      }
      // Fast path 2: the card is already driving this port, so just send light
      // to it. No rewrite, no reboot, no waiting.
      const status = await readCardStatusEnvelope(cardConnectionOptionsFor(cardLink, host)).catch(error => {
        if (isTransientCardFailure(error)) throw error;
        return null;
      });
      const outputs = Array.isArray(status?.outputs) ? status.outputs : [];
      const existing = outputs.find(output => Number(output?.pin) === Number(pin));
      if (existing && Number(existing.pixels) > 0) {
        // The card is playing its own pattern and redraws every frame. Sending
        // light without stopping it means the pattern immediately paints over
        // the probe, which looks exactly like "the button did nothing". Stop
        // playback first, then drive the port.
        await stopCardPlayback(host);
        const frame = new Array(Number(existing.pixels)).fill(PROBE_LIGHT_COLOR);
        probeStreamRef.current = createCardFrameStream({ host, transport: cardLink?.transport });
        probeStreamRef.current.start();
        probeStreamRef.current.push(frame);
        setPinnedPort(pin);
        setProbeBusy(null);
        return;
      }
      // NO reconfigure path. Rewriting the card's setup just to look at a port
      // moves its output away from the strip that is actually plugged in — the
      // probe destroys the very thing it is meant to help find. If the card is
      // not already driving this port, say so and let the owner tick it instead.
      setProbeBusy(null);
      setProbeUnlit(true);
      }, { attempts: 4, delayMs: 400 });
      return;
    } catch (error) {
      setProbeBusy(null);
      setPinnedPort(null);
      // Never the browser's own words ("signal is aborted without reason"):
      // say what happened and what to do (D6).
      setProbeError(isTransientCardFailure(error)
        ? 'The card is slow to answer and did not light that pin yet. Tap the pin to try again.'
        : 'The card did not light that pin. Tap the pin to try again, or pick another.');
    }
  }, [host, cardLink?.transport, pinnedPort, serializeProject, projectRevision]);

  // ── Sweep (combined flow, way in 2: no known wiring) ─────────────────────
  // Studio lights each pin the card can light, one after another, and the
  // owner presses "That's mine" when their strip lights. Nobody needs to know
  // a pin number. Two quiet rounds become "Nothing lit?"; a card that cannot
  // sweep (it already holds a setup) opens on tapping the card drawing.
  const [findMode, setFindMode] = useState(preferredPin === null ? 'watch' : 'pick');
  const [sweepPin, setSweepPin] = useState(null);
  const sweepRef = useRef({ pin: null, previous: null, changedAt: 0 });
  // How many pins this watch has lit. Kept outside the effect: the effect
  // re-runs whenever the card link re-reads the card, and restarting the count
  // there meant two quiet rounds never added up to "Nothing lit?".
  const sweepStepRef = useRef(0);
  const watchAgain = () => { sweepStepRef.current = 0; setFindMode('watch'); };
  const sweepPins = useMemo(() => {
    const controls = new Set(activeBoardGpios([], pinMapControls || {}).map(({ pin }) => pin));
    return selectablePortRoles.map(entry => entry.pin).filter(pin => !controls.has(pin));
  }, [selectablePortRoles, pinMapControls]);
  const sweepPinList = sweepPins.join(',');
  const portsKnown = probePortEvidence?.key === probePortKey;
  const canSweep = portsKnown && probePorts?.available === true && sweepPins.length > 0;
  const suggestedPinUnavailable = preferredPin !== null && portsKnown && pinMapControls && !sweepPins.includes(preferredPin);
  useEffect(() => {
    if (phaseIsPastIdle || preferredPin === null || !cardId || !portsKnown || !pinMapControls || suggestedPinRef.current
      || selectedPort !== null || !sweepPins.includes(preferredPin)) return;
    const reported = probePorts?.available === true || cardOutputPins?.includes(preferredPin)
      || observedCard?.outputs?.some(output => (output.pin ?? output.gpio) === preferredPin);
    if (!reported) return;
    suggestedPinRef.current = true;
    setSelectedPort(preferredPin);
  }, [phaseIsPastIdle, preferredPin, cardId, portsKnown, selectedPort, sweepPins, probePorts, cardOutputPins, observedCard, pinMapControls]);
  useEffect(() => {
    if (phaseIsPastIdle || findMode !== 'watch' || !portsKnown || canSweep) return;
    setFindMode('pick');
  }, [phaseIsPastIdle, findMode, portsKnown, canSweep]);
  useEffect(() => {
    if (phaseIsPastIdle || findMode !== 'watch' || selectedPort !== null || !canSweep) return undefined;
    let cancelled = false;
    let timer = null;
    const pins = sweepPinList.split(',').map(Number);
    const step = async () => {
      if (cancelled) return;
      if (sweepStepRef.current >= pins.length * SWEEP_ROUNDS) {
        sweepRef.current = { pin: null, previous: null, changedAt: 0 };
        setSweepPin(null);
        setFindMode('quiet');
        releaseBeaconPort(host, { bridgeVersion: getCardBridgeState().version }).catch(() => {});
        return;
      }
      const pin = pins[sweepStepRef.current % pins.length];
      sweepStepRef.current += 1;
      const result = await pinBeaconPort(host, pin, { bridgeVersion: getCardBridgeState().version })
        .catch(error => (isTransientCardFailure(error) ? { transient: true } : { ok: false }));
      if (cancelled) return;
      if (result?.ok) {
        sweepRef.current = { pin, previous: sweepRef.current.pin, changedAt: Date.now() };
        setSweepPin(pin);
      } else if (!result?.transient) {
        sweepRef.current = { pin: null, previous: null, changedAt: 0 };
        setSweepPin(null);
        setFindMode('pick');
        return;
      }
      timer = setTimeout(step, SWEEP_STEP_MS);
    };
    void step();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [phaseIsPastIdle, findMode, selectedPort, canSweep, sweepPinList, host]);
  // The sweep holds a pin on the card; hand the card back when it stops.
  useEffect(() => {
    if (findMode === 'watch' && !phaseIsPastIdle) return;
    if (sweepRef.current.pin === null) return;
    sweepRef.current = { pin: null, previous: null, changedAt: 0 };
    setSweepPin(null);
    if (!phaseIsPastIdle && pinnedPortRef.current === null) {
      releaseBeaconPort(host, { bridgeVersion: getCardBridgeState().version }).catch(() => {});
    }
  }, [findMode, phaseIsPastIdle, host]);
  useEffect(() => () => {
    if (sweepRef.current.pin !== null) releaseBeaconPort(host, { bridgeVersion: getCardBridgeState().version }).catch(() => {});
  }, [host]);
  const pickPin = pin => {
    suggestedPinRef.current = true;
    // The tapped pin replaces the sweep's pin on the card. Releasing the sweep
    // pin here raced the tap's own pin request and could leave the card dark
    // after the owner's tap (strip-discovery.spec "minimizing during an
    // idle-phase port probe").
    sweepRef.current = { pin: null, previous: null, changedAt: 0 };
    setSweepPin(null);
    setFindMode('pick');
    if (newPinNeedsReplacement(pin)) {
      setSelectedPort(pin);
      setProbeError('');
      setProbeUnlit(true);
      return;
    }
    void probePort(pin);
  };

  const noteStreamHealth = useCallback(report => {
    setStreamHealth(current => {
      const next = { ...(current || {}), ...summarizeStreamHealth(report) };
      return sameStreamHealth(current, next) ? current : next;
    });
  }, []);

  // The phases where the card should be showing a Studio frame. Outside them a
  // dark strip means nothing, so no delivery claim is made either.
  const lighting = Boolean(session) && ['probe', 'run', 'decade', 'end-marker'].includes(session.phase);
  // `relight` is declared below this effect; the ref is how the restart watcher
  // reaches it without reordering the file.
  const relightRef = useRef(null);

  // A changed bootId is the card's own report that it restarted. Only watched
  // while a question is on screen; deliberate restarts (Extend and keep
  // looking) reset the baseline below so they never raise this notice.
  const cardBootId = cardLink?.readiness?.bootId || '';
  useEffect(() => {
    if (!lighting) {
      lookBootIdRef.current = '';
      setCardRestartedDuringLook(false);
      return;
    }
    if (!cardBootId) return;
    if (!lookBootIdRef.current) {
      lookBootIdRef.current = cardBootId;
      return;
    }
    if (cardBootId !== lookBootIdRef.current) {
      lookBootIdRef.current = cardBootId;
      setCardRestartedDuringLook(true);
      // And then put the light back, without being asked. The notice is right
      // that a strip which went dark mid-question means nothing — but the fix
      // for that is to light it again, which is exactly what the button beside
      // the notice did. Leaving it to the owner paused six answer buttons and
      // waited for somebody to notice a strip that had simply gone out.
      //
      // A card that has just rebooted refuses frames for a moment, so this
      // waits for it to settle first; if the frame still cannot be pushed, the
      // notice and its button stay exactly as they were.
      const settle = setTimeout(() => { relightRef.current?.(); }, 1500);
      return () => clearTimeout(settle);
    }
    return undefined;
  }, [lighting, cardBootId]);

  // The stream is created once per session and torn down with it. Stopping
  // releases the card's frame-source claim through the existing control path,
  // so the card's own bench look resumes rather than freezing on a probe frame.
  useEffect(() => {
    if (!session || session.phase === 'bench-install' || session.phase === 'done') return undefined;
    if (!streamRef.current) {
      // Without onHealth a strip receiving nothing looks exactly like a strip
      // that ends where the light stops — the one confusion this whole screen
      // exists to remove.
      streamRef.current = createCardFrameStream({ host, transport: cardLink?.transport, onHealth: noteStreamHealth });
      streamRef.current.start();
    }
    return undefined;
  }, [session?.phase, host, cardLink?.transport, noteStreamHealth]);

  // onHealth only fires after a pump that actually tried to send. A stream that
  // has never been handed a frame stays silent forever, which is precisely the
  // "nothing is happening" case the owner must be able to see, so the counters
  // are read directly too.
  useEffect(() => {
    if (!lighting) return undefined;
    const timer = setInterval(() => {
      const stats = streamRef.current?.getStats?.();
      if (stats) noteStreamHealth(stats);
    }, STREAM_HEALTH_POLL_MS);
    return () => clearInterval(timer);
  }, [lighting, noteStreamHealth]);

  useEffect(() => () => {
    const stream = streamRef.current;
    streamRef.current = null;
    void stream?.stop();
  }, []);

  // The frame actually sent to the card. While a colour-proof question is open
  // the probe run is lit in a single pure send-channel (the owner's answer IS
  // the colour-order measurement); once answered, every discovery frame is
  // corrected through the measured map so the hues the instructions name are
  // the hues on the physical strip (ui-repair B-COLOUR).
  const outgoingFrame = useCallback(() => {
    if (session?.phase === 'probe' && session.activePin !== null
      && (channelProof.stage === 'first' || channelProof.stage === 'second')) {
      return buildColourCheckFrame({ benchLayout: session.benchLayout, pin: session.activePin });
    }
    if (session?.phase === 'decade' && channelProof.stage === 'skipped') return discoveryFrame(session)?.map(color => color === '000000' ? color : '080808');
    return correctFrameForChannelMap(discoveryFrame(session), channelProof.map);
  }, [session, channelProof]);

  // Frames are pushed, not sent: the stream owns the throttle, the keepalive,
  // and (after chunking) the splitting of a long frame into card-sized writes.
  useEffect(() => {
    const frame = outgoingFrame();
    if (frame && streamRef.current) streamRef.current.push(frame);
  }, [outgoingFrame]);

  const dispatch = useCallback(event => setSession(current => advance(current, event)), []);

  // ui-repair B2: a reload mid-run used to lose everything while the card kept
  // playing the bench setup. The session is plain serializable data by design,
  // so every question phase is persisted verbatim and offered back on the next
  // visit. Completion clears it.
  useEffect(() => {
    if (!session) return;
    if (session.phase === 'done') {
      clearDiscoveryRun();
      return;
    }
    writeDiscoveryRun({ host, session, channelProof });
  }, [session, channelProof, host]);

  const resumeRun = () => {
    if (!interruptedRun) return;
    setFailure('');
    setFailureDetail('');
    setFailureReason('');
    if (interruptedRun.channelProof) setChannelProof(interruptedRun.channelProof);
    setSession(interruptedRun.session);
    setInterruptedRun(null);
  };

  const discardRun = () => {
    clearDiscoveryRun();
    setInterruptedRun(null);
  };

  useEffect(() => {
    if (session?.phase === 'probe' && ['done', 'skipped'].includes(channelProof.stage)) dispatch({ type: 'run-start' });
  }, [session?.phase, channelProof.stage, dispatch]);

  const skipChannelProof = () => setChannelProof({ stage: 'skipped', firstSeen: '', map: null, retry: false });
  // The one-tap colour answer: the three colours lights 1, 2, 3 show.
  const answerColourRow = row => {
    const map = channelMapFromColourRow(row);
    if (map) setChannelProof({ stage: 'done', firstSeen: row[0], map, retry: false });
  };

  // The running light. One more light every RUN_TICK_MS until Stop, paused
  // while the card restarts or Studio is making more lights available.
  const runPaused = busy || cardRestartedDuringLook;
  useEffect(() => {
    if (session?.phase !== 'run' || runPaused) return undefined;
    const timer = setInterval(() => {
      setSession(current => {
        if (current?.phase !== 'run') return current;
        const port = current.ports.find(item => item.pin === current.activePin);
        if (!port || port.litCount >= port.provisioned) return current;
        return advance(current, { type: 'run-tick', litCount: port.litCount + 1 });
      });
    }, RUN_TICK_MS);
    return () => clearInterval(timer);
  }, [session?.phase, runPaused]);

  // Explicit "show me again": re-push the current phase's frame and clear the
  // restart notice. The stream keepalive re-sends on its own; this exists so
  // the owner can force it after a doubt or a reboot without leaving the step.
  // It is also the gate that re-enables the answer buttons after a detected
  // restart (ui-repair B5).
  const relight = useCallback(() => {
    setCardRestartedDuringLook(false);
    const frame = outgoingFrame();
    if (frame && streamRef.current) streamRef.current.push(frame);
  }, [outgoingFrame]);
  relightRef.current = relight;

  // "That's mine": the pin the sweep has lit. A press within LATE_PRESS_MS
  // of a change means the pin before, which is what the owner was looking at.
  const claimSweepPin = () => {
    const { pin, previous, changedAt } = sweepRef.current;
    const chosen = previous !== null && Date.now() - changedAt < LATE_PRESS_MS ? previous : pin;
    if (chosen === null) return;
    setSelectedPort(chosen);
    setFindMode('pick');
    void startDiscovery({ focusPin: chosen, selectedRoles: normalizePortRoles(portRoles.map(entry => (
      entry.pin === chosen ? { ...entry, role: PORT_ROLE_STRIP } : entry))) });
  };

  // "Not lit" on the colour step: the counting setup went onto a pin with no
  // strip. Take it off the card so the card sweeps again, then go back.
  const [notLitWait, setNotLitWait] = useState(false);
  const notLit = async () => {
    setBusy(true);
    setNotLitWait(true);
    setFailure('');
    try {
      const stream = streamRef.current;
      streamRef.current = null;
      await stream?.stop();
      await clearDanglingWiringTransaction(host).catch(() => false);
      await clearCardProject({ host });
      await waitForClearedCard({ host });
      clearDiscoveryRun();
      setChannelProof({ stage: 'first', firstSeen: '', map: null, retry: false });
      setSelectedPort(null);
      setSession(null);
      setFindMode('watch');
    } catch (error) {
      setFailure(error?.message || 'Studio could not take the counting setup off the card.');
    } finally {
      setNotLitWait(false);
      setBusy(false);
    }
  };

  const startDiscovery = async ({ clearedAlready = false, selectedRoles = portRoles, focusPin = null } = {}) => {
    if (focusPin !== null && newPinNeedsReplacement(focusPin)) return;
    const availablePins = new Set(selectablePortRoles.map(entry => entry.pin));
    const cardSelectedRoles = normalizePortRoles(selectedRoles.map(entry => availablePins.has(entry.pin)
      ? entry : { ...entry, role: PORT_ROLE_UNUSED, pixelCount: 0 }));
    const selectedStrips = cardSelectedRoles.filter(entry => entry.role === PORT_ROLE_STRIP);
    if (selectedStrips.length > cardMaxOutputs) {
      setFailure(`The card supports up to ${cardMaxOutputs} strip outputs. Choose which outputs to count.`);
      return;
    }
    const pixelsPerPort = Object.fromEntries(selectedStrips.map(entry => [
      entry.pin, Math.max(entry.pixelCount || 0, DISCOVERY_BENCH_HEADROOM),
    ]));
    const selectedBench = buildBenchConfig(cardSelectedRoles, { pixelsPerPort, ...benchOutputOptions });
    setPortRoles(cardSelectedRoles);
    setBusy(true);
    setFailure('');
    setFailureDetail('');
    setFailureReason('');
    // Keep the "Studio cleared the old setup and started again" note across the
    // retry it triggers — clearing it here erased the only account of what just
    // happened, leaving the owner with a card that had silently changed.
    if (!clearedAlready) setBenchNotice('');
    setStreamHealth(null);
    // A fresh run replaces whatever interrupted run was stored (ui-repair B2).
    clearDiscoveryRun();
    setInterruptedRun(null);
    const next = createStripDiscoverySession({ portRoles: cardSelectedRoles, benchLayout: selectedBench.layout });
    setSession(next);
    try {
      // installBenchConfig only resolves once the card has applied the config,
      // rebooted, and reported that it will accept playback. Anything else —
      // including the 'staged' answer from a card that still needs a firmware
      // update — throws, so the probe phase is never entered against a card
      // that cannot light a pixel.
      await installBenchConfig({
        host,
        config: selectedBench.config,
        flowId: flowIdRef.current,
        initial: true,
        transport: cardLink?.transport,
        // The card's own pre-install claim. A staged answer on a card that
        // showed a project means "clear the card", never "update the
        // firmware" (ui-repair B0).
        cardShowsProject: Boolean(cardLink?.readiness?.projectId)
          || cardLink?.readiness?.knownGoodProject === true
          || cardLink?.readiness?.provisionalSetup === true,
      });
      setSession(current => advance(current, { type: 'bench-installed', focusPin }));
    } catch (error) {
      // A card already holding a saved setup is the ORDINARY state of any card
      // that has been used — including one this same flow set up an hour ago —
      // and clearing it is the only thing the owner could have done anyway.
      // Stopping to explain that, and offering the single button that does it,
      // made the first step of setup a dead end for anyone whose card was not
      // factory-fresh. Do it, say what was done, and carry on. The card keeps
      // its Wi-Fi, and its project is being replaced by this run regardless.
      // Leftover state from ANY earlier run — a saved project, or a wiring
      // change the card is still holding open — is the ordinary condition of
      // every card that has been used once. Both block the write, both have a
      // known remedy, and neither is a decision the owner can make better than
      // Studio can. They were reported as errors with a button, which made the
      // FIRST step of setup a dead end on any card that was not factory-fresh.
      // Clear whatever is in the way, say what was done, and carry on. The card
      // keeps its Wi-Fi, and this run replaces its project regardless.
      const blockedByLeftovers = error?.reason === 'staged-existing-project'
        || /wiring transaction is active/i.test(String(error?.message || ''));
      if (blockedByLeftovers && !clearedAlready) {
        setBenchNotice('This card was still holding an earlier setup. Studio cleared it (the Wi-Fi is kept) and started again.');
        try {
          // Rolling back a half-finished wiring change first: with one open,
          // the card refuses every later write, including the clear itself.
          await clearDanglingWiringTransaction(host).catch(() => false);
          await clearCardProject({ host }).catch(() => null);
          await waitForClearedCard({ host }).catch(() => null);
          setBusy(false);
          await startDiscovery({ clearedAlready: true, selectedRoles: cardSelectedRoles, focusPin });
          return;
        } catch (clearError) {
          const clearMessage = clearError?.message || 'Studio could not clear the card.';
          setBenchNotice('');
          setFailure(clearMessage);
          setFailureReason('staged-existing-project');
          setSession(current => advance(current, { type: 'bench-failed', error: clearMessage }));
          return;
        }
      }
      const message = error?.message || 'Studio could not set this card up for discovery.';
      setFailure(message);
      setFailureReason(error?.reason || '');
      // Size numbers explain a size refusal; on the existing-project cause
      // they would only bury the one action that helps.
      if (error?.reason === 'refused') setFailureDetail(benchSizeSentence(selectedBench, cardMaxPixels));
      setSession(current => advance(current, { type: 'bench-failed', error: message }));
    } finally {
      setBusy(false);
    }
  };

  // ui-repair B0: the one-tap way out when the staged answer was caused by the
  // card already holding a project. Clear it (the card keeps its WiFi), wait
  // for the card to come back blank, then run the exact same start again.
  const clearCardAndRetry = async () => {
    setBusy(true);
    setFailure('');
    setFailureDetail('');
    try {
      await clearCardProject({ host });
      await waitForClearedCard({ host });
      setFailureReason('');
      setSession(null);
      setBusy(false);
      await startDiscovery();
      return;
    } catch (error) {
      setFailure(error?.message || 'Studio could not clear the card.');
      setBusy(false);
    }
  };

  const extendBench = async (pin = session.activePin) => {
    // The card is Ready by now, so this is an ORDINARY commissioned config
    // write — no one-shot authority involved.
    setBusy(true);
    setFailure('');
    setFailureDetail('');
    setBenchNotice('');
    let larger = null;
    try {
      const activePin = pin;
      const pixelsPerPort = Object.fromEntries(session.ports
        .filter(port => port.role !== PORT_ROLE_CONTROL)
        .map(port => [port.pin, port.pin === activePin
          ? Math.max(port.provisioned * 2, DISCOVERY_BENCH_HEADROOM)
          : port.provisioned]));
      larger = buildBenchConfig(portRoles, { pixelsPerPort, ...benchOutputOptions });
      // The card restarts to pick up the bigger pixel buffers, so the stream's
      // failure counters from the gap are stale the moment it returns.
      await installBenchConfig({ host, config: larger.config, flowId: flowIdRef.current, transport: cardLink?.transport });
      setStreamHealth(null);
      // This restart is deliberate; do not report it as the card changing
      // underneath the owner.
      lookBootIdRef.current = '';
      setCardRestartedDuringLook(false);
      // Doubling stops at the card's own ceiling, and pressing Extend again
      // after that changes nothing. Saying so is the difference between a real
      // answer and a button the owner presses forever.
      if (larger.totalPixels >= larger.budget) {
        setBenchNotice(`The card is now set up for ${larger.budget} LEDs, which is everything it can hold. `
          + 'If the strip still runs past the lit part, it is longer than this card can drive by itself — '
          + 'record what you can see and split the run across ports or a second card.');
      }
      dispatch({ type: 'bench-resized', benchLayout: larger.layout });
    } catch (error) {
      setFailure(error?.message || 'Studio could not extend the card setup.');
      if (larger && error?.reason === 'refused') setFailureDetail(benchSizeSentence(larger, cardMaxPixels));
    } finally {
      setBusy(false);
    }
  };

  const recordingRef = useRef(false);
  // The last "Yes, that is the last one" also saves what was found
  // (simpler-journeys C8). The record screen that followed repeated counts the
  // owner had just confirmed one by one, and only existed to offer "Add
  // another strip", which now sits beside the last confirm. Saving here
  // writes nothing to the card; that is still Save to card.
  const afterConfirmRef = useRef('');
  // The count session can also keep earlier measurements. Only label a count
  // as freshly observed if the owner answered its end marker in this visit.
  const [observedPins, setObservedPins] = useState(() => new Set());
  const confirmEndMarker = intent => {
    if (activePort && activePort.count > 0 && activePort.count <= activePort.provisioned) {
      setObservedPins(pins => new Set(pins).add(activePort.pin));
    }
    afterConfirmRef.current = intent;
    dispatch({ type: 'end-marker-yes' });
  };
  const addAnotherStrip = () => {
    setPortRoles(current => normalizePortRoles(current.map(entry => {
      const found = session.ports.find(port => port.pin === entry.pin);
      return found?.confirmed ? { ...entry, role: PORT_ROLE_STRIP, pixelCount: found.count } : entry;
    })));
    setSelectedPort(null);
    setSession(null);
  };
  const record = async () => {
    if (recordingRef.current) return;
    recordingRef.current = true;
    setBusy(true);
    try {
    // stop() fences in-flight chunks before its cancel command. Finish that
    // handoff before exposing native pattern controls on the done screen.
    const stream = streamRef.current;
    streamRef.current = null;
    await stream?.stop();
    const merged = normalizePortRoles([
      ...discoveryPortRoleUpdates(session),
      ...portRoles,
    ]);
    setPortRoles(writeDiscoveredPortRoles(merged));
    // T3: the discovery answers become the project's own portRoles and
    // standalone controller outputs, so a layout can be wired up and pushed
    // straight to this card from Studio.
    const savedLayout = serializeProject()?.layout || {};
    const parts = discoveryProjectParts(session, channelProof, {
      density: savedLayout.density,
      pxPerMm: savedLayout.pxPerMm,
    });
    // Hold on to exactly what was measured. The panel's own portRoles list still
    // carries the bench headroom the probe expanded to, so installing from it puts
    // the temporary length on the card instead of the one the owner counted.
    committedPartsRef.current = parts;
    basePartsRef.current = parts;
    auditionBaselineRef.current = null;
    setAuditionPatterns({});
    setSavedPatternChoices({});
    setProjectPortRoles(parts.portRoles);
    setProjectStandaloneController(previous => ({
      ...previous,
      ...(parts.colorOrder ? {
        led: {
          ...(previous?.led || {}),
          colorOrder: parts.colorOrder,
          colorOrderConfirmed: true,
          confirmedColorOrder: parts.colorOrder,
        },
      } : {}),
      outputs: parts.outputs,
    }), { physicalColorConfirmed: Boolean(parts.colorOrder) });
    // Discovery already knows the exact physical outputs. On an untouched
    // starter project, turn those measurements into a ready-to-place drawing
    // instead of asking the owner to enter the same counts and GPIOs again.
    // starterPending is the safety boundary: an existing artwork is never
    // replaced, even when discovery is repeated for its card.
    if (parts.strips.length && (starterPending || layoutIsUncountedHeadroom({ strips: layoutStrips }))) {
      replaceLayoutGeometry(parts.strips, {
        patchBoard: parts.patchBoard,
        wiring: parts.wiring,
      });
      selectStrips(parts.strips.map(strip => strip.id));
      setLayoutPrepared(true);
    } else {
      setLayoutPrepared(false);
    }
    setRecorded(true);
    dispatch({ type: 'recorded' });
    setStreamHealth(null);
    } catch (error) {
      setFailure(error?.message || 'Could not stop the discovery light stream.');
    } finally {
      recordingRef.current = false;
      setBusy(false);
    }
  };

  const auditionInFlightRef = useRef(false);
  const performTryBenchPattern = async (pin, patternId) => {
    if (!auditionMountedRef.current || auditionInFlightRef.current || !committedPartsRef.current || installed) return;
    const identity = { ...projectIdentityRef.current };
    auditionInFlightRef.current = true;
    setAuditionBusy(true);
    setAuditionError('');
    try {
      const request = await benchAuditionRequest(host, cardLink);
      const confirmedPins = (committedPartsRef.current?.outputs || []).map(output => output.pin);
      const result = await auditionBenchPattern({
        layout: session.benchLayout, confirmedPins, pin, patternId,
        readZones: () => request('/api/zones'),
        readStatus: () => request('/api/status'),
        postControl: body => request('/api/control', { method: 'POST', body }),
        onBeforeWrite: (snapshot, status) => {
          if (!auditionMountedRef.current) throw new Error('The Bench screen closed before the pattern could be tried.');
          if (!currentProjectMatches(identity)) throw new Error('The open project changed before this pattern preview.');
          if (!auditionBaselineRef.current) auditionBaselineRef.current = {
            zones: snapshot.zones,
            syncZones: snapshot.syncZones,
            blackout: status?.blackout,
            nativeArmedZones: status?.nativeArmedZones,
            nativeFadeScale: status?.nativeFadeScale,
            currentPatternId: status?.currentPatternId,
            playlistPlaying: status?.playlist?.playing,
            cardId: request.benchStatus.cardId,
            bootId: request.benchStatus.bootId,
            projectRevision: request.benchStatus.projectRevision,
            projectFingerprint: request.benchStatus.projectFingerprint,
            studioProjectId: identity.id,
            studioGeneration: identity.generation,
            layout: JSON.stringify(session.benchLayout),
          };
        },
      });
      if (!currentProjectMatches(identity)) throw new Error('The open project changed during this pattern preview.');
      setAuditionPatterns(pin == null ? result.patternsByPin
        : { ...result.patternsByPin,
          ...Object.fromEntries(Object.entries(savedPatternChoices).filter(([key]) => confirmedPins.some(value => Number(value) === Number(key)))),
          [pin]: patternId });
      setAuditionNeedsUpdate(false);
    } catch (error) {
      const message = error?.message || 'The card did not confirm this pattern.';
      setAuditionNeedsUpdate(/temporary setup needs an update/i.test(message));
      setAuditionError(message);
    } finally {
      auditionInFlightRef.current = false;
      setAuditionBusy(false);
    }
  };
  const tryBenchPattern = (pin, patternId) => {
    const pending = performTryBenchPattern(pin, patternId);
    auditionPendingRef.current = pending;
    void pending.finally(() => { if (auditionPendingRef.current === pending) auditionPendingRef.current = null; });
  };

  const updateLegacyBenchZones = async () => {
    if (auditionInFlightRef.current || !session?.benchLayout?.length) return;
    auditionInFlightRef.current = true;
    setAuditionBusy(true);
    setAuditionError('');
    try {
      const request = await benchAuditionRequest(host, cardLink);
      const status = await request('/api/status');
      const firmwareInfo = await request('/api/firmware-info');
      const currentOutputs = Array.isArray(status?.outputs) ? status.outputs : [];
      if (currentOutputs.length !== session.benchLayout.length || session.benchLayout.some((entry, index) => (
        Number(currentOutputs[index]?.pin) !== entry.pin || Number(currentOutputs[index]?.pixels) !== entry.count
      ))) throw new Error('The card output lengths changed. Reconnect before updating its temporary setup.');
      if (firmwareInfo?.cardId !== status.cardId || firmwareInfo?.bootId !== status.bootId) {
        throw new Error('The card restarted during the temporary upgrade. Reconnect before updating.');
      }
      const observedLed = status?.led || {};
      const reportedControls = firmwareInfo?.controls;
      const reportedEncoder = reportedControls?.encoder;
      if (!isCardLedType(observedLed.type) || !observedLed.colorOrder
        || status.maxMilliampsSource !== 'config'
        || !Number.isInteger(Number(observedLed.maxMilliamps))
        || Number(observedLed.maxMilliamps) > BENCH_MAX_MILLIAMPS
        || !Number.isFinite(Number(firmwareInfo?.led?.brightnessLimit))
        || !reportedEncoder || !Number.isInteger(Number(reportedControls.statusLed))) {
        throw new Error('This card did not report every chipset, power, and control setting needed for a safe temporary upgrade. Use the preserving firmware update first.');
      }
      const controls = {
        encoder: { a: reportedEncoder.a, b: reportedEncoder.b,
          press: reportedEncoder.press,
          alternatePress: reportedEncoder.configuredAlternatePress,
          rotateDirection: reportedEncoder.rotateDirection,
          brightnessStep: reportedEncoder.brightnessStep },
        previous: reportedControls.previous, next: reportedControls.next,
        blackout: reportedControls.blackout, brightness: reportedControls.brightnessAnalog,
        statusLed: reportedControls.statusLed,
      };
      const pixelsPerPort = Object.fromEntries(session.benchLayout.map(entry => [entry.pin, entry.count]));
      const updated = buildBenchConfig(session.ports, { pixelsPerPort, ...benchOutputOptions,
        ledType: observedLed.type, colorOrder: observedLed.colorOrder,
        maxMilliamps: Number(observedLed.maxMilliamps),
        brightnessLimit: Number(firmwareInfo.led.brightnessLimit), controls });
      if (!updated.config || JSON.stringify(updated.layout) !== JSON.stringify(session.benchLayout)) {
        throw new Error('The temporary setup cannot be updated without changing its output lengths.');
      }
      if (updated.config.led.outputs.some((output, index) => output.id !== currentOutputs[index].id)) {
        throw new Error('The temporary upgrade would change an output identity. Reconnect and use the full setup editor.');
      }
      await installBenchConfig({ host, config: updated.config, flowId: flowIdRef.current,
        initial: false, cardShowsProject: true, transport: cardLink?.transport });
      const refreshed = await benchAuditionRequest(host, cardLink);
      requireBenchZoneMapping(session.benchLayout, await refreshed('/api/zones'));
      setAuditionNeedsUpdate(false);
      setAuditionError('');
      setBenchNotice('The temporary setup now has one pattern area per GPIO. Your measured counts are unchanged.');
    } catch (error) {
      setAuditionError(error?.message || 'Could not update the temporary setup.');
    } finally {
      auditionInFlightRef.current = false;
      setAuditionBusy(false);
    }
  };

  const stopBenchAudition = async () => {
    if (auditionPendingRef.current) await auditionPendingRef.current;
    const baseline = auditionBaselineRef.current;
    if (!baseline) return true;
    if (auditionInFlightRef.current) return false;
    auditionInFlightRef.current = true;
    setAuditionBusy(true);
    try {
      const request = await benchAuditionRequest(host, cardLink);
      if (request.benchStatus.cardId !== baseline.cardId
        || request.benchStatus.bootId !== baseline.bootId
        || request.benchStatus.projectRevision !== baseline.projectRevision
        || request.benchStatus.projectFingerprint !== baseline.projectFingerprint
        || projectIdentityRef.current.id !== baseline.studioProjectId
        || projectIdentityRef.current.generation !== baseline.studioGeneration
        || JSON.stringify(session.benchLayout) !== baseline.layout) {
        throw new Error('The card or temporary setup changed during this preview. Reconnect before restoring.');
      }
      await restoreBenchPatternSnapshot({ layout: session.benchLayout, baseline,
        readZones: () => request('/api/zones'),
        readStatus: () => request('/api/status'),
        postControl: body => request('/api/control', { method: 'POST', body }) });
      auditionBaselineRef.current = null;
      setAuditionPatterns({});
      setAuditionError('');
      return true;
    } catch (error) {
      setAuditionError(`Could not restore the temporary Bench patterns: ${error?.message || 'card did not answer'}.`);
      return false;
    } finally {
      auditionInFlightRef.current = false;
      setAuditionBusy(false);
    }
  };

  const keepBenchPatterns = async () => {
    if (!layoutPrepared || !basePartsRef.current || !Object.keys(auditionPatterns).length) return false;
    const identity = { ...projectIdentityRef.current };
    const chosen = { ...auditionPatterns };
    if (!(await stopBenchAudition())) return false;
    if (!currentProjectMatches(identity)) {
      setAuditionError('The open project changed during the preview. Reopen its Bench results before keeping patterns.');
      return false;
    }
    const parts = withDiscoveryPatternChoices(basePartsRef.current, chosen);
    committedPartsRef.current = parts;
    setPatchBoard(parts.patchBoard);
    setSavedPatternChoices(chosen);
    return true;
  };

  restoreOnExitRef.current = stopBenchAudition;
  useEffect(() => {
    auditionMountedRef.current = true;
    return () => {
      auditionMountedRef.current = false;
      void Promise.resolve(auditionPendingRef.current).then(() => {
        if (!auditionBaselineRef.current) return true;
        return restoreOnExitRef.current?.();
      }).then(restored => {
      if (!restored) publishNotice({ key: 'bench-pattern-restore', tone: 'error',
        title: 'Bench preview could not be restored',
        body: 'Reconnect the card and check its temporary patterns.', source: 'discovery' });
      });
    };
  }, []);

  // T3: put the REAL project on the card, replacing the provisional bench
  // config this walk installed. Same shared path the guided Setup screen uses
  // (deploySetupToCard), so a card that is streaming frames, mid-reboot, or
  // holding a half-finished wiring change is handled the same way every time.
  // A card that holds a DIFFERENT project is never overwritten — the push stops
  // and offers the clear-and-retry path instead of writing over it.
  const installOnCard = async (takeOver = false) => {
    const identity = { ...projectIdentityRef.current };
    if (!layoutPrepared) {
      setInstallError('Keep your existing artwork: open Layout, place the measured strips, and confirm their GPIO wiring before installing.');
      return;
    }
    if (Object.keys(auditionPatterns).length ? !(await keepBenchPatterns()) : !(await stopBenchAudition())) {
      setInstallError('Stop the temporary pattern preview before installing this project.');
      return;
    }
    // Keep schedules React source state. Let that render commit, then freeze one
    // source snapshot for the whole install and detect later edits against it.
    await new Promise(resolve => requestAnimationFrame(resolve));
    if (!host) {
      setInstallError('Studio does not know which card to install onto.');
      setInstallErrorReason('');
      return;
    }
    if (projectLifecycle.generation == null) {
      setInstallError('This project has no generation, so Studio cannot install it. Open a project first.');
      setInstallErrorReason('');
      return;
    }
    setBusy(true);
    setInstallError('');
    setInstallErrorReason('');
    setInstallProgress('');
    try {
      if (!currentProjectMatches(identity)) throw new Error('The open project changed before this install started.');
      const cardId = cardLink?.card?.id || readPersistedCardIdentity()?.id || '';
      // prepareCardDeployment takes the FLAT card-facing shape, not the nested
      // saved-project shape — handing it the nested one silently collapses to
      // the built-in placeholder wiring. Same contract lw-setup-ish installs use.
      // Build from what this walk MEASURED, not from the drawing. The drawing is
      // still the starter placeholder at this point and describes a strip that does
      // not exist; using it is how a card ends up driving the wrong port and length.
      const saved = structuredClone(serializeProjectRef.current());
      const sourceSignature = JSON.stringify(saved);
      const sourceRevision = projectRevisionRef.current;
      const measuredParts = structuredClone(committedPartsRef.current);
      if (!measuredParts || JSON.stringify(saved.layout?.patchBoard?.patches || [])
        !== JSON.stringify(measuredParts.patchBoard?.patches || [])) {
        throw new Error('The kept pattern choices have not reached this project yet. Try installing again after the project saves.');
      }
      const prepared = buildPackageForPortRoles({
        projectId: saved.id,
        projectName: saved.name,
        projectRevision: sourceRevision,
        standaloneController: saved.devices?.standaloneController || {},
        portRoles: measuredParts.portRoles,
        maxOutputs: cardMaxOutputs,
        measuredGeometry: {
          strips: measuredParts.strips,
          patchBoard: measuredParts.patchBoard,
          wiring: measuredParts.wiring,
        },
      }, prepareCardDeployment);
      // The card is holding the temporary setup THIS walk just put on it. That is
      // not somebody else's piece, and refusing to replace it made the walk block
      // its own last step — telling the owner to clear the card and start over,
      // throwing away everything they had just answered. Replacing our own scratch
      // setup is the entire point of this button. A card holding a REAL project is
      // still spoken for and stops below with the clear-and-retry way out.
      let ownScratchSetup = false;
      try {
        ownScratchSetup = isBenchProjectEvidence(await readCardProjectEvidence(cardConnectionOptionsFor(cardLink, host)));
      } catch { /* cannot tell; fall through to the refusal path */ }
      await deploySetupToCard(prepared.runtimePackage, host, {
        onProgress: setInstallProgress,
        allowProjectChange: ownScratchSetup || takeOver,
        transport: cardLink?.transport,
        expectedCardId: cardId,
      });
      const status = await readCardStatusEnvelope(cardConnectionOptionsFor(cardLink, host));
      const zones = await readCardZonesFromCard({ host, transport: cardLink?.transport });
      const patterns = await readCardPatternsFromCard({ host, transport: cardLink?.transport });
      const wiringStatus = await getCardWiringStatus({ host, transport: cardLink?.transport });
      requireBenchInstallReadback(prepared.config, status, zones, cardId, patterns, wiringStatus);
      if (JSON.stringify(serializeProjectRef.current()) !== sourceSignature
        || projectRevisionRef.current !== sourceRevision) {
        throw new Error('The project changed during installation. The card holds the earlier snapshot; review and install the latest edit.');
      }
      if (!currentProjectMatches(identity)) throw new Error('The open project changed during card install. Reopen the correct project to verify it.');
      clearDiscoveryRun();
      setInstalled(true);
    } catch (error) {
      if (error?.reason === 'project-mismatch') {
        // The card is paired with a different project than the open one, so it
        // is not Studio's to overwrite. Same plain-English refusal and the same
        // one-tap clear-and-retry path used elsewhere on this screen.
        // Never answer this with "clear the card and start over" — that throws
        // away everything the owner just walked through. Offer to use this card
        // for this piece, which is what they meant by pressing the button.
        setInstallErrorReason('project-mismatch');
        setInstallError('This card is set up for a different piece. Sending this setup will replace what is on it.');
      } else {
        setInstallError(installFailureText(error));
        setInstallErrorReason(error?.reason || '');
      }
    } finally {
      setBusy(false);
      setInstallProgress('');
    }
  };

  const warnings = discoveryWarnings(session);
  const activePort = session?.ports.find(port => port.pin === session.activePin) || null;
  const phase = session?.phase || 'idle';
  const pinQuestionRef = useRef(null);
  const panelRef = useRef(null);
  const focusedHeadingRef = useRef(null);
  const replacementReturnPin = useRef(null);
  const pinoutBackRef = useRef(null);
  const pinoutButtonRef = useRef(null);

  useLayoutEffect(() => {
    const previous = focusedHeadingRef.current;
    // Pairing can replace the focused watch heading with the configured
    // chooser. Restore focus only if the heading disappeared under the user.
    if (!minimized && previous && !previous.isConnected && document.activeElement === document.body) {
      panelRef.current?.querySelector('[data-light-check-heading]')?.focus();
    }
  });

  const showPinout = open => {
    setPinoutOpen(open);
    requestAnimationFrame(() => (open ? pinoutBackRef : pinoutButtonRef).current?.focus());
  };
  const pickPinFromList = pin => {
    pickPin(pin);
    setPinoutOpen(false);
    requestAnimationFrame(() => pinQuestionRef.current?.focus());
  };
  const lastEndMarker = phase === 'end-marker' && (session?.ports || [])
    .filter(port => port.probed && !port.skipped && !port.confirmed).length <= 1;
  useEffect(() => {
    if (phase !== 'record' || !afterConfirmRef.current) return;
    const intent = afterConfirmRef.current;
    afterConfirmRef.current = '';
    if (intent === 'save') void record();
    else if (intent === 'add') addAnotherStrip();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);
  const matchingBenchPatterns = BENCH_AUDITION_PATTERNS.filter(pattern => {
    const query = patternSearch.trim().toLowerCase();
    return !query || `${pattern.label} ${pattern.description}`.toLowerCase().includes(query);
  });
  const measuredOutputs = committedPartsRef.current?.outputs || [];
  const selectedPatternForPin = pin => auditionPatterns[pin] || savedPatternChoices[pin] || '';
  const measuredPatternIds = measuredOutputs.map(output => selectedPatternForPin(output.pin));
  const allMeasuredPatternId = measuredPatternIds.length > 0
    && measuredPatternIds.every(id => id && id === measuredPatternIds[0])
    ? measuredPatternIds[0] : '';
  const mixedMeasuredPatterns = new Set(measuredPatternIds.filter(Boolean)).size > 1;

  useEffect(() => {
    onLifecycleChange?.({
      phase, busy: busy || replacementProtected, lighting,
      probeActive: Boolean(probeBusy || pinnedPort !== null),
      auditionActive: Boolean(auditionBusy || auditionBaselineRef.current || auditionPendingRef.current
        || auditionInFlightRef.current),
    });
  }, [auditionBusy, auditionPatterns, busy, lighting, onLifecycleChange, phase, pinnedPort, probeBusy, replacementProtected]);

  // Abandoning discovery mid-run leaves the card holding the temporary bench
  // setup with no project of the owner's on it (findings 2026-08-06, #1).
  // The browser cannot stop that, but it can make closing the tab deliberate.
  useEffect(() => {
    if (!phaseIsPastIdle || phase === 'done') return undefined;
    const warn = event => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [phaseIsPastIdle, phase]);

  // Discovery notices share the update-by-key store, but render beside the
  // relevant step in the light check, above its separate safety footer.

  // The stream's own health. `failing` and `idle` (no frame sent yet) are
  // mutually exclusive branches of one verdict, so they share a key; the
  // plain "lights are on" state never pushed anything and stays in flow
  // (discovery-stream-live, above).
  useEffect(() => {
    if (!lighting) { dismissNoticeKey('discovery-stream-status'); return; }
    if (streamHealth?.failing) {
      publishNotice({
        key: 'discovery-stream-status',
        testId: 'discovery-stream-failing',
        tone: 'error',
        body: `Studio is not lighting the strip right now — ${streamFailureText(streamHealth.reason)}`
          + `${streamHealth.failingForSeconds > 0 ? ` (${streamHealth.failingForSeconds}s)` : ''}. `
          + 'A dark strip does not mean anything until this clears, so do not answer yet.',
        source: 'strip-discovery',
      });
      return;
    }
    if (streamHealth?.sentFrames === 0) {
      publishNotice({
        key: 'discovery-stream-status',
        testId: 'discovery-stream-idle',
        tone: 'progress',
        body: 'Studio has not sent a frame to the card yet. Wait for the lights before answering.',
        source: 'strip-discovery',
      });
      return;
    }
    dismissNoticeKey('discovery-stream-status');
  }, [lighting, streamHealth]);

  // Frame truncation is additive — it can be true at the same time as the
  // stream is otherwise healthy — so it gets its own key rather than sharing
  // discovery-stream-status.
  useEffect(() => {
    if (!lighting || !streamHealth?.truncated) { dismissNoticeKey('discovery-stream-truncated'); return; }
    publishNotice({
      key: 'discovery-stream-truncated',
      testId: 'discovery-stream-truncated',
      tone: 'warning',
      body: streamHealth.truncatedReason === 'bridge-frame-cap'
        ? `This card's firmware can only be sent ${FRAME_CHUNK_MAX_PIXELS} LEDs at a time, so anything past
                   LED ${FRAME_CHUNK_MAX_PIXELS} stays dark no matter how long the strip is. Update the card
                   firmware to walk the whole run.`
        : `Only part of each frame is reaching the card, so anything past the first
                   ${FRAME_CHUNK_MAX_PIXELS} LEDs stays dark. Treat the far end as unmeasured.`,
      source: 'strip-discovery',
    });
  }, [lighting, streamHealth]);

  // A restart mid-question means the strip may have changed while the owner
  // was looking. relight() clears cardRestartedDuringLook once the lights are
  // back on, which retracts this by the same key.
  useEffect(() => {
    if (!cardRestartedDuringLook) { dismissNoticeKey('discovery-card-restarted'); return; }
    publishNotice({
      key: 'discovery-card-restarted',
      testId: 'discovery-card-restarted',
      tone: 'error',
      body: 'The card restarted while you were looking, so what the strip showed may have changed. '
        + 'The answer buttons are paused — light it again and take another look first.',
      source: 'strip-discovery',
    });
  }, [cardRestartedDuringLook]);

  // A probe result — the card refused to light a port, or lighting it failed
  // outright. probePort() clears probeError itself before every new attempt.
  useEffect(() => {
    if (!probeError) { dismissNoticeKey('discovery-probe-error'); return; }
    publishNotice({
      key: 'discovery-probe-error',
      testId: 'discovery-probe-error',
      tone: 'error',
      body: probeError,
      source: 'strip-discovery',
    });
  }, [probeError]);

  const cardOutputs = pinMapFirmware?.outputs || cardLink?.readiness?.outputs || [];
  const assignedPins = new Set(cardOutputs.map(output => Number(output.pin ?? output.gpio)).filter(Number.isInteger));
  const cardConnected = isCardLinkConnected(cardLink);
  const fullCardMove = phase === 'idle' && cardConnected && !declaredOverOutputLimit
    && selectedPinNeedsReplacement && sweepPins.includes(selectedPort);
  useEffect(() => {
    const overLimit = phase === 'idle' && (overOutputLimit
      || (selectedPort !== null && probeTargets.length >= cardMaxOutputs
        && !probeTargets.some(port => port.pin === selectedPort)));
    if (!overLimit && !fullCardMove) { dismissNoticeKey('discovery-output-limit'); return; }
    publishNotice({
      key: 'discovery-output-limit',
      testId: 'discovery-output-limit',
      tone: 'error',
      body: fullCardMove
        ? `All ${cardMaxOutputs} output slots are in use. To move a strip to ${formatGpio(selectedPort)}, choose Replace next to its assigned pin.`
        : `This card can drive ${cardMaxOutputs} strip outputs at once`
          + (outputLimitSkips.length > 0
            ? `, so ${outputLimitSkips.map(entry => `GPIO ${entry.pin}`).join(', ')} will not be lit`
            : '')
          + `. Pick at most ${cardMaxOutputs}, or use a second card for the rest.`,
      source: 'strip-discovery',
    });
  }, [phase, overOutputLimit, selectedPort, probeTargets, outputLimitSkips, cardMaxOutputs, fullCardMove]);

  useEffect(() => {
    const noOutputs = phase === 'idle' && probeTargets.length > 0 && !bench.config;
    if (!noOutputs) { dismissNoticeKey('discovery-no-outputs'); return; }
    publishNotice({
      key: 'discovery-no-outputs',
      testId: 'discovery-no-outputs',
      tone: 'error',
      body: 'None of the ports you picked can be set up as an LED output, so there is nothing for '
        + 'Studio to light. Pick a port from the list above that is not in use by the controls.',
      source: 'strip-discovery',
    });
  }, [phase, probeTargets, bench.config]);

  const needsSupplyRating = maxMilliampsSource === 'default';
  const currentPowerNote = currentPowerLimit === BENCH_MAX_MILLIAMPS ? '' : currentPowerLimit == null
    ? 'The card has not reported its current power limit. '
    : `The card currently limits LED output to ${currentPowerLimit} mA. `;
  const benchNote = 'Counting writes a temporary setup'
    + (needsSupplyRating ? ` capped at ${BENCH_MAX_MILLIAMPS} mA` : '')
    + '. It survives restart until you save your project.';

  // The final install onto the card, including its recovery actions.
  useEffect(() => {
    if (!installError) { dismissNoticeKey('discovery-install-failed'); return; }
    const actions = [];
    if (installErrorReason === 'project-mismatch') {
      actions.push({
        label: 'Use this card for this piece',
        onSelect: () => { void installOnCard(true); },
        testId: 'discovery-install-takeover',
        disabled: busy,
      });
    }
    if (installErrorReason === 'staged-existing-project') {
      actions.push({
        label: 'Clear the card and start over',
        onSelect: () => { void clearCardAndRetry(); },
        testId: 'discovery-install-clear-and-retry',
        disabled: busy,
      });
    }
    publishNotice({
      key: 'discovery-install-failed',
      testId: 'discovery-install-failed',
      tone: 'error',
      body: installError,
      source: 'strip-discovery',
      actions,
    });
  }, [installError, installErrorReason, busy]);

  // The general run failure. The "never twice" guard — skip it when the
  // bench-install screen is already showing this exact sentence as
  // discovery-install-error — is now the condition this effect checks, rather
  // than a render-time comparison.
  useEffect(() => {
    const showFailure = Boolean(failure) && !(phase === 'bench-install' && failure === session?.error);
    if (!showFailure) { dismissNoticeKey('discovery-failure'); return; }
    publishNotice({
      key: 'discovery-failure',
      testId: 'discovery-failure',
      tone: 'error',
      title: failure,
      // Size is never the reason discovery stops for good, so the numbers
      // sit under the card's own words rather than replacing them.
      body: failureDetail || '',
      source: 'strip-discovery',
    });
  }, [failure, failureDetail, phase, session?.error]);

  useEffect(() => {
    const showing = phase === 'idle' && interruptedRun;
    if (!showing) { dismissNoticeKey('discovery-resume'); return; }
    publishNotice({
      key: 'discovery-resume',
      testId: 'discovery-resume',
      tone: 'info',
      title: 'A Find-my-strips run was interrupted before it finished, and the card is still holding its temporary setup.',
      body: 'You can pick up exactly where you left off — the answers already given are kept.',
      source: 'strip-discovery',
      actions: [
        { label: 'Pick up where I left off', onSelect: resumeRun, testId: 'discovery-resume-continue' },
        { label: 'Start over', onSelect: discardRun, testId: 'discovery-resume-discard' },
      ],
    });
  }, [interruptedRun, phase]);


  // This screen's own notices must not outlive it — a floating "output limit"
  // or "card restarted" verdict would otherwise still be on screen after the
  // owner has navigated away to a different one entirely.
  useEffect(() => () => {
    [
      'discovery-stream-status', 'discovery-stream-truncated', 'discovery-card-restarted',
      'discovery-probe-error', 'discovery-output-limit', 'discovery-no-outputs',
      'discovery-power-warning', 'discovery-install-failed', 'discovery-failure',
      'discovery-resume', 'discovery-color-proof',
    ].forEach(dismissNoticeKey);
  }, []);

  const discoveryPinMap = ({ lit = null, pickable = sweepPins }) => (
    <CardPinMap
      testId="discovery-pin-map" cardId={cardId} outputCapabilities={observedCard ? benchOutputOptions : null}
      title={profile ? 'Full pinout' : 'Reference pinout'} controls={pinMapControls}
      controlSource="Card controls" outputs={pinMapFirmware?.outputs || cardLink?.readiness?.outputs || []}
      availablePins={sweepPins} lit={lit === null ? [] : [{ pin: lit }]}
      pickable={pickable} onPick={pickPinFromList} disabled={busy || Boolean(probeBusy)}
    />
  );

  const countNote = (
    <p className={needsSupplyRating ? 'strip-discovery-power' : 'strip-discovery-note'} data-testid="discovery-start-note">
      {needsSupplyRating
        ? <span role="note" data-testid="discovery-power-warning">{currentPowerNote}{benchNote} Set the supply rating before installing.</span>
        : benchNote}
    </p>
  );
  const notices = minimized ? null : <DiscoveryNotices />;
  const lastCounts = new Map(portRoles.filter(port => port.role === PORT_ROLE_STRIP && port.pixelCount > 0)
    .map(port => [port.pin, port.pixelCount]));
  const boardLedPins = new Set(profile?.groups.flatMap(group => group.pins.filter(pin => pin.role === 'led').map(pin => pin.gpio)));
  const pinPriority = pin => assignedPins.has(pin) ? 3 : lastCounts.has(pin) ? 2 : boardLedPins.has(pin) ? 1 : 0;
  const shownConfiguredPins = new Set(cardConnected && !observedCard?.provisionalSetup
    ? cardLink?.readiness?.outputs?.map(output => output.pin) : []);
  const eligiblePins = sweepPins.filter(pin => !shownConfiguredPins.has(pin)).sort((a, b) => pinPriority(b) - pinPriority(a));
  const choosingSparePin = shownConfiguredPins.size > 0 && selectedPort === null && findMode === 'pick';
  const fullPinoutButton = <button type="button" className="btn btn-ghost" ref={pinoutButtonRef}
    onClick={() => showPinout(true)}>Full pinout</button>;
  const pinList = eligiblePins.length > 0 && (
    <div className="strip-discovery-pin-list" role="group" aria-label="Eligible LED pins" data-testid="discovery-pin-map">
      {eligiblePins.map(pin => {
        const assigned = assignedPins.has(pin);
        const lastCount = lastCounts.get(pin);
        return (
          <button type="button" className={`btn${assigned || lastCount ? ' has-pin-status' : ''}${sweepPin === pin ? ' is-pulse' : pinnedPort === pin ? ' is-tested' : ''}`}
            data-testid={`discovery-probe-${pin}`} data-pin={pin} key={pin}
            aria-pressed={pinnedPort === pin} disabled={busy || Boolean(probeBusy)} onClick={() => pickPinFromList(pin)}>
            <strong>{formatGpio(pin)}</strong>
            {assigned && <small>{cardConnected ? 'Assigned on card' : 'Last reported assignment'}</small>}
            {lastCount && <small>Last counted: {lastCount}</small>}
          </button>
        );
      })}
    </div>
  );

  return (
    <div className={`${embedded ? '' : 'screen '}strip-discovery${embedded ? ' is-embedded' : ''}`} data-testid="strip-discovery" ref={panelRef}
      onFocus={event => {
        focusedHeadingRef.current = event.target.matches('[data-light-check-heading]') ? event.target : null;
      }}>
      {installerSetup && <InstallerSetupProgress step="strips" />}
      {/* Whether Studio is actually driving the strip right now. Without this a
          strip receiving nothing looks exactly like a strip that ends where the
          light stops, and every answer the owner gives from here on is a guess. */}
      {lighting && (
        <div className="strip-discovery-stream" data-testid="discovery-stream-health">
          {activePort && <strong>{formatGpio(activePort.pin)}</strong>}
          {!streamHealth?.failing && streamHealth?.sentFrames > 0 && (
            <p className="strip-discovery-note" data-testid="discovery-stream-live">Check the strip before answering.</p>
          )}
          <button type="button" className="btn" data-testid="discovery-relight" onClick={relight}>
            Light again
          </button>
        </div>
      )}

      {phase === 'idle' && !observedCard?.provisionalSetup && (
        <StripReplacement
          host={host} cardLink={cardLink} profile={profile} firmware={pinMapFirmware}
          selectedPin={replacementSelection} onRoles={setPortRoles} onProtected={setReplacementProtected} probeBusy={busy || Boolean(probeBusy)}
          showSlots={!pinoutOpen && (selectedPort === null || fullCardMove)}
          lastCounts={lastCounts} testablePins={sweepPins} testedPin={pinnedPort} onTestPin={pickPinFromList}
          choose={old => {
            replacementReturnPin.current = old;
            const target = selectedPort !== old && sweepPins.includes(selectedPort) ? selectedPort : null;
            setReplacementSelection({ old, target });
            setSelectedPort(null);
            if (pinnedPort !== null) {
              probeStreamRef.current?.stop?.();
              probeStreamRef.current = null;
              setPinnedPort(null);
              void releaseBeaconPort(host, { bridgeVersion: getCardBridgeState().version }).catch(() => {});
            }
            return target;
          }}
          onSaved={() => {
            setReplacementSelection({ old: null, target: null });
            replacementReturnPin.current = null;
            onReplacementSettled?.();
          }}
          close={() => {
            setReplacementSelection({ old: null, target: null });
            setSelectedPort(null);
            onReplacementSettled?.();
            requestAnimationFrame(() => {
              const panel = panelRef.current;
              const trigger = panel?.querySelector(`[data-replace-pin="${replacementReturnPin.current}"]:not(:disabled)`);
              const heading = panel?.querySelector('[data-testid="replacement-slots"] h3');
              (trigger || heading || pinQuestionRef.current || pinoutButtonRef.current)?.focus();
              replacementReturnPin.current = null;
            });
          }}
        />
      )}

      {phase === 'idle' && replacementSelection.old === null && (
        <section className="strip-discovery-step" data-testid="discovery-plan" data-find-mode={findMode}>
          {pinoutOpen ? (
            <>
              <div className="strip-discovery-actions">
                <button type="button" className="btn" ref={pinoutBackRef} onClick={() => showPinout(false)}>Back to strip check</button>
              </div>
              {!profile && <p className="strip-discovery-note">Board model unconfirmed. Match the labels on your board.</p>}
              {discoveryPinMap({ lit: pinnedPort ?? sweepPin })}
            </>
          ) : (
            <>
              {selectedPort !== null ? (
                <div className="strip-discovery-confirm">
                  <h3 ref={pinQuestionRef} tabIndex={-1} data-light-check-heading aria-live="polite">
                    {fullCardMove ? `Move a strip to ${formatGpio(selectedPort)}`
                      : probeBusy ? `Testing ${formatGpio(selectedPort)}` : pinnedPort === selectedPort ? `Did the strip on ${formatGpio(selectedPort)} light up?`
                      : `Count the strip on ${formatGpio(selectedPort)}?`}
                  </h3>
                  {fullCardMove ? (
                    <p>This pin has not been tested.</p>
                  ) : probeBusy ? (
                    <p role="status" data-testid="discovery-probe-busy">Waiting for the card.</p>
                  ) : pinnedPort === selectedPort ? (
                    <p>Test signal sent. Confirm only what you saw.</p>
                  ) : (
                    <p>{probeUnlit || probeError ? 'Studio could not light this pin.' : 'No active light test.'} Continue only if you know the strip is connected here.</p>
                  )}
                  {lastCounts.has(selectedPort) && <p>Last counted: {lastCounts.get(selectedPort)} lights.</p>}
                  {!fullCardMove && countNote}
                  <div className="strip-discovery-actions">
                    {!fullCardMove && <button type="button" className="btn primary" data-testid="discovery-start" disabled={busy || Boolean(probeBusy) || !sweepPins.includes(selectedPort) || overOutputLimit || (probeTargets.length >= cardMaxOutputs && !probeTargets.some(port => port.pin === selectedPort))} onClick={() => void startDiscovery({ focusPin: selectedPort, selectedRoles: normalizePortRoles(portRoles.map(entry => entry.pin === selectedPort ? { ...entry, role: PORT_ROLE_STRIP } : entry)) })}>{busy ? 'Getting the card ready…' : 'Yes'}</button>}
                    <button type="button" className="btn btn-ghost" data-testid="discovery-try-another" disabled={busy || Boolean(probeBusy)} onClick={() => {
                      const configuredPin = shownConfiguredPins.has(selectedPort) ? selectedPort : null;
                      setSelectedPort(null);
                      requestAnimationFrame(() => {
                        const testPin = panelRef.current?.querySelector(`[data-testid="discovery-probe-${configuredPin}"]:not(:disabled)`);
                        (testPin || pinQuestionRef.current)?.focus();
                      });
                    }}>Try another pin</button>
                  </div>
                </div>
              ) : findMode === 'watch' ? (
                <>
                  <h3 tabIndex={-1} data-light-check-heading>Watch your strip.</h3>
                  <p data-testid="discovery-sweep-pin">{sweepPin === null ? 'Waiting for the first test signal.' : `Testing ${formatGpio(sweepPin)}`}</p>
                  {countNote}
                  <div className="strip-discovery-actions">
                    <button type="button" className="btn primary" data-testid="discovery-sweep-mine" disabled={busy || sweepPin === null} onClick={claimSweepPin}>
                      {sweepPin === null ? 'Starting the lights…' : 'That’s mine'}
                    </button>
                    <button type="button" className="btn btn-ghost" data-testid="discovery-pick-mode" onClick={() => setFindMode('pick')}>Pick the pin</button>
                  </div>
                </>
              ) : findMode === 'quiet' ? (
                <>
                  <h3 tabIndex={-1} data-light-check-heading>Nothing lit?</h3>
                  <p data-testid="discovery-quiet-hint">Check power and ground.</p>
                  <div className="strip-discovery-actions">
                    <button type="button" className="btn primary" data-testid="discovery-watch-again" onClick={watchAgain}>Watch again</button>
                    <button type="button" className="btn btn-ghost" data-testid="discovery-pick-mode" onClick={() => setFindMode('pick')}>Pick the pin</button>
                  </div>
                </>
              ) : (
                <>
                  {choosingSparePin ? (
                    <div className="strip-discovery-spare-heading">
                      <h3 ref={pinQuestionRef} tabIndex={-1} data-light-check-heading>{!eligiblePins.length ? 'No spare pins reported'
                        : configuredOutputs.length >= cardMaxOutputs ? 'Spare pins for a move' : 'Spare pins to test'}</h3>
                      {fullPinoutButton}
                    </div>
                  ) : <h3 ref={pinQuestionRef} tabIndex={-1} data-light-check-heading>Pick the LED pin.</h3>}
                  {pinnedPort !== null && <p>Testing {formatGpio(pinnedPort)} until you pick another pin or stop the lights.</p>}
                  {suggestedPinUnavailable && <p className="strip-discovery-note" role="status">
                    {formatGpio(preferredPin)} is unavailable for LED data. Pick another pin.
                  </p>}
                  {canSweep && pinnedPort === null && (
                    <div className="strip-discovery-actions">
                      <button type="button" className="btn btn-ghost" data-testid="discovery-watch-again" onClick={watchAgain}>Watch instead</button>
                    </div>
                  )}
                </>
              )}
              {notices}
              {!choosingSparePin && <div className="strip-discovery-actions">{fullPinoutButton}</div>}
              {selectedPort === null && findMode !== 'quiet' && (
                <>
                  {choosingSparePin
                    ? !profile && <p className="strip-discovery-pin-caption">Board model unconfirmed</p>
                    : <p className="strip-discovery-pin-caption">{profile ? boardTitle(profile) : 'Board model unconfirmed'} · {eligiblePins.length ? 'Eligible LED pins' : 'No eligible pins reported'}</p>}
                  {pinList}
                </>
              )}
            </>
          )}
          {pinoutOpen && notices}
          {otherSkips.length > 0 && (
            <ul className="strip-discovery-skipped" data-testid="discovery-skipped">
              {otherSkips.map(entry => (
                <li key={entry.pin} role="status" data-testid={`discovery-skipped-${entry.pin}`}>
                  GPIO {entry.pin} will not be lit — {benchSkipReasonText(entry.reason, cardMaxOutputs)}.
                </li>
              ))}
            </ul>
          )}

          {pinoutOpen && <p className="strip-discovery-note" data-testid="discovery-gpio-availability">GPIOs 35–37 are reserved for PSRAM. GPIO 39 appears when this card reports it as available.</p>}
        </section>
      )}

      {phase !== 'idle' && notices}

      {phase === 'bench-install' && (
        <section className="strip-discovery-step" data-testid="discovery-installing">
          {session.error ? (
            <>
              <h3>The card could not be set up</h3>
              <p data-testid="discovery-install-error">{session.error}</p>
              {failureReason === 'staged-existing-project' && (
                <button
                  type="button"
                  className="btn primary"
                  data-testid="discovery-clear-and-retry"
                  onClick={() => void clearCardAndRetry()}
                  disabled={busy}
                >
                  {busy ? 'Clearing the card…' : 'Clear the card and start again'}
                </button>
              )}
              <button type="button" className="btn" data-testid="discovery-install-retry" onClick={() => setSession(null)} disabled={busy}>
                Back to the pins
              </button>
            </>
          ) : (
            <>
              <h3>Getting the card ready</h3>
              <p role="status" data-testid="discovery-installing-wait">Waiting for the card to restart with the counting setup.</p>
            </>
          )}
        </section>
      )}

      {phase === 'probe' && activePort && (
        <section className="strip-discovery-step" data-testid="discovery-probe">
          <h3>Tap what you see.</h3>
          <StripLights count={12} lit={[0, 1, 2]} testId="discovery-colour-strip" />
          {notLitWait ? (
            <p className="strip-discovery-note" role="status" data-testid="discovery-not-lit-wait">Waiting for the card to take the counting setup off.</p>
          ) : (
            <div role="group" aria-label="The colours of lights 1, 2 and 3" data-testid="discovery-color-proof" className="strip-discovery-colour-rows">
              {COLOUR_ROWS.map(row => (
                <button
                  key={row.join('-')}
                  type="button"
                  className="strip-discovery-colour-row"
                  data-testid={`discovery-colour-row-${row.map(name => name[0]).join('')}`}
                  aria-label={row.join(', ')}
                  disabled={cardRestartedDuringLook || busy}
                  onClick={() => answerColourRow(row)}
                >
                  {row.map(name => <i key={name} className={`is-${name}`} />)}
                </button>
              ))}
            </div>
          )}
          <div className="strip-discovery-actions is-quiet">
            <button type="button" className="btn btn-ghost" data-testid="discovery-colour-not-lit" disabled={busy} onClick={() => void notLit()}>Not lit</button>
            <button type="button" className="btn btn-ghost" data-testid="discovery-color-skip" disabled={cardRestartedDuringLook || busy} onClick={skipChannelProof}>
              I can’t tell
            </button>
          </div>
        </section>
      )}

      {phase === 'run' && activePort && (
        <section className="strip-discovery-step" data-testid="discovery-run">
          <h3>Press Stop at the end.</h3>
          <StripLights count={24} litCount={Math.min(24, Math.round((activePort.litCount / Math.max(1, activePort.provisioned)) * 24))} testId="discovery-run-strip" />
          <p className="strip-discovery-bignum" data-testid="discovery-run-count" aria-live="off">{activePort.litCount}</p>
          {benchNotice && <p className="strip-discovery-note" role="status" data-testid="discovery-bench-maxed">{benchNotice}</p>}
          {activePort.needsLargerBench && (
            <div className="strip-discovery-actions is-quiet">
              <p role="status" data-testid="discovery-run-at-end">The light reached the end of what is set up.</p>
              <button type="button" className="btn" data-testid={`discovery-ruler-extend-${activePort.pin}`} disabled={busy} onClick={() => void extendBench(activePort.pin)}>{busy ? 'Waiting for the card to restart…' : 'Light more'}</button>
            </div>
          )}
          <div className="strip-discovery-actions">
            <button type="button" className="btn primary" data-testid="discovery-run-stop" disabled={busy || cardRestartedDuringLook} onClick={() => dispatch({ type: 'run-stop' })}>Stop</button>
          </div>
        </section>
      )}

      {phase === 'decade' && (
        <section className="strip-discovery-step" data-testid="discovery-decade">
          <h3>Read the count off the strip</h3>
          {channelProof.stage !== 'skipped' && <div className="strip-discovery-legend" aria-label="Counting markers">
            <span><i className="is-orange" />Every 5 · orange</span><span><i className="is-red" />Every 10 · red</span><span><i className="is-pink" />Every 50 · pink</span>
          </div>}
          {benchNotice && <p role="status" data-testid="discovery-bench-maxed">{benchNotice}</p>}
          <ul className="strip-discovery-counts">
            {session.ports.filter(port => port.probed && !port.skipped).map(port => (
              <li key={port.pin}>
                <label>
                  {portLabel(port)}
                  <input
                    type="number"
                    min="0"
                    max={port.provisioned}
                    inputMode="numeric"
                    aria-label={`${portLabel(port)} LED count`}
                    data-testid={`discovery-count-${port.pin}`}
                    disabled={busy || cardRestartedDuringLook}
                    value={port.count || ''}
                    placeholder="Count"
                    onFocus={event => event.target.select()}
                    onChange={event => dispatch({ type: 'set-count', pin: port.pin, count: event.target.value })}
                  />
                </label>
              </li>
            ))}
          </ul>
          <button type="button" className="btn primary" data-testid="discovery-counts-done" disabled={busy || cardRestartedDuringLook || session.ports.some(port => port.probed && !port.skipped && port.count < 1)} onClick={() => dispatch({ type: 'counts-entered' })}>
            Check the last light
          </button>
        </section>
      )}

      {phase === 'end-marker' && activePort && (
        <section className="strip-discovery-step" data-testid="discovery-end-marker">
          <h3>Is the next light dark?</h3>
          <StripLights count={24} litCount={20} lastPurple testId="discovery-end-strip" />
          <div className="strip-discovery-nudge" role="group" aria-label="Lights on this strip">
            <button type="button" className="btn" data-testid="discovery-end-minus" aria-label="One light fewer" disabled={busy || cardRestartedDuringLook || activePort.count <= 1} onClick={() => dispatch({ type: 'set-count', count: activePort.count - 1 })}>−</button>
            <span className="strip-discovery-nudge-count" data-testid="discovery-end-count">{activePort.count}</span>
            <button type="button" className="btn" data-testid="discovery-end-plus" aria-label="One light more" disabled={busy || cardRestartedDuringLook} onClick={() => {
              if (activePort.count >= activePort.provisioned) { void extendBench(activePort.pin).then(() => dispatch({ type: 'set-count', count: activePort.count + 1 })); return; }
              dispatch({ type: 'set-count', count: activePort.count + 1 });
            }}>+</button>
          </div>
          <p className="strip-discovery-note">No purple light? Press −.</p>
          <div className="strip-discovery-actions">
            <button type="button" className="btn primary" data-testid="discovery-end-yes" disabled={cardRestartedDuringLook || busy} onClick={() => confirmEndMarker(lastEndMarker ? 'save' : '')}>
              Yes
            </button>
            {lastEndMarker && (
              <button type="button" className="btn btn-ghost" data-testid="discovery-end-add-strip" disabled={cardRestartedDuringLook || busy} onClick={() => confirmEndMarker('add')}>
                Yes, and find another strip
              </button>
            )}
          </div>
        </section>
      )}

      {phase === 'record' && (
        <section className="strip-discovery-step" data-testid="discovery-record">
          <h3>{totalDiscoveredPixels(session)} LEDs found</h3>
          <ul className="strip-discovery-counts">
            {session.ports.filter(port => port.confirmed && port.count > 0).map(port => (
              <li key={port.pin} data-testid={`discovery-result-${port.pin}`}>
                Strip {session.ports.filter(item => item.confirmed && item.count > 0).indexOf(port) + 1} · {port.count} lights
              </li>
            ))}
          </ul>
          <button type="button" className="btn" data-testid="discovery-add-strip" onClick={addAnotherStrip}>Add another strip</button>
          <button type="button" className="btn primary" data-testid="discovery-record-save" onClick={record} disabled={busy}>
            Save what we found
          </button>
        </section>
      )}

      {phase === 'done' && (
        <section className="strip-discovery-step" data-testid="discovery-done">
          <h3>Strip counts</h3>
          {session.ports.some(port => port.confirmed && port.count > 0) && (
            <ul className="strip-discovery-counts" data-testid="discovery-found">
              {session.ports.filter(port => port.confirmed && port.count > 0).map((port, index) => (
                <li key={port.pin}>
                  <span data-testid={`discovery-result-${port.pin}`}>Strip {index + 1} · {port.count} lights</span>
                  <small>{observedPins.has(port.pin) ? 'Visually confirmed' : 'Last counted'}</small>
                </li>
              ))}
            </ul>
          )}
          {!installed && measuredOutputs.length > 0 && (
            <details className="strip-discovery-audition-fold" data-testid="discovery-pattern-audition-fold">
            <summary data-testid="discovery-pattern-audition-open">Try a card pattern first</summary>
            <div className="strip-discovery-audition" data-testid="discovery-pattern-audition">
              <div className="strip-discovery-audition-heading">
                <h3>Measured strips</h3>
                <p>Try a native card pattern on each strip, or choose one for all. A preview changes temporary playback only.</p>
              </div>
              <div className="strip-discovery-pattern-tools">
                <label className="strip-discovery-pattern-search">
                  <span>Find a card pattern</span>
                  <input type="search" value={patternSearch} onChange={event => setPatternSearch(event.target.value)}
                    placeholder="Search by name or mood" data-testid="discovery-pattern-search" />
                </label>
                <label className="strip-discovery-pattern-all">
                  <span>Same pattern on all measured strips</span>
                  <select disabled={auditionBusy || busy} value={allMeasuredPatternId}
                    onChange={event => { if (event.target.value) { tryBenchPattern(null, event.target.value); setPatternSearch(''); } }}
                    data-testid="discovery-pattern-whole">
                    <option value="">{mixedMeasuredPatterns ? 'Mixed patterns' : 'Choose for all…'}</option>
                    {allMeasuredPatternId && !matchingBenchPatterns.some(pattern => pattern.id === allMeasuredPatternId)
                      && <option value={allMeasuredPatternId}>{BENCH_AUDITION_PATTERNS.find(pattern => pattern.id === allMeasuredPatternId)?.label} · selected</option>}
                    {matchingBenchPatterns.map(pattern => <option key={pattern.id} value={pattern.id}>{pattern.label}</option>)}
                  </select>
                </label>
              </div>
              <ul className="strip-discovery-output-list" aria-label="Confirmed outputs">
                {measuredOutputs.map((output, index) => {
                  const selectedId = selectedPatternForPin(output.pin);
                  const chosen = BENCH_AUDITION_PATTERNS.find(pattern => pattern.id === selectedId);
                  return (
                    <li key={output.pin} className="strip-discovery-output-row" data-testid="discovery-output-row">
                      <div className="strip-discovery-output-facts">
                        <strong>{`Strip ${index + 1}`}</strong>
                        <span>{`GPIO ${output.pin} · ${output.pixels} LEDs`}</span>
                        <span className="strip-discovery-output-look">
                          {chosen && <i className="strip-discovery-pattern-preview" aria-hidden="true" style={{ background: chosen.preview }} />}
                          {chosen ? `${auditionPatterns[output.pin] ? 'Previewing' : 'Kept'} ${chosen.label}` : 'Choose a pattern'}
                        </span>
                      </div>
                      <label className="strip-discovery-pattern-choice">
                        <span className="strip-discovery-visually-hidden">{`Pattern for GPIO ${output.pin}`}</span>
                        <select disabled={auditionBusy || busy} value={selectedId}
                          onChange={event => { if (event.target.value) { tryBenchPattern(output.pin, event.target.value); setPatternSearch(''); } }}
                          data-testid={`discovery-pattern-${output.pin}`}>
                          <option value="">Choose a pattern…</option>
                          {chosen && !matchingBenchPatterns.includes(chosen) && <option value={chosen.id}>{chosen.label} · selected</option>}
                          {matchingBenchPatterns.map(pattern => <option key={pattern.id} value={pattern.id}>{pattern.label}</option>)}
                        </select>
                      </label>
                    </li>
                  );
                })}
              </ul>
              {!matchingBenchPatterns.length && <p>No exact card patterns match that search.</p>}
              {auditionNeedsUpdate && <button type="button" className="btn" disabled={auditionBusy}
                onClick={() => void updateLegacyBenchZones()} data-testid="discovery-update-temporary-setup">
                Update temporary setup for each GPIO
              </button>}
              {auditionBaselineRef.current && <button type="button" className="btn" disabled={busy}
                onClick={() => void stopBenchAudition()} data-testid="discovery-stop-preview">Stop preview</button>}
              {layoutPrepared && Object.keys(auditionPatterns).length > 0 && <button type="button" className="btn primary"
                disabled={auditionBusy || busy} onClick={() => void keepBenchPatterns()} data-testid="discovery-keep-patterns">
                Keep these patterns
              </button>}
              {Object.keys(savedPatternChoices).length > 0 && <p role="status">Patterns saved for the final setup.</p>}
              {auditionError && <p className="strip-discovery-error" role="alert">{auditionError}</p>}
              <button type="button" className="btn" disabled={auditionBusy || busy}
                onClick={() => { void stopBenchAudition().then(restored => { if (restored) go?.('pattern'); }); }}
                data-testid="discovery-open-patterns">Open full Patterns editor</button>
              {!layoutPrepared && <p className="strip-discovery-note">This artwork already has a layout. Open Layout to place these measured strips and confirm their GPIO wiring before installing.</p>}
            </div>
            </details>
          )}
          {embedded ? (
            <>
              <p className="strip-discovery-bignum" data-testid="discovery-total">
                {totalDiscoveredPixels(session)}<small>lights</small>
              </p>
              {/* Layout gates nothing (setupJourney.js phasesFor: layout is
                  `optional`, never current), so the one primary here is the
                  write the owner came for. Layout stays a door beside it. */}
              <div className="strip-discovery-actions">
                {onSaveToCard && (
                  <button
                    type="button"
                    className="btn primary"
                    data-testid="discovery-save-to-card"
                    onClick={() => { void stopBenchAudition().then(restored => { if (restored) onSaveToCard(); }); }}
                  >
                    Save to card
                  </button>
                )}
                <button
                  type="button"
                  className={onSaveToCard ? 'btn btn-ghost' : 'btn primary'}
                  data-testid="discovery-continue-layout"
                  onClick={() => { void stopBenchAudition().then(restored => { if (restored) onComplete?.(); }); }}
                >
                  {onSaveToCard ? 'Place on artwork' : 'Continue to Layout'}
                </button>
              </div>
              <p className="strip-discovery-note" data-testid="discovery-not-saved-yet">Not on the card until you save.</p>
            </>
          ) : installed ? (
            <div data-testid="discovery-installed">
              <h3>On the card</h3>
              <p>Your setup is saved on the card and the lights are running. Open Patterns to start the show.</p>
              <button
                type="button"
                className="btn primary"
                data-testid="discovery-open-patterns"
                onClick={() => { if (go) go('pattern'); else window.location.hash = '#screen=pattern'; }}
              >
                Open Patterns
              </button>
            </div>
          ) : (
            <>
              <h3>One more step</h3>
              <p>Your answers are saved, but the card is still running the temporary test setup from this walk. Put your real setup on it to finish.</p>
              <button
                type="button"
                className="btn primary"
                data-testid="discovery-install"
                disabled={busy}
                onClick={() => void installOnCard()}
              >
                {busy ? 'Putting this on the card…' : Object.keys(auditionPatterns).length ? 'Keep these patterns and install' : 'Put this setup on the card'}
              </button>
              {busy && installProgress && (
                <p className="strip-discovery-note" role="status" data-testid="discovery-install-progress">
                  {installProgress}
                </p>
              )}
              <button type="button" className="btn" data-testid="discovery-open-layout" onClick={() => { void stopBenchAudition().then(restored => { if (restored) go?.('layout'); }); }}>
                Go to Layout
              </button>
            </>
          )}
        </section>
      )}

      {warnings.length > 0 && (
        <ul className="strip-discovery-warnings" data-testid="discovery-warnings">
          {warnings.map(warning => (
            <li key={`${warning.pin}:${warning.kind}`} role="status" data-testid={`discovery-warning-${warning.kind}`}>
              {warning.message}
            </li>
          ))}
        </ul>
      )}

      {recorded && (
        <p className="strip-discovery-note" role="status">
          Recorded {totalDiscoveredPixels(session)} LEDs across {discoveryPortRoleUpdates(session).filter(entry => entry.pixelCount > 0).length} port(s).
          {totalDiscoveredPixels(session) > DISCOVERY_FRAME_RATE_WARN_PIXELS ? ' Long runs refresh slower — they still work.' : ''}
        </p>
      )}


    </div>
  );
}

export default StripDiscoveryPanel;
