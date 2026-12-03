import {
  cardHostToUrl,
  isLocalCardHost,
  normalizeCardHost,
  readStoredCardHost,
  rememberVerifiedPairedCardHost,
  writeStoredCardHost,
} from './cardConnection.js';
import {
  adoptExpectedCardIdentity,
  classifyPairedCardReadiness,
  compareCardIdentity,
  normalizeCardIdentity,
  activeCardRequiresExactWrites,
  readPersistedCardIdentity,
  requireExpectedCardIdentity,
} from './cardIdentity.js';
import { isDifferentCardMismatch } from './cardReadiness.js';
import { BENCH_PROJECT_ID } from './benchConfig.js';
import { isCardLedType } from './cardHardwareContract.js';
import {
  acceptWifiHandoff,
  clearWifiHandoffRecovery,
  inspectFinalStationHandoff,
  isFinalStationHandoff,
  markWifiHandoffConfigAttempted,
  normalizeWifiHandoffCorrelation,
  readWifiHandoffRecovery,
  writeWifiHandoffRecovery,
} from './cardWifiHandoff.js';

// Message types that command the hardware (write state, push config, reboot,
// repair the LED output, stream live frames). These require a card origin we've
// verified is on the local network before we'll postMessage them — see
// assertPrivilegedTarget.
const PRIVILEGED_BRIDGE_TYPES = new Set([
  'config',
  'client-playlist',
  'client-pattern',
  'control',
  'reboot',
  'recover-lights',
  'clear-project',
  'frame',
  'levels',
  'wiring-candidate',
  'wiring-activate',
  'wiring-confirm',
  'wiring-rollback',
  'wiring-discover',
  'wifi-handoff-ack',
  'beacon-ports',
  'beacon-port',
  'owner-capability',
  // The owner-level card name write, relayed by the card page on the Studio
  // opener's footing; never part of the limited client path.
  'card-name',
  'media-begin',
  'media-chunk',
  'media-commit',
  'media-read',
  'media-abort',
]);

// The blank-card port probe. Privileged for ORIGIN purposes -- it lights real
// LEDs, so like any output command it must target a verified local card -- but
// deliberately exempt from the runtime-readiness gate below.
//
// Every other privileged type is refused unless the card reports itself ready.
// This one exists ONLY for a card that reports the opposite: a freshly flashed
// card has no config, so commandReady and playbackReady are both false and it
// runs nothing but the factory beacon. Gating the probe on readiness would make
// it available exclusively on cards that never need it -- the same closed loop
// that stranded blank cards before strip discovery existed.
//
// Exempting it is safe because it cannot do anything else: the firmware's
// runtimeBeaconPinPort refuses unless the card is in beacon mode with outputs
// bound, it lights only the beacon's own bench-safe 8-pixel slices under a
// 100mA cap, and it writes no config, wiring or credential. A configured card
// cannot be steered through this path at all.
const BEACON_PROBE_BRIDGE_TYPES = new Set(['beacon-ports', 'beacon-port']);

// The playback subset of the privileged types. These three drive the lights
// and nothing else -- they mutate no stored config, wiring, or credential --
// and the card admits them off its own `playbackReady` flag
// (LightweaverWeb.cpp /api/control + recover-lights, LightweaverWledJsonApi,
// LightweaverWledRealtime, LightweaverWledWebSocket all gate on
// runtimePlaybackReady()). Studio matches that split so a WiFi transition
// stops installs and wiring changes without also stopping pattern control.
const PLAYBACK_BRIDGE_TYPES = new Set(['control', 'frame', 'levels', 'recover-lights']);
const IDENTITY_FREE_BRIDGE_TYPES = new Set(['ping', 'status', 'firmware-info']);
// Retry quickly while the operator switches networks, then settle into a
// 30-second cadence for the firmware's complete bounded handoff window.
const WIFI_HANDOFF_NAVIGATION_RETRY_DELAYS_MS = Object.freeze([
  4000, 12000, 24000, 30000,
]);
const WIFI_HANDOFF_NAVIGATION_DEADLINE_MS = 300000;

// Reads and idempotent transaction operations may safely cross one transient
// bridge timeout. Candidate staging is intentionally absent: retrying it could
// ask the card to mint a second activation identifier for one user action.
const RETRYABLE_BRIDGE_TYPES = new Set([
  'status',
  'ping',
  'config',
  'recover-lights',
  'wiring-status',
  'wiring-activate',
  'wiring-confirm',
  'wiring-rollback',
]);

// Bridge protocol version this Studio speaks, and the version each versioned
// feature first shipped in. Cards report their version in the 'ready'
// handshake (and on every relay reply); firmware older than the versioned
// bridge reports nothing, which we treat as 0 (legacy).
// A write that restarts the card. When its reply times out the card may well
// have stored it and gone off to restart: sending it again restarts the card a
// second time. Only a stale tab reference (closed / missing — the message never
// left) is retried; a timeout is reported as "delivery unknown" so the caller
// reads the card back instead. todo/plans/false-failures.md, follow-up F-B1.
const RESTARTING_WRITE_TYPES = new Set(['config', 'recover-lights']);

export const CARD_BRIDGE_PROTOCOL_VERSION = 9;
export const CARD_BRIDGE_FEATURE_VERSIONS = {
  frame: 1,
  'wifi-handoff-ack': 2,
  'release-bridge': 6,
  'sequence-media': 7,
  'client-playlist': 9,
};

export const CARD_BRIDGE_CHANGED_EVENT = 'lightweaver-card-bridge-changed';
export const STUDIO_BRIDGE_APP = 'LightweaverStudioBridge';
export const CARD_BRIDGE_APP = 'LightweaverCardBridge';
// The one shared auxiliary tab name for card pages. Every Studio-initiated
// card-page open (bridge or plain visit) must target this name so at most one
// card tab ever exists; unnamed '_blank' opens spawn extra tabs that race the
// tracked bridge window.
export const CARD_BRIDGE_WINDOW_NAME = 'lightweaver-card-bridge';
export const CARD_BRIDGE_UTILITY_WINDOW_FEATURES = 'popup=yes,width=520,height=760';
export const LOCAL_CHIP_DEFAULT_KEY = 'lw_local_chip_default';

const CARD_BRIDGE_RELEASE_REASONS = new Set(['disconnected']);

let bridgeWindow = null;
// The Studio window that acquired the current WindowProxy. A later test or a
// replaced top-level document can install a new `window` while this module
// still holds the previous tab; that proxy is not navigable from the new owner.
let bridgeOwnerWindow = null;
let bridgeOrigin = '';
let bridgeHost = '';
let bridgeConnected = false;
// True only once we've seen a verified handshake from the card origin: either a
// `ready` event or a successful request response whose event.origin matched the
// derived local card origin. Privileged sends require this to be true.
let bridgeReady = false;
// The card page's reported bridge protocol version. 0 = legacy firmware that
// predates versioning (no `version` field in its ready/replies).
let bridgeVersion = 0;
let bridgeCard = null;
let bridgeDiscoveredCard = null;
let bridgeIdentityError = '';
let bridgeLastSeenAt = 0;
let bridgeSeq = 0;
let bridgeLifecycle = 0;
// Every card-bridge launch URL mints one of these into a query param (never
// the fragment -- see buildCardBridgeLaunchUrl). A named popup already open at
// a byte-identical URL is only focused by the browser, a same-document
// fragment-only navigation that never re-executes the page and never re-posts
// 'ready'. Varying the query on every attempt forces a real navigation.
let bridgeLaunchAttemptSeq = 0;
function nextBridgeLaunchAttemptToken() {
  bridgeLaunchAttemptSeq += 1;
  return bridgeLaunchAttemptSeq.toString(36);
}
// Non-null only while a user-gesture-acquired named window is intentionally
// blank and waiting for asynchronous discovery to choose its card origin.
// Messages from the outgoing document carry no authority during this gap.
let bridgeReservedWindow = null;
let bridgeSearchWindow = null;
const ignoredBridgeWindows = new WeakSet();
// Exact AP evidence retained across the origin switch. It remains present when
// the first station navigation fails, allowing the caller to retry the same
// WindowProxy without accepting a new/stale generation. While this is set,
// identity cannot regain command authority until a fresh station status
// satisfies the complete correlation.
let bridgeHandoffCorrelation = null;
let bridgeHandoffFlowId = '';
let bridgeHandoffAckReady = false;
let bridgeStationIdentityVerified = false;
let bridgeRuntimeCommandReady = false;
// The card admits playback (patterns, brightness, scenes) through its own
// `playbackReady` flag, which stays true while the radio reassociates and the
// command gate is shut. Tracked separately so a WiFi transition stops config,
// wiring, and credential writes without also killing pattern control.
let bridgeRuntimePlaybackReady = false;
let bridgeInitialConfigAvailable = false;
let bridgeInitialConfigAttempted = false;
let bridgeAuthorityLifecycle = -1;
// STRIP-DISCOVERY DELTA (2026-08) — a second, narrower route to the same
// one-shot initial-config authority.
//
// Why it exists: the authority above is reachable only through a WiFi handoff
// correlation, which requires the card to be mid-transition from its setup AP
// to a station address (acceptWifiHandoff demands wifi.transition ===
// 'handoff-ready' plus an RFC1918 stationIp, and normalizeWifiHandoffHost
// explicitly rejects 192.168.4.1). A freshly erased card sitting on its own AP
// can never produce one — so from Layout a blank card is un-writable, which is
// exactly the deadlock strip discovery exists to break.
//
// What the gate protects: overwriting an OWNER'S project on a card without
// identity proof and flow provenance. A provably blank card has no project to
// overwrite, so that harm cannot occur here.
//
// What is NOT weakened: identity. The normal
// requireExpectedCardIdentity(bridgeCard, { expected: readPersistedCardIdentity() })
// check still runs on every send. Only the "how did this flow start" provenance
// widens, and only for a card that (a) is identity-verified over a ready,
// connected bridge in THIS page lifecycle, (b) was classified 'blank' by
// classifyCardReadiness on a verified status envelope (knownGoodProject false,
// no projectId, no projectFingerprint, factory mode / defaults source), (c) is
// bound to one commissioning flowId and this exact host, and (d) is still
// strictly one-shot — it consumes bridgeInitialConfigAttempted exactly like the
// handoff route does.
let bridgeBlankEvidence = null;
let bridgeDiscoveryAuthority = null;
let bridgeBenchEvidence = null;
let bridgeBenchConfigAttemptedKey = '';

// Every page-lifecycle bump invalidates both discovery facts, so drop them at
// the same moment the lifecycle moves. blankDiscoveryAuthorityMatches already
// refuses a grant minted in an older lifecycle, but a merely-stale grant is
// still a non-null object, and that is what bit: code that tested the variable
// for presence rather than for a match diverted a WiFi handoff's config write
// around its fail-closed persistence record. Nothing may be left behind that
// answers "yes" to a presence check.
//
// The rule that keeps that true, enforced by card-bridge-handoff.mjs: every
// function that RE-OPENS the one-shot — anything assigning
// bridgeInitialConfigAttempted something other than `true` — calls this. That
// is the complete set of moments a leftover grant could be spent again.
function clearBlankDiscoveryAuthority() {
  bridgeBlankEvidence = null;
  bridgeDiscoveryAuthority = null;
}
let bridgeRestoredHandoff = false;
let bridgeRestoredFinalEnvelopeCount = 0;
let bridgeHandoffNavigationRetry = null;
// The deadline outlives timer/listener cleanup. This tombstone prevents exact
// duplicate AP evidence from minting a fresh five-minute window after expiry.
let bridgeHandoffNavigationContext = null;
let listenerAttached = false;
let listenerWindow = null;
const pending = new Map();
const bridgeAcquisitions = new Map();

function browserWindow() {
  return typeof window !== 'undefined' ? window : null;
}

function cardPageWindowFeatures(win) {
  // Older cards show their full controls even for bridge launches. Give that
  // page room to open, and leave space for window chrome on smaller displays.
  // Newer cards may still shrink their own passive utility after loading.
  const fit = (preferred, available, chrome) => Number.isFinite(available) && available > 0
    ? Math.min(preferred, Math.max(1, Math.floor(available - chrome)))
    : preferred;
  const width = fit(520, win?.screen?.availWidth, 32);
  const height = fit(760, win?.screen?.availHeight, 100);
  return `popup=yes,width=${width},height=${height}`;
}

function browserDocument(owner = browserWindow()) {
  return owner?.document || (typeof document !== 'undefined' ? document : null);
}

// F28 — the card page's "Edit in Studio" handoff can leave THIS Studio tab
// itself carrying the shared bridge window name (see the comment on the
// opener-less fallback in bootstrapCardBridgeFromOpener below). When that
// happens, any `win.open(url, CARD_BRIDGE_WINDOW_NAME, ...)` resolves to the
// current browsing context per the HTML "choose a browsing context"
// algorithm -- the current context is a valid name match -- and, whenever url
// is non-empty, that self-match navigates this tab SYNCHRONOUSLY, in place,
// before any caller ever sees a return value. There is no way to detect and
// undo that after the open() call returns; the only fix is to release an
// inherited name BEFORE calling open with a real URL, so the self-match can
// never occur. Every entry point that opens or re-adopts the named bridge tab
// calls this first.
export function releaseInheritedBridgeWindowName(win = browserWindow()) {
  if (!win) return false;
  try {
    if (win.name !== CARD_BRIDGE_WINDOW_NAME) return false;
    win.name = '';
    return true;
  } catch {
    // window.name can be unwritable in some embedded/test hosts; releasing it
    // is best-effort, and callers still verify the resulting handle below.
    return false;
  }
}

// True when `candidate` is the browsing context we are already running in --
// this window, or (defensively) its top -- so callers never mistake a
// self-match for a distinct, navigable card tab.
function isCurrentBrowsingContext(candidate, win = browserWindow()) {
  if (!candidate || !win) return false;
  if (candidate === win) return true;
  try {
    if (win.top && candidate === win.top) return true;
  } catch {
    /* Cross-origin window.top access can throw; treat as not-current. */
  }
  return false;
}

function clearBridgeHandoffNavigationRetry(expectedWork = null) {
  const work = bridgeHandoffNavigationRetry;
  if (!work || (expectedWork && work !== expectedWork)) return false;
  // Invalidate queued callbacks before invoking browser APIs. A stale callback
  // can then never clear or navigate a successor recovery job, even if cleanup
  // itself synchronously dispatches application work.
  bridgeHandoffNavigationRetry = null;
  if (work.timer != null) {
    try { work.clearTimeout(work.timer); } catch { /* noop */ }
    work.timer = null;
  }
  try { work.owner?.removeEventListener?.('online', work.onOnline); } catch { /* noop */ }
  try { work.owner?.removeEventListener?.('focus', work.onFocus); } catch { /* noop */ }
  try {
    work.document?.removeEventListener?.('visibilitychange', work.onVisibilityChange);
  } catch {
    /* noop */
  }
  work.onOnline = null;
  work.onFocus = null;
  work.onVisibilityChange = null;
  return true;
}

function invalidateBridgeHandoffNavigationContext(expectedFlowId = '') {
  const context = bridgeHandoffNavigationContext;
  if (expectedFlowId && context && context.flowId !== expectedFlowId) return false;
  bridgeHandoffNavigationContext = null;
  clearBridgeHandoffNavigationRetry();
  return true;
}

function normalizeCommissioningFlowId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{16,96}$/.test(value) ? value : '';
}

function handoffExpectedIdentity(correlation = bridgeHandoffCorrelation) {
  return correlation ? {
    id: correlation.expectedCardId,
    firmwareVersion: correlation.expectedFirmwareVersion,
    buildId: correlation.expectedBuildId,
  } : null;
}

export function readLocalChipDefault() {
  const win = browserWindow();
  try {
    return win?.localStorage?.getItem(LOCAL_CHIP_DEFAULT_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeLocalChipDefault(enabled) {
  const win = browserWindow();
  try {
    if (enabled) win?.localStorage?.setItem(LOCAL_CHIP_DEFAULT_KEY, '1');
    else win?.localStorage?.removeItem(LOCAL_CHIP_DEFAULT_KEY);
  } catch {
    /* noop */
  }
}

function dispatchBridgeChange() {
  const win = browserWindow();
  if (!win?.dispatchEvent) return;
  try {
    win.dispatchEvent(new CustomEvent(CARD_BRIDGE_CHANGED_EVENT, { detail: getCardBridgeState() }));
  } catch {
    /* noop */
  }
}

function bridgeTargetClosed(target = bridgeWindow) {
  try {
    return Boolean(target?.closed);
  } catch {
    return false;
  }
}

function clearBridgeTarget({
  host = bridgeHost,
  origin = bridgeOrigin,
  preserveHandoff = false,
} = {}) {
  invalidateBridgeHandoffNavigationContext();
  bridgeReservedWindow = null;
  bridgeSearchWindow = null;
  bridgeWindow = null;
  bridgeOwnerWindow = null;
  bridgeOrigin = origin || '';
  bridgeHost = normalizeCardHost(host || bridgeHost || readStoredCardHost());
  bridgeConnected = false;
  bridgeReady = false;
  bridgeVersion = 0;
  bridgeCard = null;
  bridgeDiscoveredCard = null;
  bridgeIdentityError = '';
  bridgeHandoffAckReady = false;
  bridgeStationIdentityVerified = false;
  bridgeRuntimeCommandReady = false;
  bridgeRuntimePlaybackReady = false;
  bridgeInitialConfigAvailable = false;
  if (!preserveHandoff) {
    bridgeHandoffCorrelation = null;
    bridgeHandoffFlowId = '';
    bridgeInitialConfigAttempted = false;
    bridgeRestoredHandoff = false;
    bridgeRestoredFinalEnvelopeCount = 0;
  }
  bridgeLifecycle += 1;
  clearBlankDiscoveryAuthority();
  dispatchBridgeChange();
}

export function detachCardBridgeForPicker() {
  rejectPendingBridgeRequests('bridge-lost', 'The selected Lightweaver changed.');
  clearBridgeTarget();
}

function rejectPendingBridgeRequests(reason, message) {
  for (const [id, request] of pending) {
    pending.delete(id);
    clearTimeout(request.timer);
    request.reject(bridgeError(message, reason));
  }
}

// Every navigation of the tracked named window crosses a page lifecycle even
// when WindowProxy, host, and origin stay identical. Revoke the old page before
// invoking window.open or assigning location so no response can arrive in the
// browser's navigation gap with stale command authority.
function revokeBridgeForNavigation({
  host = bridgeHost,
  origin = bridgeOrigin,
  reason = 'bridge-navigated',
  message = 'The tracked card page started a new navigation.',
  preserveHandoff = false,
  preserveReservation = false,
} = {}) {
  rejectPendingBridgeRequests(reason, message);
  bridgeSearchWindow = null;
  if (!preserveReservation) bridgeReservedWindow = null;
  bridgeLifecycle += 1;
  clearBlankDiscoveryAuthority();
  bridgeConnected = false;
  bridgeReady = false;
  bridgeVersion = 0;
  bridgeCard = null;
  bridgeDiscoveredCard = null;
  bridgeIdentityError = '';
  bridgeHandoffAckReady = false;
  bridgeStationIdentityVerified = false;
  bridgeRuntimeCommandReady = false;
  bridgeRuntimePlaybackReady = false;
  bridgeInitialConfigAvailable = false;
  if (!preserveHandoff) {
    invalidateBridgeHandoffNavigationContext();
    bridgeHandoffCorrelation = null;
    bridgeHandoffFlowId = '';
    bridgeInitialConfigAttempted = false;
    bridgeRestoredHandoff = false;
    bridgeRestoredFinalEnvelopeCount = 0;
  }
  if (host) bridgeHost = normalizeCardHost(host);
  if (origin) bridgeOrigin = origin;
  dispatchBridgeChange();
}

function rememberBridgeWindow(source) {
  if (!source) return;
  bridgeWindow = source;
  bridgeOwnerWindow = browserWindow();
}

function ownedCardBridgeWindow() {
  if (!bridgeWindow || bridgeTargetClosed() || bridgeOwnerWindow !== browserWindow()) return null;
  return bridgeWindow;
}

// Firmware recovery can inspect a card over direct HTTP while a card page is
// already open. It must not create, navigate, or focus a card popup from its
// background retry loop; closing that popup ends its passive reuse.
export function existingCardBridgeWindow(rawHost = '') {
  const host = normalizeCardHost(rawHost);
  if (!host || !isLocalCardHost(host) || bridgeOwnerWindow !== browserWindow()) return null;
  if (bridgeTargetClosed()) {
    clearBridgeTarget();
    return null;
  }
  return normalizeCardHost(bridgeHost) === host ? ownedCardBridgeWindow() : null;
}

function trackNavigatedBridgeWindow(source, { host, origin, persistHost = true } = {}) {
  if (source) {
    ignoredBridgeWindows.delete(source);
    rememberBridgeWindow(source);
  }
  if (origin) bridgeOrigin = origin;
  if (host) {
    bridgeHost = normalizeCardHost(host);
    if (persistHost && !bridgeHandoffCorrelation) writeStoredCardHost(bridgeHost);
  }
  dispatchBridgeChange();
}

function reuseActiveBridgeWindow(host, origin) {
  if (!ownedCardBridgeWindow() || !bridgeConnected) return null;
  if (normalizeCardHost(bridgeHost) !== normalizeCardHost(host) || bridgeOrigin !== origin) return null;
  try {
    bridgeWindow.focus?.();
  } catch {
    /* Browser focus permission is best-effort. */
  }
  return bridgeWindow;
}

// Gesture-less reconnect: a later window.open to a different host is often
// blocked, but Studio still holds the WindowProxy from the owner's earlier
// click. Assigning location on that named window is how public Studio can
// leave 192.168.4.1 for the remembered station address without another click.
function navigateExistingCardBridgeWindow(host, origin) {
  const target = ownedCardBridgeWindow() || adoptNamedCardBridgeWindow();
  if (!target || bridgeTargetClosed(target)) return null;
  // Defense in depth: adoptNamedCardBridgeWindow already refuses to hand back
  // a self-match, but never assign location on this window itself regardless
  // of how `target` was obtained.
  if (isCurrentBrowsingContext(target)) {
    releaseInheritedBridgeWindowName();
    return null;
  }
  const url = buildCardBridgeLaunchUrl(host);
  revokeBridgeForNavigation({ host, origin });
  trackNavigatedBridgeWindow(target, { host, origin, persistHost: false });
  try {
    target.location.href = url;
  } catch {
    try {
      target.location = url;
    } catch {
      return null;
    }
  }
  try { target.focus?.(); } catch { /* Browser focus permission is best-effort. */ }
  return target;
}

function sameHandoffCorrelation(left, right) {
  return Boolean(left && right)
    && left.host === right.host
    && left.expectedCardId === right.expectedCardId
    && left.expectedFirmwareVersion === right.expectedFirmwareVersion
    && left.expectedBuildId === right.expectedBuildId
    && left.expectedBootId === right.expectedBootId
    && left.handoffGeneration === right.handoffGeneration;
}

function sameHandoffNavigationContext(context, {
  owner, document: ownerDocument, target, url, origin, correlation, flowId,
}) {
  return Boolean(context)
    && context.owner === owner
    && context.document === ownerDocument
    && context.target === target
    && context.url === url
    && context.origin === origin
    && context.flowId === flowId
    && sameHandoffCorrelation(context.correlation, correlation);
}

function sameBridgeNavigationTarget({ owner, document: ownerDocument, target, host, origin }) {
  return browserWindow() === owner
    && browserDocument(owner) === ownerDocument
    && bridgeWindow === target
    && !bridgeTargetClosed(target)
    && normalizeCardHost(bridgeHost) === host
    && bridgeOrigin === origin;
}

function sameExactHandoffCorrelationState({
  owner, document: ownerDocument, origin, correlation, flowId,
}) {
  return browserWindow() === owner
    && browserDocument(owner) === ownerDocument
    && normalizeCardHost(bridgeHost) === correlation.host
    && bridgeOrigin === origin
    && bridgeHandoffFlowId === flowId
    && sameHandoffCorrelation(bridgeHandoffCorrelation, correlation);
}

function sameExactHandoffNavigationState({
  owner, document: ownerDocument, target, origin, correlation, flowId,
}) {
  return sameBridgeNavigationTarget({
    owner,
    document: ownerDocument,
    target,
    host: correlation.host,
    origin,
  })
    && sameExactHandoffCorrelationState({
      owner, document: ownerDocument, origin, correlation, flowId,
    });
}

function sameExactHandoffNavigationWork({
  owner, document: ownerDocument, target, url, origin, correlation, flowId,
}) {
  const work = bridgeHandoffNavigationRetry;
  const contextInput = {
    owner, document: ownerDocument, target, url, origin, correlation, flowId,
  };
  return Boolean(work)
    && work.owner === owner
    && work.document === ownerDocument
    && browserDocument(owner) === ownerDocument
    && work.target === target
    && work.url === url
    && work.origin === origin
    && work.flowId === flowId
    && sameHandoffCorrelation(work.correlation, correlation)
    && sameHandoffNavigationContext(bridgeHandoffNavigationContext, contextInput)
    && work.deadline === bridgeHandoffNavigationContext.deadline
    && work.now() < work.deadline;
}

// A station address is unreachable while the workshop computer is still on the
// card AP. Browsers keep the failed network-error document after WiFi changes;
// they do not reliably retry that cross-subnet navigation themselves. Retain
// the one already-authorized WindowProxy and retry only the exact persisted
// card/boot/generation target. This never opens another popup and never sends an
// acknowledgement or configuration command. The station page's verified ready
// handshake cancels the bounded retry before the handoff orchestrator runs.
function scheduleBridgeHandoffNavigationRetry({ target, url, correlation, flowId }) {
  const owner = browserWindow();
  const ownerDocument = browserDocument(owner);
  const now = typeof owner?.Date?.now === 'function'
    ? () => owner.Date.now()
    : () => Date.now();
  const scheduleTimeout = typeof owner?.setTimeout === 'function'
    ? owner.setTimeout.bind(owner)
    : globalThis.setTimeout.bind(globalThis);
  const cancelTimeout = typeof owner?.clearTimeout === 'function'
    ? owner.clearTimeout.bind(owner)
    : globalThis.clearTimeout.bind(globalThis);
  const origin = cardHostToUrl(correlation.host);
  const contextInput = {
    owner, document: ownerDocument, target, url, origin, correlation, flowId,
  };
  let context = bridgeHandoffNavigationContext;
  if (!sameHandoffNavigationContext(context, contextInput)) {
    invalidateBridgeHandoffNavigationContext();
    context = Object.freeze({
      ...contextInput,
      deadline: now() + WIFI_HANDOFF_NAVIGATION_DEADLINE_MS,
    });
    bridgeHandoffNavigationContext = context;
  }
  if (now() >= context.deadline) {
    clearBridgeHandoffNavigationRetry();
    return { ok: false, reason: 'stale-correlation' };
  }
  const deadline = context.deadline;
  clearBridgeHandoffNavigationRetry();
  const work = {
    owner,
    document: ownerDocument,
    target,
    url,
    origin,
    correlation,
    flowId,
    now,
    setTimeout: scheduleTimeout,
    clearTimeout: cancelTimeout,
    deadline,
    nextDelayIndex: 0,
    timer: null,
    onOnline: null,
    onFocus: null,
    onVisibilityChange: null,
  };
  const isExactActiveWork = () => (
    bridgeHandoffNavigationRetry === work
    && browserWindow() === work.owner
    && browserDocument(work.owner) === work.document
    && bridgeWindow === work.target
    && !bridgeTargetClosed(work.target)
    && bridgeHandoffFlowId === work.flowId
    && sameHandoffCorrelation(bridgeHandoffCorrelation, work.correlation)
    && normalizeCardHost(bridgeHost) === work.correlation.host
    && bridgeOrigin === work.origin
  );
  const scheduleNext = () => {
    if (bridgeHandoffNavigationRetry !== work) return;
    const remaining = work.deadline - work.now();
    if (remaining <= 0) {
      clearBridgeHandoffNavigationRetry(work);
      return;
    }
    const delay = WIFI_HANDOFF_NAVIGATION_RETRY_DELAYS_MS[work.nextDelayIndex]
      ?? WIFI_HANDOFF_NAVIGATION_RETRY_DELAYS_MS.at(-1);
    work.nextDelayIndex += 1;
    work.timer = work.setTimeout(retry, Math.min(delay, remaining));
    work.timer?.unref?.();
  };
  const retry = () => {
    if (bridgeHandoffNavigationRetry !== work) return;
    if (work.timer != null) {
      try { work.clearTimeout(work.timer); } catch { /* noop */ }
      work.timer = null;
    }
    if (work.now() >= work.deadline) {
      clearBridgeHandoffNavigationRetry(work);
      return;
    }
    if (bridgeReady && bridgeConnected && bridgeOrigin === work.origin) {
      clearBridgeHandoffNavigationRetry(work);
      return;
    }
    if (!isExactActiveWork()) {
      clearBridgeHandoffNavigationRetry(work);
      return;
    }
    revokeBridgeForNavigation({
      host: work.correlation.host,
      origin: work.origin,
      preserveHandoff: true,
    });
    // revokeBridgeForNavigation dispatches synchronously. Re-check the exact
    // ownership/correlation after that dispatch before touching WindowProxy.
    if (!isExactActiveWork()) {
      clearBridgeHandoffNavigationRetry(work);
      return;
    }
    try { work.target.location.href = work.url; } catch { /* retry stays bounded */ }
    scheduleNext();
  };
  work.onOnline = retry;
  work.onFocus = retry;
  work.onVisibilityChange = () => {
    if (work.document?.visibilityState === 'visible') retry();
  };
  bridgeHandoffNavigationRetry = work;
  try { owner?.addEventListener?.('online', work.onOnline); } catch { /* noop */ }
  try { owner?.addEventListener?.('focus', work.onFocus); } catch { /* noop */ }
  try {
    ownerDocument?.addEventListener?.('visibilitychange', work.onVisibilityChange);
  } catch {
    /* noop */
  }
  scheduleNext();
  return { ok: true, deadline, work };
}

function applyAuthoritativeBridgeStatus(status, host = bridgeHost, { verifiedCurrentBridge = false } = {}) {
  bridgeRuntimeCommandReady = false;
  bridgeRuntimePlaybackReady = false;
  bridgeInitialConfigAvailable = false;
  bridgeAuthorityLifecycle = -1;
  // Blankness is re-proven from every authoritative envelope, never remembered:
  // the instant a card stops reporting blank, the discovery route closes.
  bridgeBlankEvidence = null;
  bridgeBenchEvidence = null;

  if (bridgeHandoffCorrelation) {
    const authority = inspectFinalStationHandoff({
      status,
      correlation: bridgeHandoffCorrelation,
    });
    if (!authority) {
      bridgeStationIdentityVerified = false;
      bridgeCard = null;
      const stillHandoffReady = acceptWifiHandoff({
        status,
        expectedCard: handoffExpectedIdentity(bridgeHandoffCorrelation),
        expectedBootId: bridgeHandoffCorrelation.expectedBootId,
        lastGeneration: bridgeHandoffCorrelation.handoffGeneration - 1,
      });
      if (!sameHandoffCorrelation(stillHandoffReady, bridgeHandoffCorrelation)) {
        clearWifiHandoffRecovery(bridgeHandoffFlowId);
        invalidateBridgeHandoffNavigationContext(bridgeHandoffFlowId);
      }
      return null;
    }
    try {
      const identity = normalizeCardIdentity(status, host);
      requireExpectedCardIdentity(identity, {
        expected: handoffExpectedIdentity(bridgeHandoffCorrelation),
      });
      bridgeDiscoveredCard = identity;
      bridgeCard = identity;
      bridgeStationIdentityVerified = true;
      bridgeAuthorityLifecycle = bridgeLifecycle;
      if (bridgeRestoredHandoff) {
        bridgeRestoredFinalEnvelopeCount = Math.min(2, bridgeRestoredFinalEnvelopeCount + 1);
      }
      const stableAfterRestore = !bridgeRestoredHandoff || bridgeRestoredFinalEnvelopeCount >= 2;
      bridgeRuntimeCommandReady = stableAfterRestore && authority.runtimeReady;
      bridgeRuntimePlaybackReady = stableAfterRestore && authority.playbackReady;
      bridgeInitialConfigAvailable = Boolean(
        stableAfterRestore
        &&
        authority.blank
        && bridgeHandoffFlowId
        && !bridgeInitialConfigAttempted
      );
      if (stableAfterRestore) bridgeRestoredHandoff = false;
      bridgeIdentityError = bridgeRuntimeCommandReady ? '' : 'runtime-not-ready';
      bridgeHandoffAckReady = false;
      writeStoredCardHost(bridgeHandoffCorrelation.host);
      return authority;
    } catch (error) {
      bridgeStationIdentityVerified = false;
      bridgeCard = null;
      bridgeIdentityError = error?.reason || 'handoff-correlation';
      clearWifiHandoffRecovery(bridgeHandoffFlowId);
      invalidateBridgeHandoffNavigationContext(bridgeHandoffFlowId);
      return null;
    }
  }

  const expected = readPersistedCardIdentity();
  // F13: the same card id on firmware Studio had not written down is an updated
  // card, not a stranger — accept the live firmware, re-learn the note whole,
  // and classify against it. A different card id still lands in the refusal
  // below as `wrong-card`.
  const readiness = classifyPairedCardReadiness(status || {}, { expectedCard: expected });
  if (!expected?.id
    && verifiedCurrentBridge
    && readiness.contractSupported === true
    && readiness.identityValid === true
    && Boolean(readiness.bootId)
    && readiness.state !== 'checking'
    && readiness.state !== 'identity-mismatch') {
    // A complete status from this exact card-page lifecycle is valid discovery
    // even when Studio has no saved pairing. Keep it read-only: the owner must
    // explicitly pair before bridge identity, commands, or update authority
    // can be granted. Without this, the first status retry after a timeout
    // mislabels a healthy factory card as missing firmware identity.
    bridgeDiscoveredCard = normalizeCardIdentity(status, host);
    bridgeStationIdentityVerified = false;
    bridgeCard = null;
    bridgeIdentityError = '';
    return null;
  }
  if (!expected?.id || readiness.state === 'checking' || isDifferentCardMismatch(readiness)) {
    bridgeStationIdentityVerified = false;
    bridgeCard = null;
    bridgeIdentityError = readiness.reason === 'unexpected-card' ? 'wrong-card' : 'identity-missing';
    return null;
  }
  try {
    const identity = normalizeCardIdentity(status, host);
    requireExpectedCardIdentity(identity, { expected });
    bridgeDiscoveredCard = identity;
    bridgeCard = identity;
    bridgeStationIdentityVerified = true;
    bridgeAuthorityLifecycle = bridgeLifecycle;
    bridgeRuntimeCommandReady = readiness.connected === true;
    bridgeRuntimePlaybackReady = readiness.playbackAccess === 'ready';
    // See the STRIP-DISCOVERY DELTA note above. classifyCardReadiness only
    // returns 'blank' when the card reports knownGoodProject false, no
    // projectId, no projectFingerprint, and factory-flash mode or a defaults
    // source — i.e. provably nothing to overwrite. Bound to this page lifecycle
    // so any navigation, reload, or target change invalidates it.
    bridgeBlankEvidence = readiness.state === 'blank'
      ? Object.freeze({
          cardId: identity.id,
          bootId: readiness.bootId,
          host: normalizeCardHost(host),
          lifecycle: bridgeLifecycle,
        })
      : null;
    // The temporary Find-my-strips project is not an owner's known-good
    // project. It is deliberately classified as not ready, but replacing it
    // with the just-discovered real project is the next setup write.
    bridgeBenchEvidence = !bridgeHandoffCorrelation
      && readiness.contractSupported === true
      && readiness.identityValid === true
      && readiness.safeMode === false
      && readiness.runtimePhase === 'ready'
      && Boolean(readiness.bootId)
      && status.provisionalSetup === true
      && status.knownGoodProject === false
      && status.projectId === BENCH_PROJECT_ID
      && status.commandReady === true
      && status.outputReady === true
      && status.configValid === true
      && status.runtimePhase === 'ready'
      && status.safeMode !== true
      ? Object.freeze({ cardId: identity.id, bootId: readiness.bootId,
        host: normalizeCardHost(host), lifecycle: bridgeLifecycle })
      : null;
    bridgeIdentityError = bridgeRuntimeCommandReady ? '' : 'runtime-not-ready';
    rememberVerifiedPairedCardHost(host, identity.id);
    return Object.freeze({
      verified: true,
      commandReady: status.commandReady === true,
      runtimeReady: readiness.connected === true,
      playbackReady: readiness.playbackAccess === 'ready',
      blank: readiness.blank === true,
      readinessState: readiness.state,
    });
  } catch (error) {
    bridgeStationIdentityVerified = false;
    bridgeCard = null;
    bridgeIdentityError = error?.reason || 'identity-missing';
    return null;
  }
}

function isAllowedStudioOrigin(origin = '') {
  return origin === 'https://led.mandalacodes.com'
    || origin === 'https://light.mandalacodes.com'
    || origin === 'https://lightweaver-edw.pages.dev'
    || /^https?:\/\/localhost(:\d+)?$/.test(origin)
    || /^http:\/\/127\.0\.0\.1(:\d+)?$/.test(origin);
}

function currentStudioOrigin(candidate = '') {
  const win = browserWindow();
  for (const value of [win?.location?.origin, win?.location?.href, candidate]) {
    try {
      const origin = new URL(String(value || '')).origin;
      if (isAllowedStudioOrigin(origin)) return origin;
    } catch {
      /* try the next bounded source */
    }
  }
  return '';
}

function setBridgeState({
  source = bridgeWindow,
  origin = bridgeOrigin,
  host = bridgeHost,
  connected = bridgeConnected,
  ready = undefined,
} = {}) {
  const normalizedHost = host ? normalizeCardHost(host) : bridgeHost;
  const targetChanged = Boolean(
    (source && bridgeWindow && source !== bridgeWindow) ||
    (normalizedHost && bridgeHost && normalizedHost !== bridgeHost)
  );
  if (targetChanged) {
    bridgeLifecycle += 1;
    clearBlankDiscoveryAuthority();
    bridgeReady = false;
    bridgeCard = null;
    bridgeDiscoveredCard = null;
    bridgeIdentityError = '';
    bridgeVersion = 0;
    bridgeHandoffAckReady = false;
    bridgeStationIdentityVerified = false;
    bridgeRuntimeCommandReady = false;
    bridgeRuntimePlaybackReady = false;
    bridgeInitialConfigAvailable = false;
  }
  if (source) rememberBridgeWindow(source);
  if (origin) bridgeOrigin = origin;
  if (host) bridgeHost = normalizedHost;
  bridgeConnected = Boolean(connected);
  // `ready` only flips to true on a verified handshake; once true it sticks for
  // the life of this bridge target (cleared by clearBridgeTarget).
  if (ready === true) bridgeReady = true;
  else if (ready === false) bridgeReady = false;
  if (bridgeConnected) bridgeLastSeenAt = Date.now();
  dispatchBridgeChange();
}

function hostFromOrigin(origin = '') {
  try {
    return normalizeCardHost(new URL(origin).host);
  } catch {
    return '';
  }
}

function parseBridgeParams() {
  const win = browserWindow();
  if (!win?.location) return { enabled: false, host: '' };
  const params = new URLSearchParams(win.location.search || '');
  const rawHost = params.get('cardHost') || params.get('host') || '';
  // Only trust a host supplied via URL params if it resolves to a local card
  // address (RFC1918 IPv4 / .local). A public hostname here would let a crafted
  // link point the bridge's target origin at an attacker — drop it and fall
  // back to the stored host instead.
  const host = rawHost && isLocalCardHost(rawHost) ? rawHost : '';
  return {
    enabled: params.get('cardBridge') === '1' || params.get('bridge') === 'card',
    host,
    autoPreview: params.get('studioTakeover') !== '0',
  };
}

export function isCardBridgeLaunch() {
  return parseBridgeParams().enabled;
}

export function cardBridgeAutoPreviewEnabled() {
  const params = parseBridgeParams();
  return Boolean(params.enabled && params.autoPreview);
}

// F24 — the card's own "Edit in Studio" button used to reload the opener tab
// (`opener.location.href = <studio url>`), which lost every bit of Studio's
// in-memory state (bench defect F18; the Studio side of that reload landed in
// #237). Firmware from bridgeVersion 7 on instead posts this message to
// `window.opener` and expects Studio to apply the intent IN THIS TAB, without
// a reload: move the hash (the URL hash is the only store of the current
// screen -- studioRoute.js) and record the edit request the same way the
// URL-boot path already does (cardEditIntent.js reads it straight off
// `window.location.search`), all without ever assigning `location.href`.
// A bench card on older firmware (bridgeVersion 6) never sends this message,
// so this handler is purely additive and inert until a firmware release
// ships it.
function applyOpenStudioBridgeMessage(event, data) {
  // Same two checks the 'ready' handshake and every relay reply already
  // enforce: this must be the exact tracked bridge window, from the exact
  // resolved card origin. A message from any other source -- an untracked
  // window, or a stale target this page no longer tracks -- carries no
  // authority over this tab's own screen.
  if (!bridgeWindow || !event.source || event.source !== bridgeWindow) return;
  if (!bridgeOrigin || event.origin !== bridgeOrigin) return;

  const win = browserWindow();
  if (!win?.location) return;

  let editLook = typeof data.editLook === 'string' ? data.editLook.trim() : '';
  let editPattern = typeof data.editPattern === 'string' ? data.editPattern.trim() : '';

  // Fall back to the href's own query params only when the message carried
  // neither field directly, and only when that href names THIS tab's own
  // origin -- a foreign href cannot smuggle an intent in through a field
  // Studio otherwise trusts unconditionally.
  if (!editLook && !editPattern && typeof data.href === 'string' && data.href) {
    try {
      let currentOrigin = win.location.origin || '';
      if (!currentOrigin) {
        try { currentOrigin = new URL(String(win.location.href || '')).origin; } catch { /* noop */ }
      }
      const hrefUrl = new URL(data.href, win.location.href || currentOrigin || undefined);
      if (currentOrigin && hrefUrl.origin === currentOrigin) {
        editLook = String(hrefUrl.searchParams.get('editLook') || '').trim();
        editPattern = String(hrefUrl.searchParams.get('editPattern') || '').trim();
      }
    } catch {
      /* an unparsable href carries no intent */
    }
  }

  if (editLook || editPattern) {
    // The same storage the URL-boot path reads -- cardEditIntent.js's
    // readCardEditIntent parses window.location.search directly at every
    // call site, so writing the params here is the whole "setter". A
    // replaceState on this document is the only way to move it; a navigation
    // (location.href, location.search assignment) would reload the tab,
    // which is the exact defect this handler exists to fix.
    const params = new URLSearchParams(win.location.search || '');
    params.delete('editPattern');
    params.delete('editLook');
    if (editPattern) params.set('editPattern', editPattern);
    else params.set('editLook', editLook);
    const search = params.toString();
    try {
      win.history?.replaceState?.(
        null,
        '',
        `${win.location.pathname || ''}${search ? `?${search}` : ''}${win.location.hash || ''}`,
      );
    } catch {
      /* a sandboxed embed may refuse history writes; the hash move below still lands */
    }
  }

  // The hash is the only store of the current screen (studioRoute.js) --
  // moving it, and never assigning location.href, is what keeps this tab's
  // in-memory state alive across the hand-over. Patterns' own existing
  // intent-consumption effect (cardEditIntent.js / lw-pattern.jsx) takes it
  // from here, exactly as it already does after the F18 routing.
  win.location.hash = '#screen=pattern';
  try {
    win.focus?.();
  } catch {
    /* focus is best-effort */
  }
  dispatchBridgeChange();
}

function handleBridgeMessage(event) {
  const data = event?.data || {};
  if (data.app !== CARD_BRIDGE_APP) return;
  if (event.source && ignoredBridgeWindows.has(event.source)) return;
  if (bridgeReservedWindow) return;

  if (data.type === 'ready') {
    // Verify the handshake comes from a local card origin before trusting it.
    // event.origin must match the derived card origin (and be a local card
    // host) — otherwise an arbitrary frame could announce itself as the bridge.
    const claimedHost = normalizeCardHost(data.host || hostFromOrigin(event.origin));
    const derivedOrigin = cardHostToUrl(claimedHost);
    if (!isLocalCardHost(claimedHost) || event.origin !== derivedOrigin) return;
    if (bridgeWindow && event.source && event.source !== bridgeWindow) return;
    if (bridgeOrigin && event.origin !== bridgeOrigin) return;
    clearBridgeHandoffNavigationRetry();
    // A card-page reload may retain the exact same WindowProxy and host. Revoke
    // the prior lifecycle synchronously before exposing transport readiness;
    // fresh firmware identity is the only path back to command authority.
    bridgeLifecycle += 1;
    clearBlankDiscoveryAuthority();
    bridgeReady = false;
    bridgeCard = null;
    bridgeDiscoveredCard = null;
    bridgeIdentityError = '';
    bridgeHandoffAckReady = false;
    bridgeStationIdentityVerified = false;
    bridgeRuntimeCommandReady = false;
    bridgeRuntimePlaybackReady = false;
    bridgeInitialConfigAvailable = false;
    bridgeVersion = Number(data.version) || 0;
    setBridgeState({
      source: event.source,
      origin: event.origin,
      host: claimedHost,
      connected: true,
      ready: true,
    });
    void verifyCardBridgeIdentity(claimedHost).catch(() => {
      // Identity failures are surfaced through bridge state; the ready message
      // handler must never create an unhandled async rejection.
    });
    return;
  }

  if (data.type === 'open-studio') {
    applyOpenStudioBridgeMessage(event, data);
    return;
  }

  const request = pending.get(data.id);
  if (!request) return;
  if (
    request.lifecycle !== bridgeLifecycle ||
    (bridgeOrigin && request.origin !== bridgeOrigin) ||
    normalizeCardHost(request.host) !== normalizeCardHost(bridgeHost)
  ) {
    pending.delete(data.id);
    clearTimeout(request.timer);
    request.reject(bridgeError('Ignored a response from an older card target.', 'stale-host'));
    return;
  }
  if (bridgeWindow && event.source && event.source !== bridgeWindow) return;
  if (request.origin && event.origin !== request.origin) return;

  pending.delete(data.id);
  clearTimeout(request.timer);
  // Success and card-declared errors both prove that the exact navigated page
  // loaded. Stop reload recovery only after the request lifecycle, WindowProxy,
  // and target origin have all passed their existing validation. This does not
  // grant bridge readiness or any identity/command authority.
  if (event.source === bridgeWindow
    && Boolean(request.origin)
    && event.origin === request.origin) {
    clearBridgeHandoffNavigationRetry();
  }

  if (data.ok === false) {
    const error = new Error(data.error || 'Card bridge request failed');
    error.reason = data.reason || 'bridge';
    request.reject(error);
    return;
  }

  const responsePayload = data.response ?? data.status ?? { ok: true };
  if (request.type === 'firmware-info') {
    try {
      const identity = normalizeCardIdentity(responsePayload, request.host || bridgeHost);
      if (!identity.id) throw bridgeError('The card firmware did not report a stable identity.', 'identity-missing');
      bridgeDiscoveredCard = identity;
      try {
        requireExpectedCardIdentity(identity, {
          expected: bridgeHandoffCorrelation
            ? handoffExpectedIdentity(bridgeHandoffCorrelation)
            : readPersistedCardIdentity(),
        });
        const sameVerifiedIdentity = bridgeStationIdentityVerified
          && bridgeAuthorityLifecycle === bridgeLifecycle
          && bridgeCard?.id === identity.id
          && bridgeCard?.firmwareVersion === identity.firmwareVersion
          && bridgeCard?.buildId === identity.buildId;
        // A read-only identity refresh cannot establish station authority by
        // itself because it contains no boot/generation proof. It may preserve
        // authority already proven in this exact lifecycle when every identity
        // field still matches. New, partial, or different evidence fails closed.
        bridgeCard = sameVerifiedIdentity || !bridgeHandoffCorrelation ? identity : null;
        bridgeStationIdentityVerified = bridgeHandoffCorrelation
          ? sameVerifiedIdentity
          : true;
        bridgeRuntimeCommandReady = sameVerifiedIdentity && bridgeRuntimeCommandReady;
        bridgeRuntimePlaybackReady = sameVerifiedIdentity && bridgeRuntimePlaybackReady;
        bridgeInitialConfigAvailable = sameVerifiedIdentity && bridgeInitialConfigAvailable;
        bridgeIdentityError = '';
      } catch (error) {
        // Discovery is read-only and must still succeed. Keep commands locked
        // until an explicit first-pair adoption or re-pair verifies this card.
        bridgeCard = null;
        bridgeStationIdentityVerified = false;
        bridgeRuntimeCommandReady = false;
        bridgeRuntimePlaybackReady = false;
        bridgeInitialConfigAvailable = false;
        bridgeIdentityError = error?.reason || 'identity-missing';
        if (bridgeHandoffFlowId) {
          clearWifiHandoffRecovery(bridgeHandoffFlowId);
          invalidateBridgeHandoffNavigationContext(bridgeHandoffFlowId);
        }
      }
    } catch (error) {
      bridgeDiscoveredCard = null;
      bridgeCard = null;
      bridgeStationIdentityVerified = false;
      bridgeRuntimeCommandReady = false;
      bridgeRuntimePlaybackReady = false;
      bridgeInitialConfigAvailable = false;
      bridgeIdentityError = error?.reason || 'identity-missing';
      if (bridgeHandoffFlowId) {
        clearWifiHandoffRecovery(bridgeHandoffFlowId);
        invalidateBridgeHandoffNavigationContext(bridgeHandoffFlowId);
      }
      dispatchBridgeChange();
      request.reject(error);
      return;
    }
  }
  // A response whose origin matches a local card origin is a verified handshake
  // (the request's targetOrigin was already enforced on postMessage), so mark
  // the bridge ready for subsequent privileged sends.
  const verifiedReady = isLocalCardHost(hostFromOrigin(event.origin))
    && (!request.origin || event.origin === request.origin);
  if (request.type === 'status') {
    applyAuthoritativeBridgeStatus(responsePayload, request.host || bridgeHost, {
      verifiedCurrentBridge: verifiedReady,
    });
  }
  if (request.type === 'wifi-handoff-ack') bridgeHandoffAckReady = false;
  // v1 card pages stamp every relay reply with their protocol version, which
  // covers the iframe flow where the ready event can be missed.
  if (verifiedReady && data.version !== undefined) bridgeVersion = Number(data.version) || 0;
  setBridgeState({
    source: event.source,
    origin: event.origin,
    host: data.host || bridgeHost || hostFromOrigin(event.origin),
    connected: true,
    ready: verifiedReady ? true : undefined,
  });
  request.resolve(responsePayload);
}

export function attachCardBridgeListener() {
  const win = browserWindow();
  if (!win) return;
  if (listenerAttached && listenerWindow === win) return;
  if (listenerWindow && listenerWindow !== win) {
    invalidateBridgeHandoffNavigationContext();
    try {
      listenerWindow.removeEventListener?.('message', handleBridgeMessage);
    } catch {
      /* noop */
    }
  }
  win.addEventListener?.('message', handleBridgeMessage);
  listenerWindow = win;
  listenerAttached = true;
}

function adoptNamedCardBridgeWindow() {
  const win = browserWindow();
  if (!win?.open) return null;
  try {
    const source = win.open('', CARD_BRIDGE_WINDOW_NAME);
    if (!source || bridgeTargetClosed(source) || ignoredBridgeWindows.has(source)) return null;
    if (isCurrentBrowsingContext(source, win)) {
      // The name resolved back to THIS window -- there is no separate card
      // tab to adopt (the card page's handoff can leave this Studio tab
      // itself carrying the bridge name; see bootstrapCardBridgeFromOpener's
      // opener-less fallback below). Release the inherited name so nothing
      // downstream ever treats this window as the bridge target, and report
      // that no window was found.
      releaseInheritedBridgeWindowName(win);
      return null;
    }
    return source;
  } catch {
    return null;
  }
}

export function bootstrapCardBridgeFromOpener() {
  const win = browserWindow();
  attachCardBridgeListener();
  const params = parseBridgeParams();
  const bridgeHostWindow = win?.opener || (win?.parent && win.parent !== win ? win.parent : null);
  if (bridgeHostWindow && ignoredBridgeWindows.has(bridgeHostWindow)) return false;
  // An opener/parent, or explicit cardBridge launch params, is what makes this
  // a BOOTSTRAP at all. With neither, this Studio page was not opened by a card
  // page: a live `bridgeWindow` belongs to a flow this same page lifecycle is
  // already driving, and answering "yes, an opener bridge was adopted" makes
  // bootstrapCardLink pay a second ping + firmware-info + status probe against
  // a card that another caller is already verifying. During a WiFi handoff that
  // duplicate lands on a card mid-transition, so it is not merely wasted work.
  if (!params.enabled) return Boolean(bridgeHostWindow && bridgeWindow);
  const host = normalizeCardHost(params.host || readStoredCardHost());
  const origin = cardHostToUrl(host);
  if (bridgeHostWindow) {
    setBridgeState({
      source: bridgeHostWindow,
      origin,
      host,
      // In the card handoff flow Studio often runs inside an iframe hosted by
      // the card page. That parent page is the bridge, but older firmware does
      // not always send a ready event down into the iframe, so trust the explicit
      // cardBridge launch params and verify on the next request.
      connected: true,
    });
    return true;
  }
  // A card page opened from Studio lives in the one named bridge tab. When that
  // page navigates this Studio window back (lwOpenStudio → opener.location),
  // Studio reloads without window.opener — re-adopt the named tab by handle.
  const namedWindow = adoptNamedCardBridgeWindow();
  if (!namedWindow) return false;
  setBridgeState({ source: namedWindow, origin, host, connected: true });
  return true;
}

export function buildCardBridgeLaunchUrl(rawHost = '', studioUrl = '', { attemptToken } = {}) {
  const host = normalizeCardHost(rawHost || readStoredCardHost());
  const url = new URL(`${cardHostToUrl(host)}/`);
  // A fresh query-string token on every call (before the hash is assigned, so
  // it never touches the launch fragment the card page parses). Every caller
  // of this function is already about to open or re-navigate the one named
  // bridge tab -- acquireCardBridgeFromGesture's own early return is what
  // skips calling it at all when the bridge is already verified -- so minting
  // one unconditionally here costs nothing and fixes the case that mattered:
  // a same-named popup left open from an earlier tap or an earlier Studio
  // load, which a byte-identical URL would only focus, not re-execute.
  url.searchParams.set('lwBridgeAttempt', attemptToken || nextBridgeLaunchAttemptToken());
  const fragment = new URLSearchParams({ studioBridge: '1', bridgeUtility: '1' });
  const studioOrigin = currentStudioOrigin(studioUrl);
  if (studioOrigin) fragment.set('studioOrigin', studioOrigin);
  url.hash = fragment.toString();
  return url.href;
}

export function openCardBridge(rawHost = '', {
  autoOpenStudio = false,
  studioUrl = '',
} = {}) {
  const win = browserWindow();
  if (!win?.open) return null;
  attachCardBridgeListener();
  // Release an inherited bridge name from THIS window BEFORE calling
  // win.open with a real URL below. window.open(url, CARD_BRIDGE_WINDOW_NAME)
  // resolves to the current browsing context whenever it already carries
  // that name, and with a non-empty url that self-match navigates this tab
  // in place, synchronously -- there is no return-value check that can undo
  // it after the fact. See releaseInheritedBridgeWindowName above.
  releaseInheritedBridgeWindowName(win);
  const host = normalizeCardHost(rawHost || readStoredCardHost());
  const origin = cardHostToUrl(host);
  const bridgeUrl = buildCardBridgeLaunchUrl(host, studioUrl);
  const opened = win.open(bridgeUrl, CARD_BRIDGE_WINDOW_NAME, cardPageWindowFeatures(win));
  if (!opened || isCurrentBrowsingContext(opened, win)) {
    // Never treat this window as the bridge target, even if some host still
    // resolves the open back to self after the name was released above.
    if (opened) releaseInheritedBridgeWindowName(win);
    return reuseActiveBridgeWindow(host, origin) || navigateExistingCardBridgeWindow(host, origin);
  }
  // window.open runs synchronously inside the user gesture. Revoke only after
  // it returns a real target: a blocked popup did not navigate anything and
  // must not destroy the already-working parent/opener bridge.
  revokeBridgeForNavigation({ host, origin });
  trackNavigatedBridgeWindow(opened, { host, origin, persistHost: false });
  return opened;
}

// Opens the card's own page (visitor UI, settings, playlist views) in the SAME
// named auxiliary tab that openCardBridge uses, so an "open the card page"
// click reuses the one card tab instead of minting a new unnamed tab that races
// the tracked bridge window. The bridge launch fragment does not change the
// visible card UI; it gives that page the exact Studio origin required for its
// ready handshake and subsequent local commands. Returns { ok: true, window }
// on success, or
// { ok: false, reason: 'invalid-host' | 'popup-blocked' } so callers can show
// the existing visible popup-blocked copy.
//
// Safety: a successful navigation revokes the prior lifecycle before control
// returns. A blocked popup navigates nothing, so it preserves an already-live
// same-card parent/opener bridge instead of silently disconnecting Studio.
// `reason` is a caller-side diagnostic label only; it never reaches the URL.
export function openLocalCardPage(rawHost = '', { path = '/', reason = 'open-card-page' } = {}) {
  void reason;
  const win = browserWindow();
  const host = normalizeCardHost(rawHost || readStoredCardHost());
  if (!isLocalCardHost(host)) return { ok: false, reason: 'invalid-host' };
  const origin = cardHostToUrl(host);
  let url;
  try {
    url = new URL(String(path || '/'), `${origin}/`);
  } catch {
    return { ok: false, reason: 'invalid-host' };
  }
  // A crafted path ('//evil.example/') must not steer the named card tab to a
  // non-card origin.
  if (url.origin !== origin) return { ok: false, reason: 'invalid-host' };
  const fragment = new URLSearchParams(url.hash.slice(1));
  fragment.delete('bridgeUtility');
  fragment.set('studioBridge', '1');
  const studioOrigin = currentStudioOrigin();
  if (studioOrigin) fragment.set('studioOrigin', studioOrigin);
  url.hash = fragment.toString();
  if (!win?.open) return { ok: false, reason: 'popup-blocked' };
  attachCardBridgeListener();
  const opened = win.open(url.href, CARD_BRIDGE_WINDOW_NAME, cardPageWindowFeatures(win));
  if (!opened) {
    const active = reuseActiveBridgeWindow(host, origin);
    return active ? { ok: true, window: active } : { ok: false, reason: 'popup-blocked' };
  }
  revokeBridgeForNavigation({ host, origin });
  // Same bookkeeping as openCardBridge: adopt the (possibly reused) named
  // window and drop any prior handshake so identity must re-verify.
  trackNavigatedBridgeWindow(opened, { host, origin, persistHost: false });
  try {
    opened.focus?.();
  } catch {
    /* Browser focus permission is best-effort. */
  }
  return { ok: true, window: opened };
}

// Move the already-authorized named card tab from the setup AP to the exact
// station address proven by acceptWifiHandoff. No popup is opened here: the
// stable WindowProxy is the retry surface while the workstation changes WiFi.
export function retargetCardBridge(rawHost = '', rawCorrelation = {}, { flowId: rawFlowId = '' } = {}) {
  const correlation = normalizeWifiHandoffCorrelation(rawCorrelation);
  const flowId = normalizeCommissioningFlowId(rawFlowId);
  const host = normalizeCardHost(rawHost);
  const owner = browserWindow();
  const ownerDocument = browserDocument(owner);
  if (!correlation || !flowId || host !== correlation.host) {
    return { ok: false, state: 'invalid-correlation', reason: 'invalid-correlation', retryable: false };
  }
  // A replaced top-level Studio window cannot own a WindowProxy acquired by
  // the prior document. Browsers normally tear the module down too; this guard
  // also makes that lifecycle explicit for embedded/test hosts.
  if (listenerWindow && listenerWindow !== owner) {
    rejectPendingBridgeRequests('bridge-missing', 'The Studio bridge owner changed.');
    clearBridgeTarget({ host: bridgeHost, origin: bridgeOrigin });
  }
  if (!bridgeWindow) {
    return { ok: false, state: 'missing-window', reason: 'bridge-missing', retryable: true };
  }
  if (bridgeTargetClosed()) {
    clearBridgeTarget({ host: bridgeHost, origin: bridgeOrigin });
    return { ok: false, state: 'closed-window', reason: 'bridge-closed', retryable: true };
  }
  const studioOrigin = currentStudioOrigin();
  if (!studioOrigin) {
    return { ok: false, state: 'invalid-correlation', reason: 'invalid-studio-origin', retryable: false };
  }

  const previous = bridgeHandoffCorrelation;
  const repeated = sameHandoffCorrelation(previous, correlation) && bridgeHandoffFlowId === flowId;
  if (previous && !repeated) {
    const sameCardBoot = previous.expectedCardId === correlation.expectedCardId
      && previous.expectedFirmwareVersion === correlation.expectedFirmwareVersion
      && previous.expectedBuildId === correlation.expectedBuildId
      && previous.expectedBootId === correlation.expectedBootId;
    if (bridgeHandoffFlowId === flowId
      && (!sameCardBoot || correlation.handoffGeneration <= previous.handoffGeneration)) {
      clearBridgeHandoffNavigationRetry();
      return { ok: false, state: 'stale-correlation', reason: 'stale-correlation', retryable: false };
    }
  }

  const target = bridgeWindow;
  // The setup host stopped being speculative when its status produced the
  // exact card/boot/generation correlation accepted by the Wi-Fi handoff.
  // Preserve that last verified recovery address until the station target
  // proves itself below; an ambiguous network transition can then resume from
  // the setup AP without saving the unverified station address early.
  if (!repeated && normalizeCardHost(bridgeHost) === '192.168.4.1') {
    writeStoredCardHost(bridgeHost);
  }
  const origin = cardHostToUrl(host);
  if (!repeated) {
    // Settle every AP promise and revoke its lifecycle synchronously before the
    // cross-origin location assignment. A delayed AP response can no longer
    // mutate identity or readiness after this point.
    const lifecycleBeforeRevoke = bridgeLifecycle;
    revokeBridgeForNavigation({
      host,
      origin,
      reason: 'bridge-retargeted',
      message: 'The setup-AP bridge was replaced by the correlated station target.',
    });
    if (bridgeLifecycle !== lifecycleBeforeRevoke + 1
      || bridgeHandoffFlowId
      || bridgeHandoffCorrelation
      || !sameBridgeNavigationTarget({
        owner, document: ownerDocument, target, host, origin,
      })) {
      return {
        ok: false, state: 'stale-correlation', reason: 'stale-correlation', retryable: false,
      };
    }
    bridgeHandoffCorrelation = correlation;
    bridgeHandoffFlowId = flowId;
    bridgeInitialConfigAttempted = false;
    // Re-opening the one-shot is what makes a leftover grant dangerous, so the
    // clear belongs beside the re-open and not only inside the revoke above.
    // That revoke has already dropped it today; restating it here means a later
    // edit which moves or removes the revoke cannot silently hand a discovery
    // grant this freshly re-armed handoff write.
    clearBlankDiscoveryAuthority();
    bridgeRestoredHandoff = false;
    bridgeRestoredFinalEnvelopeCount = 0;
    writeWifiHandoffRecovery({ correlation, flowId, ackAttempted: false });
    dispatchBridgeChange();
    if (!sameExactHandoffNavigationState({
      owner, document: ownerDocument, target, origin, correlation, flowId,
    })) {
      return {
        ok: false, state: 'stale-correlation', reason: 'stale-correlation', retryable: false,
      };
    }
  }

  const url = new URL(`${origin}/`);
  url.hash = new URLSearchParams({
    studioBridge: '1',
    wifiHandoff: String(correlation.handoffGeneration),
    expectedCardId: correlation.expectedCardId,
    expectedBootId: correlation.expectedBootId,
    studioOrigin,
  }).toString();
  // Once the station page has answered at the correlated origin, another copy
  // of the same AP evidence is a true no-op. Reloading here would create a
  // brief interval where the old page's authority survived a new navigation.
  if (repeated
    && bridgeReady
    && bridgeOrigin === origin
    && sameExactHandoffNavigationState({
      owner, document: ownerDocument, target, origin, correlation, flowId,
    })) {
    return {
      ok: true,
      state: 'already-retargeted',
      retryable: false,
      window: target,
      host,
      url: url.href,
      correlation,
      repeated: true,
    };
  }
  // The retained exact-context tombstone is checked before revoking the
  // current bridge lifecycle, so expired duplicate evidence is a true no-op.
  const recovery = scheduleBridgeHandoffNavigationRetry({
    target,
    url: url.href,
    correlation,
    flowId,
  });
  if (!recovery.ok) {
    return {
      ok: false,
      state: recovery.reason,
      reason: recovery.reason,
      retryable: false,
      window: target,
      host,
      url: url.href,
      correlation,
      repeated,
    };
  }
  if (!sameExactHandoffNavigationState({
    owner, document: ownerDocument, target, origin, correlation, flowId,
  })
    || bridgeHandoffNavigationRetry !== recovery.work) {
    clearBridgeHandoffNavigationRetry(recovery.work);
    return {
      ok: false,
      state: 'stale-correlation',
      reason: 'stale-correlation',
      retryable: false,
      window: target,
      host,
      url: url.href,
      correlation,
      repeated,
    };
  }
  if (repeated) {
    revokeBridgeForNavigation({ host, origin, preserveHandoff: true });
    if (!sameExactHandoffNavigationState({
      owner, document: ownerDocument, target, origin, correlation, flowId,
    })
      || bridgeHandoffNavigationRetry !== recovery.work) {
      clearBridgeHandoffNavigationRetry(recovery.work);
      return {
        ok: false,
        state: 'stale-correlation',
        reason: 'stale-correlation',
        retryable: false,
        window: target,
        host,
        url: url.href,
        correlation,
        repeated,
      };
    }
  }
  try {
    target.location.href = url.href;
  } catch (cause) {
    return {
      ok: false,
      state: 'navigation-failed',
      reason: 'bridge-navigation-failed',
      retryable: true,
      window: target,
      host,
      url: url.href,
      correlation,
      repeated,
      error: cause,
    };
  }
  return {
    ok: true,
    state: 'retargeted',
    retryable: false,
    window: target,
    host,
    url: url.href,
    correlation,
    repeated,
  };
}

// Reacquire the existing named card tab after a same-tab Studio reload. The
// session record restores only the exact correlation and ack-attempt latch; it
// never restores write authority. Two fresh final-station status envelopes in
// the new Studio lifecycle are still required by both bridge and link layers.
export function restoreCardBridgeHandoff(rawFlowId = '') {
  const flowId = normalizeCommissioningFlowId(rawFlowId);
  const recovery = readWifiHandoffRecovery({ flowId });
  if (!flowId || !recovery) return { ok: false, reason: 'handoff-recovery-missing' };
  const correlation = recovery.correlation;
  if (normalizeCardHost(readStoredCardHost()) !== correlation.host) {
    clearWifiHandoffRecovery(flowId);
    invalidateBridgeHandoffNavigationContext(flowId);
    return { ok: false, reason: 'stale-host' };
  }
  const win = browserWindow();
  const ownerDocument = browserDocument(win);
  const studioOrigin = currentStudioOrigin();
  if (!win?.open || !studioOrigin) return { ok: false, reason: 'bridge-missing' };
  const host = correlation.host;
  const origin = cardHostToUrl(host);
  const url = new URL(`${origin}/`);
  url.hash = new URLSearchParams({
    studioBridge: '1',
    wifiHandoff: String(correlation.handoffGeneration),
    expectedCardId: correlation.expectedCardId,
    expectedBootId: correlation.expectedBootId,
    studioOrigin,
  }).toString();
  const trackedTarget = bridgeWindow;
  const sameTrackedHandoff = Boolean(trackedTarget)
    && bridgeHandoffFlowId === flowId
    && sameHandoffCorrelation(bridgeHandoffCorrelation, correlation);
  if (sameTrackedHandoff) {
    const exactTarget = sameExactHandoffNavigationState({
      owner: win,
      document: ownerDocument,
      target: trackedTarget,
      origin,
      correlation,
      flowId,
    });
    const exactActiveWork = exactTarget && sameExactHandoffNavigationWork({
      owner: win,
      document: ownerDocument,
      target: trackedTarget,
      url: url.href,
      origin,
      correlation,
      flowId,
    });
    const exactVerifiedBridge = exactTarget && bridgeReady && bridgeConnected;
    if (exactActiveWork || exactVerifiedBridge) {
      return {
        ok: true, state: 'already-restored', correlation, flowId,
        ackAttempted: recovery.ackAttempted,
        configAttempted: recovery.configAttempted,
        lifecycle: bridgeLifecycle,
      };
    }
    const staleWork = bridgeHandoffNavigationRetry;
    if (staleWork
      && staleWork.target === trackedTarget
      && staleWork.flowId === flowId
      && sameHandoffCorrelation(staleWork.correlation, correlation)) {
      clearBridgeHandoffNavigationRetry(staleWork);
    }
  } else if (bridgeHandoffCorrelation && (
    bridgeHandoffFlowId !== flowId
    || !sameHandoffCorrelation(bridgeHandoffCorrelation, correlation)
  )) {
    return {
      ok: false, state: 'stale-correlation', reason: 'stale-correlation', retryable: false,
    };
  }

  attachCardBridgeListener();
  const lifecycleBeforeRevoke = bridgeLifecycle;
  revokeBridgeForNavigation({ host, origin });
  if (bridgeLifecycle !== lifecycleBeforeRevoke + 1
    || browserWindow() !== win
    || browserDocument(win) !== ownerDocument
    || normalizeCardHost(bridgeHost) !== host
    || bridgeOrigin !== origin
    || bridgeHandoffFlowId
    || bridgeHandoffCorrelation) {
    return {
      ok: false, state: 'stale-correlation', reason: 'stale-correlation', retryable: false,
    };
  }
  bridgeHandoffCorrelation = correlation;
  bridgeHandoffFlowId = flowId;
  bridgeInitialConfigAttempted = recovery.configAttempted;
  // Same reason as the retarget path: a restored handoff may re-open the
  // one-shot (recovery.configAttempted is false whenever the reload happened
  // before the config went out), so no discovery grant may survive into it.
  clearBlankDiscoveryAuthority();
  bridgeRestoredHandoff = recovery.ackAttempted;
  bridgeRestoredFinalEnvelopeCount = 0;

  const staleRestoreResult = (window = null) => ({
    ok: false,
    state: 'stale-correlation',
    reason: 'stale-correlation',
    retryable: false,
    ...(window ? { window } : {}),
    host,
    url: url.href,
    correlation,
    flowId,
  });
  if (!sameExactHandoffCorrelationState({
    owner: win, document: ownerDocument, origin, correlation, flowId,
  })) return staleRestoreResult();
  let opened = null;
  try {
    opened = win.open(url.href, CARD_BRIDGE_WINDOW_NAME);
  } catch {
    opened = null;
  }
  if (!opened) {
    dispatchBridgeChange();
    return { ok: false, reason: 'popup-blocked', retryable: true };
  }
  if (bridgeTargetClosed(opened)
    || !sameExactHandoffCorrelationState({
      owner: win, document: ownerDocument, origin, correlation, flowId,
    })) return staleRestoreResult(opened);
  trackNavigatedBridgeWindow(opened, { host, origin, persistHost: false });
  if (!sameExactHandoffNavigationState({
    owner: win,
    document: ownerDocument,
    target: opened,
    origin,
    correlation,
    flowId,
  })) return staleRestoreResult(opened);
  const navigationRecovery = scheduleBridgeHandoffNavigationRetry({
    target: opened,
    url: url.href,
    correlation,
    flowId,
  });
  if (!navigationRecovery.ok) return staleRestoreResult(opened);
  const ownsRecovery = () => (
    bridgeHandoffNavigationRetry === navigationRecovery.work
    && sameExactHandoffNavigationState({
      owner: win,
      document: ownerDocument,
      target: opened,
      origin,
      correlation,
      flowId,
    })
  );
  if (!ownsRecovery()) {
    clearBridgeHandoffNavigationRetry(navigationRecovery.work);
    return staleRestoreResult(opened);
  }
  try { opened.focus?.(); } catch { /* best effort */ }
  if (!ownsRecovery()) {
    clearBridgeHandoffNavigationRetry(navigationRecovery.work);
    return staleRestoreResult(opened);
  }
  return {
    ok: true, state: 'restored', window: opened, host, url: url.href,
    correlation, flowId, ackAttempted: recovery.ackAttempted,
    configAttempted: recovery.configAttempted,
    lifecycle: bridgeLifecycle,
  };
}

export function getCardBridgeState() {
  const identityVerified = bridgeStationIdentityVerified;
  return {
    connected: bridgeConnected,
    // True once a handshake (ready event or verified response) confirmed the
    // bridge speaks from the local card origin.
    verified: bridgeReady,
    // Bridge protocol version the card reported (0 = legacy firmware).
    version: bridgeVersion,
    card: bridgeCard,
    discoveredCard: bridgeDiscoveredCard,
    identityError: bridgeIdentityError,
    identityVerified,
    stationIdentityVerified: bridgeStationIdentityVerified,
    runtimeCommandReady: bridgeRuntimeCommandReady,
    runtimePlaybackReady: bridgeRuntimePlaybackReady,
    initialConfigAuthority: bridgeInitialConfigAvailable,
    // Monotonic target generation. A card-page reload can keep the same
    // WindowProxy, host, and card identity, so consumers need this to revoke
    // readiness evidence from the previous page lifecycle.
    lifecycle: bridgeLifecycle,
    handoffCorrelation: bridgeHandoffCorrelation,
    handoffFlowId: bridgeHandoffFlowId,
    handoffAckReady: bridgeHandoffAckReady,
    handoffReloadRecovery: bridgeRestoredHandoff,
    handoffReloadEnvelopeCount: bridgeRestoredFinalEnvelopeCount,
    host: bridgeHost || readStoredCardHost(),
    origin: bridgeOrigin || cardHostToUrl(bridgeHost || readStoredCardHost()),
    lastSeenAt: bridgeLastSeenAt,
    open: Boolean(bridgeWindow),
  };
}

// STRIP-DISCOVERY DELTA — see the note beside bridgeDiscoveryAuthority.
//
// Grant the one-shot initial-config authority to a discovery flow for a card
// that is provably blank RIGHT NOW on this bridge. Refuses (never throws) with
// a reason a panel can show. Repeated calls for the same flow are idempotent;
// the write itself is still one-shot.
export function authorizeBlankCardDiscoveryConfig({ host = '', flowId: rawFlowId = '' } = {}) {
  const flowId = normalizeCommissioningFlowId(rawFlowId);
  const resolvedHost = normalizeCardHost(host || bridgeHost);
  if (!flowId) return { ok: false, reason: 'invalid-flow' };
  // A real WiFi-handoff commissioning is in progress: that route owns the
  // authority and this one must never race it.
  if (bridgeHandoffCorrelation || bridgeHandoffFlowId) return { ok: false, reason: 'handoff-active' };
  if (!bridgeConnected || !bridgeReady || !bridgeWindow || bridgeTargetClosed()) {
    return { ok: false, reason: 'bridge-missing' };
  }
  if (!bridgeStationIdentityVerified || !bridgeCard?.id) return { ok: false, reason: 'identity-missing' };
  if (bridgeAuthorityLifecycle !== bridgeLifecycle) return { ok: false, reason: 'stale-host' };
  if (normalizeCardHost(bridgeHost) !== resolvedHost) return { ok: false, reason: 'stale-host' };
  if (!bridgeBlankEvidence
    || bridgeBlankEvidence.lifecycle !== bridgeLifecycle
    || bridgeBlankEvidence.cardId !== bridgeCard.id
    || bridgeBlankEvidence.host !== resolvedHost) {
    return { ok: false, reason: 'card-not-blank' };
  }
  if (bridgeInitialConfigAttempted) return { ok: false, reason: 'authority-spent' };
  bridgeDiscoveryAuthority = Object.freeze({
    flowId,
    host: resolvedHost,
    cardId: bridgeCard.id,
    bootId: bridgeBlankEvidence.bootId,
    lifecycle: bridgeLifecycle,
  });
  dispatchBridgeChange();
  return { ok: true, reason: '', cardId: bridgeCard.id, host: resolvedHost };
}

function blankDiscoveryAuthorityMatches(rawFlowId = '', rawHost = '') {
  const flowId = normalizeCommissioningFlowId(rawFlowId);
  const resolvedHost = normalizeCardHost(rawHost || bridgeHost);
  return Boolean(
    flowId
    && bridgeDiscoveryAuthority
    && bridgeDiscoveryAuthority.flowId === flowId
    && bridgeDiscoveryAuthority.host === resolvedHost
    // Every teardown path (clearBridgeTarget, revokeBridgeForNavigation, a
    // changed setBridgeState target) bumps the lifecycle, so this single
    // comparison is what makes the grant non-transferable across page
    // lifecycles, reloads, and card swaps.
    && bridgeDiscoveryAuthority.lifecycle === bridgeLifecycle
    && bridgeAuthorityLifecycle === bridgeLifecycle
    && bridgeConnected
    && bridgeReady
    && bridgeStationIdentityVerified
    && bridgeCard?.id === bridgeDiscoveryAuthority.cardId
    && normalizeCardHost(bridgeHost) === resolvedHost
    && !bridgeHandoffCorrelation
    && !bridgeInitialConfigAttempted
    && Boolean(bridgeBlankEvidence)
    && bridgeBlankEvidence.lifecycle === bridgeLifecycle,
  );
}

export function hasBlankCardDiscoveryConfigAuthority({ host = '', flowId = '' } = {}) {
  return blankDiscoveryAuthorityMatches(flowId, host);
}

export function hasCardBridgeInitialConfigAuthority({ host = '', flowId: rawFlowId = '' } = {}) {
  const flowId = normalizeCommissioningFlowId(rawFlowId);
  const resolvedHost = normalizeCardHost(host || bridgeHost);
  return Boolean(
    flowId
    && bridgeConnected
    && bridgeReady
    && bridgeAuthorityLifecycle === bridgeLifecycle
    && bridgeStationIdentityVerified
    && bridgeInitialConfigAvailable
    && !bridgeInitialConfigAttempted
    && bridgeHandoffCorrelation
    && bridgeHandoffFlowId === flowId
    && bridgeHandoffCorrelation.host === resolvedHost
    && normalizeCardHost(bridgeHost) === resolvedHost
  );
}

export function clearCardBridgeHandoff(rawFlowId = '') {
  const flowId = normalizeCommissioningFlowId(rawFlowId);
  if (!flowId || flowId !== bridgeHandoffFlowId) return false;
  invalidateBridgeHandoffNavigationContext(flowId);
  bridgeHandoffCorrelation = null;
  bridgeHandoffFlowId = '';
  bridgeHandoffAckReady = false;
  bridgeStationIdentityVerified = false;
  bridgeRuntimeCommandReady = false;
  bridgeRuntimePlaybackReady = false;
  bridgeInitialConfigAvailable = false;
  bridgeInitialConfigAttempted = false;
  bridgeRestoredHandoff = false;
  bridgeRestoredFinalEnvelopeCount = 0;
  bridgeCard = null;
  bridgeIdentityError = '';
  // Re-opening the one-shot without a lifecycle bump: any discovery grant made
  // against the card this teardown just dropped must go with it.
  clearBlankDiscoveryAuthority();
  clearWifiHandoffRecovery(flowId);
  dispatchBridgeChange();
  return true;
}

// Convert a successfully restored replacement from handoff-scoped identity to
// the ordinary persisted pairing before clearing the correlation. Callers must
// reach this only after independent project readback has succeeded.
export function adoptCommissionedCardBridgeIdentity(rawFlowId = '') {
  const flowId = normalizeCommissioningFlowId(rawFlowId);
  if (!flowId || flowId !== bridgeHandoffFlowId || !bridgeHandoffCorrelation) return null;
  if (!bridgeConnected
    || !bridgeReady
    || bridgeAuthorityLifecycle !== bridgeLifecycle
    || !bridgeStationIdentityVerified
    || !bridgeCard?.id) {
    throw bridgeError(
      'The commissioned replacement card lost exact bridge authority before pairing completed.',
      bridgeIdentityError || 'identity-missing',
    );
  }
  requireExpectedCardIdentity(bridgeCard, {
    expected: handoffExpectedIdentity(bridgeHandoffCorrelation),
  });
  if (!adoptExpectedCardIdentity(bridgeCard)) {
    throw bridgeError('Could not save the commissioned replacement card identity.', 'identity-storage');
  }
  const adopted = bridgeCard;
  invalidateBridgeHandoffNavigationContext(flowId);
  bridgeHandoffCorrelation = null;
  bridgeHandoffFlowId = '';
  bridgeHandoffAckReady = false;
  bridgeInitialConfigAvailable = false;
  bridgeInitialConfigAttempted = false;
  bridgeRestoredHandoff = false;
  bridgeRestoredFinalEnvelopeCount = 0;
  // Same reason as clearCardBridgeHandoff: the one-shot re-opens here without a
  // lifecycle bump, so no discovery grant may survive into it.
  clearBlankDiscoveryAuthority();
  clearWifiHandoffRecovery(flowId);
  bridgeIdentityError = bridgeRuntimeCommandReady ? '' : 'runtime-not-ready';
  dispatchBridgeChange();
  return adopted;
}

function requireDiscoveredBridgeCard(rawHost = bridgeHost) {
  const host = normalizeCardHost(rawHost || bridgeHost || readStoredCardHost());
  if (!bridgeReady || normalizeCardHost(bridgeHost) !== host) {
    throw bridgeError('The discovered card belongs to an older bridge host.', 'stale-host');
  }
  if (!bridgeDiscoveredCard?.id) {
    throw bridgeError('Discover the card identity before pairing it.', 'identity-missing');
  }
  return bridgeDiscoveredCard;
}

async function reverifyDiscoveredBridgeCard(rawHost = bridgeHost, { expectedCard = null, observedCardId = '' } = {}) {
  const identity = requireDiscoveredBridgeCard(rawHost);
  if (observedCardId && identity.id !== observedCardId) {
    throw bridgeError('The card found has changed. Check the card now shown before pairing.', 'wrong-card');
  }
  const host = normalizeCardHost(rawHost || bridgeHost);
  const lifecycle = bridgeLifecycle;
  const status = await sendCardBridgeRequest('status', { cache: 'no-store', nonce: Date.now() }, {
    host,
    retryOnTimeout: false,
  });
  // `identity` is the card's own discovered read-back, so its firmware differs
  // from this status only when the card rebooted onto another build between the
  // two reads — an update landing mid-pair, not a different card. Only a
  // different id may stop the pairing (F13).
  const readiness = classifyPairedCardReadiness(status || {}, { expectedCard: identity });
  if (readiness.state === 'checking' || isDifferentCardMismatch(readiness)) {
    throw bridgeError(
      'Studio could not reverify the full card status before pairing it.',
      readiness.reason === 'unexpected-card' ? 'wrong-card' : 'identity-missing',
    );
  }
  if (expectedCard) {
    const fresh = normalizeCardIdentity(status, host);
    if (fresh.id !== expectedCard.id
      || fresh.firmwareVersion !== expectedCard.firmwareVersion
      || fresh.buildId !== expectedCard.buildId
      || Number(fresh.buildNumber) !== Number(expectedCard.buildNumber)
      || host !== normalizeCardHost(expectedCard.host)) {
      throw bridgeError('The card changed since USB verification. Reopen the selected card before pairing.', 'wrong-card');
    }
  }
  if (bridgeLifecycle !== lifecycle || normalizeCardHost(bridgeHost) !== host || bridgeDiscoveredCard?.id !== identity.id) {
    throw bridgeError('The card page changed while Studio was pairing it.', 'stale-host');
  }
  return identity;
}

export async function adoptDiscoveredCardBridgeIdentity(rawHost = bridgeHost, { expectedCard = null, observedCardId = '', signal } = {}) {
  signal?.throwIfAborted();
  const pairedAtStart = readPersistedCardIdentity()?.id || '';
  const identity = await reverifyDiscoveredBridgeCard(rawHost, { expectedCard, observedCardId });
  signal?.throwIfAborted();
  if (expectedCard && (
    identity.id !== expectedCard.id
    || identity.firmwareVersion !== expectedCard.firmwareVersion
    || identity.buildId !== expectedCard.buildId
    || Number(identity.buildNumber) !== Number(expectedCard.buildNumber)
    || normalizeCardHost(rawHost || bridgeHost) !== normalizeCardHost(expectedCard.host)
  )) {
    throw bridgeError('The card changed since USB verification. Reopen the selected card before pairing.', 'wrong-card');
  }
  const expected = readPersistedCardIdentity();
  if ((expected?.id || '') !== pairedAtStart) {
    throw bridgeError('The paired card changed in another tab. Check the card now shown before pairing.', 'connection-superseded');
  }
  if (expected?.id) {
    const comparison = compareCardIdentity(expected, identity);
    if (!comparison.ok) {
      throw bridgeError('Use the explicit re-pair action to replace the expected Lightweaver card.', comparison.reason);
    }
  }
  if (!adoptExpectedCardIdentity(identity)) {
    throw bridgeError('Could not save the paired Lightweaver identity.', 'identity-storage');
  }
  writeStoredCardHost(rawHost || bridgeHost);
  bridgeCard = identity;
  bridgeIdentityError = '';
  dispatchBridgeChange();
  return identity;
}

export async function rePairDiscoveredCardBridgeIdentity(rawHost = bridgeHost, { observedCardId = '', signal } = {}) {
  signal?.throwIfAborted();
  const pairedAtStart = readPersistedCardIdentity()?.id || '';
  const identity = await reverifyDiscoveredBridgeCard(rawHost, { observedCardId });
  signal?.throwIfAborted();
  if ((readPersistedCardIdentity()?.id || '') !== pairedAtStart) {
    throw bridgeError('The paired card changed in another tab. Check the card now shown before pairing.', 'connection-superseded');
  }
  if (!adoptExpectedCardIdentity(identity)) {
    throw bridgeError('Could not replace the paired Lightweaver identity.', 'identity-storage');
  }
  writeStoredCardHost(rawHost || bridgeHost);
  bridgeCard = identity;
  bridgeIdentityError = '';
  dispatchBridgeChange();
  return identity;
}

export async function verifyCardBridgeIdentity(rawHost = bridgeHost) {
  const expectedHost = normalizeCardHost(rawHost || bridgeHost || readStoredCardHost());
  const expectedWindow = bridgeWindow;
  const expectedLifecycle = bridgeLifecycle;
  const expectedHandoffCorrelation = bridgeHandoffCorrelation;
  try {
    const response = await sendCardBridgeRequest('firmware-info', {}, { host: expectedHost });
    const identity = normalizeCardIdentity(response, expectedHost);
    if (!identity.id) throw bridgeError('The card firmware did not report a stable identity.', 'identity-missing');
    if (bridgeWindow !== expectedWindow || normalizeCardHost(bridgeHost) !== expectedHost || bridgeLifecycle !== expectedLifecycle) {
      throw bridgeError('Ignored identity from an older card connection.', 'stale-host');
    }
    requireExpectedCardIdentity(identity, {
      expected: expectedHandoffCorrelation
        ? handoffExpectedIdentity(expectedHandoffCorrelation)
        : readPersistedCardIdentity(),
    });
    if (expectedHandoffCorrelation) {
      const status = await sendCardBridgeRequest('status', { cache: 'no-store', nonce: Date.now() }, {
        host: expectedHost,
        retryOnTimeout: false,
      });
      if (bridgeHandoffCorrelation !== expectedHandoffCorrelation) {
        throw bridgeError('The active WiFi handoff changed during station verification.', 'handoff-correlation');
      }
      const finalStationVerified = isFinalStationHandoff({
        status,
        correlation: expectedHandoffCorrelation,
      });
      if (!finalStationVerified) {
        const readyCorrelation = acceptWifiHandoff({
          status,
          expectedCard: {
            id: expectedHandoffCorrelation.expectedCardId,
            firmwareVersion: expectedHandoffCorrelation.expectedFirmwareVersion,
            buildId: expectedHandoffCorrelation.expectedBuildId,
          },
          expectedBootId: expectedHandoffCorrelation.expectedBootId,
          lastGeneration: expectedHandoffCorrelation.handoffGeneration - 1,
        });
        if (!sameHandoffCorrelation(readyCorrelation, expectedHandoffCorrelation)) {
          throw bridgeError(
            'The station card page did not match the active WiFi handoff.',
            'handoff-correlation',
          );
        }
        // This exact status is sufficient only for the one acknowledgement.
        // General card commands stay locked until transition:'station' arrives.
        bridgeHandoffAckReady = true;
        bridgeCard = null;
        bridgeIdentityError = 'handoff-awaiting-ack';
        dispatchBridgeChange();
        return identity;
      }
      if (!bridgeStationIdentityVerified || bridgeCard?.id !== identity.id) {
        throw bridgeError('The card status did not verify mutation authority for this lifecycle.', 'identity-missing');
      }
    } else {
      bridgeCard = identity;
      bridgeStationIdentityVerified = true;
    }
    bridgeCard = identity;
    bridgeHandoffAckReady = false;
    bridgeIdentityError = bridgeRuntimeCommandReady ? '' : 'runtime-not-ready';
    dispatchBridgeChange();
    return identity;
  } catch (error) {
    if (bridgeWindow === expectedWindow && normalizeCardHost(bridgeHost) === expectedHost && bridgeLifecycle === expectedLifecycle) {
      bridgeCard = null;
      bridgeHandoffAckReady = false;
      bridgeStationIdentityVerified = false;
      bridgeRuntimeCommandReady = false;
      bridgeRuntimePlaybackReady = false;
      bridgeInitialConfigAvailable = false;
      bridgeIdentityError = error?.reason || 'identity-missing';
      dispatchBridgeChange();
    }
    throw error;
  }
}

export function getCardBridgeVersion() {
  return bridgeVersion;
}

// Reserve the one stable card tab while the browser still considers the click
// a user gesture. Discovery can then finish asynchronously and navigate this
// exact WindowProxy without asking Chromium to create another popup.
export function reserveCardBridgeWindow() {
  const win = browserWindow();
  if (!win?.open) return null;
  try {
    const opened = win.open('', CARD_BRIDGE_WINDOW_NAME, cardPageWindowFeatures(win));
    // Opening a named target can replace a live card document with the blank
    // reservation. Its old origin/identity must never retain authority during
    // the subsequent asynchronous discovery gap.
    if (opened) {
      revokeBridgeForNavigation();
      bridgeReservedWindow = opened;
    }
    return opened;
  } catch {
    return null;
  }
}

export function cancelReservedCardBridgeWindow(target) {
  if (!target || bridgeReservedWindow !== target) return false;
  bridgeReservedWindow = null;
  try {
    target.close?.();
  } catch {
    /* Closing a script-opened reservation is best-effort. */
  }
  clearBridgeTarget();
  return true;
}

// A Find click can reserve one page while direct LAN permission is still
// attached to the gesture. Only an empty page acquired here may be navigated
// or closed. An already-open card page keeps its own lifecycle and authority.
export function startCardBridgeSearch() {
  const win = browserWindow();
  if (!win?.open) return null;
  attachCardBridgeListener();
  if (bridgeWindow && bridgeOwnerWindow === win && !bridgeTargetClosed()) {
    const current = bridgeWindow;
    const host = getCardBridgeState().host;
    return {
      host,
      navigate: nextHost => current === bridgeWindow && !bridgeTargetClosed(current) && nextHost === host,
      current: () => current === bridgeWindow && !bridgeTargetClosed(current),
      finish: () => {},
    };
  }
  releaseInheritedBridgeWindowName(win);
  let target;
  try {
    target = win.open('', CARD_BRIDGE_WINDOW_NAME, cardPageWindowFeatures(win));
    if (!target || isCurrentBrowsingContext(target, win) || target.location?.href !== 'about:blank') return null;
    if (target.document?.body) {
      target.document.title = 'Finding your Lightweaver card';
      target.document.body.textContent = 'Lightweaver Studio is looking for your card. Return to the Studio tab to see progress.';
    }
  } catch {
    return null;
  }
  bridgeReservedWindow = target;
  bridgeSearchWindow = target;
  ignoredBridgeWindows.delete(target);
  return {
    current: () => bridgeSearchWindow === target && !bridgeTargetClosed(target),
    navigate(host) {
      if (bridgeSearchWindow !== target || bridgeTargetClosed(target) || bridgeHandoffCorrelation) return false;
      const next = bridgeReservedWindow === target
        ? navigateReservedCardBridgeWindow(target, host)
        : renavigateTrackedBridgeWindow(target, host);
      if (!next) return false;
      bridgeSearchWindow = target;
      return true;
    },
    finish(keepPage) {
      if (bridgeSearchWindow !== target) return;
      bridgeSearchWindow = null;
      if (keepPage) return;
      ignoredBridgeWindows.add(target);
      rejectPendingBridgeRequests('bridge-closed', 'The card search ended.');
      if (bridgeReservedWindow === target || bridgeWindow === target) clearBridgeTarget();
      try { target.close?.(); } catch { /* Script-opened window may already be closed. */ }
    },
  };
}

// Re-navigate an already-tracked bridge WindowProxy to a fresh launch URL.
// Shared by navigateReservedCardBridgeWindow (below, gated on the reservation
// so only the exact window a caller just reserved can be claimed) and by the
// halfway nudge in acquireCardBridgeFromGesture (which must re-navigate the
// window it already opened via openCardBridge -- a window that was never
// reserved through reserveCardBridgeWindow at all). The nudge used to call
// navigateReservedCardBridgeWindow directly, whose reservation guard can never
// pass there: reserveCardBridgeWindow's only current caller clears
// bridgeReservedWindow the instant that first navigation completes, so by the
// time the nudge's timer fires several seconds later, bridgeReservedWindow is
// never still equal to the window being nudged. That made the nudge dead code
// on every path -- see THINKING.md.
function renavigateTrackedBridgeWindow(target, host, studioUrl) {
  if (!target || bridgeTargetClosed(target) || !isLocalCardHost(host)) return null;
  const origin = cardHostToUrl(host);
  const url = buildCardBridgeLaunchUrl(host, studioUrl);
  revokeBridgeForNavigation({ host, origin, preserveReservation: true });
  trackNavigatedBridgeWindow(target, { host, origin, persistHost: false });
  try {
    target.location.href = url;
  } catch {
    try {
      target.location = url;
    } catch {
      clearBridgeTarget({ host, origin });
      return null;
    }
  }
  return target;
}

function navigateReservedCardBridgeWindow(target, host, studioUrl) {
  if (!target || bridgeReservedWindow !== target) return null;
  if (bridgeTargetClosed(target) || !isLocalCardHost(host)) {
    cancelReservedCardBridgeWindow(target);
    return null;
  }
  const navigated = renavigateTrackedBridgeWindow(target, host, studioUrl);
  // Navigation has now been initiated (or definitively failed) with the new
  // origin already installed. Keep the gate closed through the assignment
  // itself so synchronous straggler events from the outgoing document cannot
  // regain authority in that gap. A failed navigation already cleared this via
  // clearBridgeTarget inside renavigateTrackedBridgeWindow; clearing it again
  // here is a harmless no-op in that case.
  bridgeReservedWindow = null;
  return navigated;
}

export function acquireCardBridgeFromGesture(rawHost = '', {
  studioUrl = '',
  // The card serves its page from an ESP32 over Wi-Fi — tens of kilobytes to a
  // phone that may also be throttling the new tab because it is in the
  // background. Ten seconds was optimistic, and the owner's reward for a slow
  // load was "the card page opened but did not answer", which reads as a
  // network fault rather than "wait a moment longer".
  timeoutMs = 30000,
  acceptDiscovered = false,
  reservedWindow = null,
} = {}) {
  const win = browserWindow();
  const host = normalizeCardHost(rawHost || readStoredCardHost());
  const acquisitionKey = `${host}:${acceptDiscovered ? 'discovered' : 'verified'}`;
  attachCardBridgeListener();
  bootstrapCardBridgeFromOpener();

  const current = getCardBridgeState();
  const expectedIdentityFailed = state => Boolean(readPersistedCardIdentity()?.id)
    && Boolean(state?.identityError)
    && !state?.identityVerified;
  const currentExpectedIdentityFailed = expectedIdentityFailed(current);
  const currentEvidenceReady = current.identityVerified || (
    acceptDiscovered
    && !currentExpectedIdentityFailed
    && current.verified
    && Boolean(current.discoveredCard?.id)
  );
  if (currentEvidenceReady && !bridgeTargetClosed() && normalizeCardHost(current.host) === host) {
    return { window: bridgeWindow, ready: Promise.resolve(current) };
  }

  const existing = bridgeAcquisitions.get(acquisitionKey);
  if (existing) return existing;

  let timer = null;
  let nudgeTimer = null;
  let settle = null;
  const ready = new Promise((resolve, reject) => {
    settle = { resolve, reject };
  });
  const attempt = { window: null, ready };
  bridgeAcquisitions.set(acquisitionKey, attempt);

  const cleanup = () => {
    if (timer) clearTimeout(timer);
    if (nudgeTimer) clearTimeout(nudgeTimer);
    win?.removeEventListener?.(CARD_BRIDGE_CHANGED_EVENT, onBridgeChange);
    if (bridgeAcquisitions.get(acquisitionKey) === attempt) bridgeAcquisitions.delete(acquisitionKey);
  };
  const resolveWhenVerified = (state = getCardBridgeState()) => {
    const hostMatches = normalizeCardHost(state?.host) === host;
    if (expectedIdentityFailed(state)) {
      cleanup();
      settle.reject(bridgeError('The card page did not verify the paired Lightweaver identity.', state.identityError));
      return true;
    }
    const discoveryReady = acceptDiscovered
      && state?.verified
      && hostMatches
      && Boolean(state?.discoveredCard?.id);
    if (discoveryReady) {
      cleanup();
      try {
        win?.focus?.();
      } catch {
        /* Browser focus permission is best-effort. */
      }
      settle.resolve(state);
      return true;
    }
    if (state?.identityError && !state?.identityVerified) {
      cleanup();
      settle.reject(bridgeError('The card page did not verify the paired Lightweaver identity.', state.identityError));
      return true;
    }
    if (!state?.identityVerified || !hostMatches) return false;
    cleanup();
    try {
      win?.focus?.();
    } catch {
      /* Browser focus permission is best-effort. */
    }
    settle.resolve(state);
    return true;
  };
  function onBridgeChange(event) {
    resolveWhenVerified(event?.detail || getCardBridgeState());
  }

  win?.addEventListener?.(CARD_BRIDGE_CHANGED_EVENT, onBridgeChange);

  // Keep this before any asynchronous boundary: popup permission is attached
  // to the user's pattern-click gesture, and the stable name reuses one tab.
  const opened = reservedWindow
    ? navigateReservedCardBridgeWindow(reservedWindow, host, studioUrl)
    : openCardBridge(host, { autoOpenStudio: false, studioUrl });
  attempt.window = opened;
  if (!opened) {
    cleanup();
    const reservationClosed = Boolean(reservedWindow && bridgeTargetClosed(reservedWindow));
    settle.reject(bridgeError(
      reservationClosed
        ? 'The reserved Lightweaver card window was closed before it could connect.'
        : reservedWindow
          ? 'The reserved Lightweaver card window could not navigate to the card.'
          : 'Allow the Lightweaver card window, then try the pattern again.',
      reservationClosed ? 'bridge-closed' : reservedWindow ? 'bridge-navigation-failed' : 'popup-blocked',
    ));
    return attempt;
  }

  if (resolveWhenVerified()) return attempt;
  // A tab reused by name from an earlier session is already loaded and has no
  // live `window.opener`, so it will never post its ready handshake however
  // long we wait — silence that looks identical to a slow card. Re-navigating
  // it re-runs the page with a fresh opener and the studioOrigin fragment,
  // which is the whole handshake. Once only, and only if it is still open.
  // This calls renavigateTrackedBridgeWindow directly (not
  // navigateReservedCardBridgeWindow) because `opened` here is whatever
  // openCardBridge just returned, which was never reserved through
  // reserveCardBridgeWindow -- a reservation guard on this call could never
  // pass.
  let renavigated = false;
  const halfway = Math.max(0, Number(timeoutMs) || 0) / 2;
  nudgeTimer = setTimeout(() => {
    if (renavigated || !opened || bridgeTargetClosed(opened)) return;
    if (getCardBridgeState()?.verified) return;
    renavigated = true;
    try {
      renavigateTrackedBridgeWindow(opened, host, studioUrl);
    } catch {
      /* A tab we cannot navigate is one the timeout below will report. */
    }
  }, halfway);
  timer = setTimeout(() => {
    cleanup();
    settle.reject(bridgeError(
      'The card page opened but did not answer. Check that this device is on the card\'s Wi-Fi.',
      'bridge-timeout',
    ));
  }, Math.max(0, Number(timeoutMs) || 0));

  return attempt;
}

// When Studio wants a v1 feature (e.g. 'frame' streaming) but the connected
// card page reported an older protocol, return what's missing so the UI can
// say "card firmware needs an update — open Flash". Returns null when the
// feature is supported.
export function cardBridgeFeatureGap(feature) {
  const required = CARD_BRIDGE_FEATURE_VERSIONS[feature] ?? 0;
  if (bridgeVersion >= required) return null;
  return {
    feature,
    required,
    reported: bridgeVersion,
    action: 'open-flash',
    message: 'This card is running older firmware that can\'t do this yet. Open Flash to update the card, then try again.',
  };
}

export function hasCardBridge() {
  bootstrapCardBridgeFromOpener();
  if (bridgeTargetClosed()) {
    clearBridgeTarget({ preserveHandoff: Boolean(bridgeHandoffCorrelation) });
    return false;
  }
  return Boolean(bridgeWindow);
}

function bridgeError(message, reason, cause = null) {
  const error = new Error(message);
  error.reason = reason;
  if (cause instanceof Error) error.cause = cause;
  return error;
}

// A candidate boot is intentionally not a ready playback runtime. The card
// still permits only the exact physical verdict for its active candidate.
export function isExactProbationWiringMutation(type, payload, status, wiring, expected) {
  if (type !== 'wiring-confirm' && type !== 'wiring-rollback') return false;
  const activationId = String(payload?.activationId || '').trim();
  if (!activationId || status?.app !== 'Lightweaver' || wiring?.app !== 'Lightweaver' || wiring?.ok !== true) return false;
  if (!expected?.cardId || !expected?.buildId || !status?.bootId) return false;
  if (status.cardId !== expected.cardId || wiring.cardId !== expected.cardId
    || status.buildId !== expected.buildId || wiring.buildId !== expected.buildId) return false;
  if (status.runtimePhase !== 'recovering' || status.configValid !== true
    || status.knownGoodProject !== false || status.commandReady !== false
    || status.outputReady !== true || status.safeMode === true) return false;
  if (!String(status.projectId || '').trim()
    || !Number.isSafeInteger(status.projectRevision) || status.projectRevision < 0
    || !/^[a-f0-9]{16,64}$/.test(String(status.projectFingerprint || ''))) return false;
  if (wiring.state !== 'testing' || wiring.candidateState !== 'awaiting-confirmation'
    || wiring.hasCandidate !== true || wiring.bootedCandidate !== true
    || wiring.activationId !== activationId
    || wiring.projectRevision !== status.projectRevision
    || wiring.projectFingerprint !== status.projectFingerprint) return false;
  return Number.isSafeInteger(wiring.wiringRevision) && wiring.wiringRevision >= 1
    && /^[a-f0-9]{64}$/.test(String(wiring.wiringDigest || ''))
    && status.wiringRevision === wiring.wiringRevision
    && String(status.wiringDigest || '').toLowerCase() === wiring.wiringDigest
    && String(status.productionJobId || '') === String(wiring.productionJobId || '')
    && String(status.productionJobDigest || '').toLowerCase() === String(wiring.productionJobDigest || '').toLowerCase()
    && isCardLedType(wiring.ledType)
    && Number.isSafeInteger(wiring.maxMilliamps)
    && wiring.maxMilliamps >= 100 && wiring.maxMilliamps <= 20000;
}

function markBridgeTimeout(startedAt) {
  if (!startedAt || bridgeLastSeenAt <= startedAt) {
    bridgeConnected = false;
    bridgeReady = false;
    bridgeCard = null;
    bridgeHandoffAckReady = false;
    bridgeStationIdentityVerified = false;
    bridgeRuntimeCommandReady = false;
    bridgeRuntimePlaybackReady = false;
    bridgeInitialConfigAvailable = false;
    bridgeAuthorityLifecycle = -1;
    bridgeIdentityError = 'bridge-timeout';
    dispatchBridgeChange();
  }
}

const EXACT_SELECTION_BRIDGE_READS = new Set(['status', 'firmware-info', 'patterns', 'zones', 'wiring-status', 'beacon-ports']);

function blockedByExactSelection(type) {
  return !EXACT_SELECTION_BRIDGE_READS.has(type) && activeCardRequiresExactWrites();
}

function exactSelectionBridgeError() {
  return bridgeError(
    'This card requires a direct connection that can verify every write. Reconnect it from Connect Lightweaver.',
    'exact-writes-required',
  );
}

function bridgeRequestAttempt(type, payload, {
  resolvedHost,
  targetOrigin,
  timeoutMs,
  reboot,
}) {
  if (blockedByExactSelection(type)) return Promise.reject(exactSelectionBridgeError());
  const id = `lw-bridge-${Date.now()}-${++bridgeSeq}`;
  const startedAt = Date.now();
  const message = {
    app: STUDIO_BRIDGE_APP,
    id,
    type,
    payload,
    ...(reboot !== undefined ? { reboot } : {}),
  };

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      // A missing release acknowledgement is not a card-status result.
      if (type !== 'release-bridge') markBridgeTimeout(startedAt);
      reject(bridgeError('Timed out waiting for the card bridge.', 'bridge-timeout'));
    }, timeoutMs);
    pending.set(id, {
      resolve, reject, timer, origin: targetOrigin, type, host: resolvedHost,
      lifecycle: bridgeLifecycle,
    });
    try {
      bridgeWindow.postMessage(message, targetOrigin);
    } catch (cause) {
      pending.delete(id);
      clearTimeout(timer);
      if (bridgeTargetClosed()) clearBridgeTarget({
        host: resolvedHost,
        origin: targetOrigin,
        preserveHandoff: Boolean(bridgeHandoffCorrelation),
      });
      reject(bridgeError('Could not send a message to the card bridge.', 'bridge-post-failed', cause));
    }
  });
}

export function sendCardBridgeRequest(type, payload = {}, {
  host = '',
  timeoutMs = 3000,
  reboot = undefined,
  retryOnTimeout = undefined,
  commissioningFlowId: rawCommissioningFlowId = '',
} = {}) {
  if (blockedByExactSelection(type)) return Promise.reject(exactSelectionBridgeError());
  attachCardBridgeListener();
  if (type !== 'release-bridge') bootstrapCardBridgeFromOpener();
  const resolvedHost = normalizeCardHost(host || bridgeHost || readStoredCardHost());
  const targetOrigin = cardHostToUrl(resolvedHost);
  const commissioningFlowId = normalizeCommissioningFlowId(rawCommissioningFlowId);
  let consumeInitialConfigAuthority = false;
  // Which of the two routes authorized THIS send. The consumption step below
  // must key off the decision that was actually made here, never off the mere
  // presence of a discovery grant: a leftover grant would otherwise divert a
  // WiFi handoff's config write around markWifiHandoffConfigAttempted, and that
  // durable record is the only thing that stops a Studio reload mid-handoff
  // from restoring a one-shot that has already been spent.
  let consumeBlankDiscoveryAuthority = false;
  let consumeBenchConfigAuthority = false;
  let verifyProbationWiring = false;
  const requestLifecycle = bridgeLifecycle;
  const requestWindow = bridgeWindow;
  const requestCardId = bridgeCard?.id;
  const requestBuildId = bridgeCard?.buildId;

  if (PRIVILEGED_BRIDGE_TYPES.has(type) && !isLocalCardHost(resolvedHost)) {
    return Promise.reject(bridgeError(
      'Refused to send a privileged card command to a non-local origin.',
      'bridge-untrusted-origin',
    ));
  }

  if (type === 'release-bridge') {
    if (!bridgeConnected
      || !bridgeReady
      || !bridgeWindow
      || bridgeTargetClosed()
      || normalizeCardHost(bridgeHost) !== resolvedHost
      || bridgeOrigin !== targetOrigin
      || bridgeVersion < CARD_BRIDGE_FEATURE_VERSIONS['release-bridge']) {
      return Promise.reject(bridgeError(
        'The card bridge utility is no longer the active verified session.',
        'bridge-missing',
      ));
    }
  } else if (type === 'wifi-handoff-ack') {
    if (
      !bridgeReady
      || !bridgeConnected
      || !bridgeHandoffAckReady
      || !bridgeHandoffCorrelation
      || normalizeCardHost(bridgeHost) !== resolvedHost
      || bridgeVersion < CARD_BRIDGE_FEATURE_VERSIONS['wifi-handoff-ack']
    ) {
      return Promise.reject(bridgeError(
        'The station card page has not verified the active WiFi handoff.',
        'handoff-correlation',
      ));
    }
  } else if (!IDENTITY_FREE_BRIDGE_TYPES.has(type)) {
    try {
      if (!bridgeConnected || !bridgeReady || !bridgeStationIdentityVerified || !bridgeCard?.id) {
        throw bridgeError(
          'The card bridge transport is open, but card identity is not verified.',
          bridgeIdentityError || 'identity-missing',
        );
      }
      requireExpectedCardIdentity(bridgeCard, {
        expected: bridgeHandoffCorrelation
          ? handoffExpectedIdentity(bridgeHandoffCorrelation)
          : readPersistedCardIdentity(),
      });
      if (normalizeCardHost(bridgeHost) !== resolvedHost) {
        throw bridgeError('The verified card belongs to an older bridge host.', 'stale-host');
      }
      const runtimeReadyForType = PLAYBACK_BRIDGE_TYPES.has(type)
        ? bridgeRuntimePlaybackReady
        : bridgeRuntimeCommandReady;
      // The beacon probe keeps the origin restriction above and skips only the
      // readiness gate, because the card it serves is BY DEFINITION not ready.
      // See BEACON_PROBE_BRIDGE_TYPES for why that is safe.
      if (PRIVILEGED_BRIDGE_TYPES.has(type)
        && !BEACON_PROBE_BRIDGE_TYPES.has(type)
        && !runtimeReadyForType) {
        const exactInitialConfig = type === 'config'
          && bridgeInitialConfigAvailable
          && !bridgeInitialConfigAttempted
          && commissioningFlowId
          && commissioningFlowId === bridgeHandoffFlowId
          && Boolean(bridgeHandoffCorrelation);
        // STRIP-DISCOVERY DELTA — the same one-shot write, granted from live
        // blank-card evidence instead of a WiFi handoff correlation. See the
        // note beside bridgeDiscoveryAuthority for why this is narrower than it
        // looks and what it deliberately does not weaken.
        const exactBlankDiscoveryConfig = type === 'config'
          && blankDiscoveryAuthorityMatches(commissioningFlowId, resolvedHost);
        const benchAttemptKey = bridgeBenchEvidence
          ? `${bridgeBenchEvidence.lifecycle}:${bridgeBenchEvidence.bootId}` : '';
        const exactBenchReplacement = type === 'config'
          && !bridgeHandoffCorrelation
          && bridgeBenchEvidence?.cardId === bridgeCard.id
          && bridgeBenchEvidence.host === resolvedHost
          && bridgeBenchEvidence.lifecycle === bridgeLifecycle
          && Boolean(bridgeBenchEvidence.bootId)
          && bridgeBenchConfigAttemptedKey !== benchAttemptKey
          && typeof payload?.piece?.id === 'string'
          && payload.piece.id.length > 0
          && payload.provisional !== true
          && typeof payload.projectFingerprint === 'string'
          && payload.projectFingerprint.length > 0;
        // A candidate boot deliberately reports runtime-not-ready while its
        // physical verdict is pending. Only confirm/rollback may reach a fresh
        // exact-candidate proof below; staging, activation and playback do not.
        const probationVerdict = !bridgeHandoffCorrelation
          && (type === 'wiring-confirm' || type === 'wiring-rollback')
          && typeof payload?.activationId === 'string'
          && payload.activationId.trim().length > 0;
        if (!exactInitialConfig && !exactBlankDiscoveryConfig && !exactBenchReplacement && !probationVerdict) {
          const refusal = bridgeError(
            'The verified card is not runtime-ready for this mutation.',
            'runtime-not-ready',
          );
          refusal.delivery = 'not-sent';
          throw refusal;
        }
        consumeInitialConfigAuthority = exactInitialConfig || exactBlankDiscoveryConfig;
        // The handoff route is checked first because it is the one with a
        // persisted record to mark. The two are mutually exclusive by
        // construction (a discovery grant requires no handoff correlation),
        // so this only ever hardens the ordering.
        consumeBlankDiscoveryAuthority = exactBlankDiscoveryConfig && !exactInitialConfig;
        consumeBenchConfigAuthority = exactBenchReplacement;
        verifyProbationWiring = probationVerdict;
      }
      if (PRIVILEGED_BRIDGE_TYPES.has(type) && bridgeAuthorityLifecycle !== bridgeLifecycle) {
        throw bridgeError(
          'The card bridge authority belongs to an older page lifecycle.',
          'stale-host',
        );
      }
    } catch (error) {
      return Promise.reject(error?.reason ? error : bridgeError(error?.message || 'Card identity verification failed.', 'identity-missing', error));
    }
  }

  // Privileged messages (write hardware state / push config / reboot / repair)
  // must target a verified local card origin. This blocks the core threat: a
  // crafted page steering Studio into posting control commands to an
  // attacker-controlled origin. The target origin is derived from the resolved
  // host, which only comes from a URL param after isLocalCardHost validation
  // (parseBridgeParams) or from the stored/verified card host — so a public
  // origin can never be the target here. Status/ping/info reads stay
  // unrestricted so the handshake can complete and so discovery still works.
  if (!bridgeWindow || bridgeTargetClosed()) {
    clearBridgeTarget({
      host: resolvedHost,
      origin: targetOrigin,
      preserveHandoff: Boolean(bridgeHandoffCorrelation),
    });
    // Return a rejected promise (rather than throwing synchronously) so callers
    // that attach `.catch()` for friendly error wrapping reach their handler.
    return Promise.reject(bridgeError(
      'Open the card page once to let Studio use it as the local hardware bridge.',
      'bridge-missing',
    ));
  }

  if (!bridgeOrigin || bridgeOrigin !== targetOrigin) {
    bridgeOrigin = targetOrigin;
    bridgeHost = resolvedHost;
  }

  if (consumeBenchConfigAuthority) {
    bridgeBenchConfigAttemptedKey = `${bridgeBenchEvidence.lifecycle}:${bridgeBenchEvidence.bootId}`;
    bridgeBenchEvidence = null;
    dispatchBridgeChange();
  } else if (consumeBlankDiscoveryAuthority) {
    // The discovery grant has no session-storage recovery record to mark: it is
    // scoped to this page lifecycle by construction, so consuming it in memory
    // is the whole one-shot.
    bridgeDiscoveryAuthority = null;
    bridgeInitialConfigAttempted = true;
    bridgeInitialConfigAvailable = false;
    dispatchBridgeChange();
  } else if (consumeInitialConfigAuthority) {
    if (!markWifiHandoffConfigAttempted({
      flowId: bridgeHandoffFlowId,
      correlation: bridgeHandoffCorrelation,
    })) {
      return Promise.reject(bridgeError(
        'Studio could not persist the one-time initial config attempt.',
        'handoff-recovery',
      ));
    }
    bridgeInitialConfigAttempted = true;
    bridgeInitialConfigAvailable = false;
    dispatchBridgeChange();
  }

  // Named for timeouts, but it now also gates the re-adopt path for a stale or
  // closed window reference. The one-shot initial config write still opts out
  // explicitly — it must never be sent twice.
  const shouldRetryTimeout = consumeInitialConfigAuthority || consumeBenchConfigAuthority
    ? false
    : (retryOnTimeout ?? RETRYABLE_BRIDGE_TYPES.has(type));
  const maxAttempts = shouldRetryTimeout ? 2 : 1;
  return (async () => {
    let lastError = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        if (verifyProbationWiring) {
          // Both reads come from this verified card tab immediately before the
          // mutation. A stage reply, saved token, or Studio's own candidate
          // state is never enough to authorize the probation verdict.
          let status;
          let wiring;
          try {
            status = await bridgeRequestAttempt('status', {}, { resolvedHost, targetOrigin, timeoutMs });
            wiring = await bridgeRequestAttempt('wiring-status', {}, { resolvedHost, targetOrigin, timeoutMs });
          } catch (error) {
            if (error && typeof error === 'object') error.delivery = 'not-sent';
            throw error;
          }
          if (bridgeLifecycle !== requestLifecycle || bridgeWindow !== requestWindow
            || bridgeAuthorityLifecycle !== requestLifecycle
            || !bridgeConnected || !bridgeReady || !bridgeStationIdentityVerified
            || normalizeCardHost(bridgeHost) !== resolvedHost || bridgeOrigin !== targetOrigin
            || !bridgeCard || bridgeCard.id !== requestCardId || bridgeCard.buildId !== requestBuildId
            || !isExactProbationWiringMutation(type, payload, status, wiring, {
              cardId: requestCardId, buildId: requestBuildId,
            })) {
            const refusal = bridgeError('The card did not verify this exact active wiring test.', 'candidate-mismatch');
            refusal.delivery = 'not-sent';
            throw refusal;
          }
        }
        return await bridgeRequestAttempt(type, payload, {
          resolvedHost,
          targetOrigin,
          timeoutMs,
          reboot,
        });
      } catch (error) {
        lastError = error;
        // The two lines below re-attach the listener and re-adopt the opener —
        // the reconnect this loop exists to perform. They were unreachable for
        // the exact errors they were written for: 'bridge-closed' and
        // 'bridge-missing' are both marked retryable where they are thrown, and
        // both mean "the reference we were holding went stale", which is what
        // re-adopting the opener fixes. Only 'bridge-timeout' got past the
        // guard, so a first request after a reconnect failed instead of
        // reconnecting.
        if (error?.reason === 'bridge-timeout' && RESTARTING_WRITE_TYPES.has(type)) {
          if (error && typeof error === 'object' && !error.delivery) error.delivery = 'unknown';
          throw error;
        }
        const worthReattaching = error?.reason === 'bridge-timeout'
          || error?.reason === 'bridge-closed'
          || error?.reason === 'bridge-missing';
        if (!worthReattaching || attempt >= maxAttempts) throw error;
        attachCardBridgeListener();
        bootstrapCardBridgeFromOpener();
        if (!bridgeWindow || bridgeTargetClosed()) throw error;
      }
    }
    throw lastError || bridgeError('Card bridge request failed.', 'bridge');
  })();
}

export function pingCardBridge(options = {}) {
  return sendCardBridgeRequest('status', {}, options);
}

// Panel dismissal and Setup completion intentionally do not call this. The
// passive card page remains the HTTPS-to-HTTP command bridge for Layout,
// Patterns, and later live control until the owner explicitly disconnects.
export async function releaseCardBridge(reason, { timeoutMs = 1500, beforeDetach } = {}) {
  const normalizedReason = String(reason || '').trim();
  if (!CARD_BRIDGE_RELEASE_REASONS.has(normalizedReason)) {
    throw bridgeError('A supported card bridge release reason is required.', 'invalid-release-reason');
  }

  const target = bridgeWindow;
  const host = normalizeCardHost(bridgeHost || readStoredCardHost());
  const origin = bridgeOrigin || cardHostToUrl(host);
  const lifecycle = bridgeLifecycle;
  const clearReleasedTarget = ({ close = false } = {}) => {
    if (bridgeWindow !== target || bridgeLifecycle !== lifecycle) {
      throw bridgeError('The card connection changed while Studio was disconnecting. Check this card and try again.', 'bridge-release-superseded');
    }
    beforeDetach?.();
    if (target) ignoredBridgeWindows.add(target);
    if (close && target && !bridgeTargetClosed(target)) {
      try { target.close?.(); } catch { /* Studio still releases its own handle. */ }
    }
    rejectPendingBridgeRequests('bridge-closed', 'Studio disconnected the card page.');
    clearBridgeTarget({ host, origin });
  };
  if (!target || bridgeTargetClosed(target)) {
    clearReleasedTarget();
    return { released: true, reason: normalizedReason, fallback: true };
  }

  if (bridgeVersion < CARD_BRIDGE_FEATURE_VERSIONS['release-bridge']) {
    clearReleasedTarget({ close: true });
    return { released: true, reason: normalizedReason, fallback: true };
  }

  let response;
  try {
    response = await sendCardBridgeRequest('release-bridge', { reason: normalizedReason }, {
      host,
      timeoutMs,
      retryOnTimeout: false,
    });
  } catch (error) {
    if (error?.reason !== 'bridge-timeout') throw error;
    clearReleasedTarget({ close: true });
    return { released: true, reason: normalizedReason, fallback: true };
  }
  if (response?.released !== true) {
    throw bridgeError('The card bridge did not confirm that the utility window was released.', 'bridge-release-unconfirmed');
  }
  clearReleasedTarget();
  return { released: true, reason: normalizedReason };
}
